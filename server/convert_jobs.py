"""Convert-and-download jobs.

These jobs deliberately own no database row: no source, no import task, no
``ImportQueue`` entry. A job is a temp directory plus an in-memory record, and
the download route streams the finished file straight from disk.
"""
from __future__ import annotations

import base64
import logging
import mimetypes
import queue
import re
import shutil
import tempfile
import threading
import time
import uuid
import zipfile
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote, urlsplit

from .convert_formats import (DOWNLOAD_TARGETS, EXPORT_TARGETS, MAX_UPLOAD_BYTES, content_type_for,
                              conversion_targets_for, extension_of, is_source_ext)
from .exporter import materialize_chapter, materialize_source, source_frameworks
from .framework_scope import FrameworkSelectionRequired
from .doc_converter import ConversionError, DocumentConverter
from .file_import import decode_upload

JOB_TTL = 900.0
MAX_JOBS = 32
MAX_RESULT_BYTES = 200 * 1024 * 1024
MAX_MULTIPART_CONVERT_BYTES = 250 * 1024 * 1024
SWEEP_INTERVAL = 60.0
_TERMINAL_STATUSES = frozenset({"succeeded", "failed", "cancelled"})

_FILE_SRC = re.compile(r"""(?P<prefix>\bsrc\s*=\s*)(?P<quote>["'])(?P<url>file:[^"']+)(?P=quote)""", re.I)
_BOUNDARY_RE = re.compile(r"""boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))""", re.IGNORECASE)
_DISP_NAME_RE = re.compile(r"""\bname\s*=\s*"([^"]*)"|\bname\s*=\s*([^;\s]+)""", re.IGNORECASE)
_DISP_FILENAME_STAR_RE = re.compile(r"""\bfilename\*\s*=\s*[^']*'[^']*'(?P<val>[^;\r\n]+)""", re.IGNORECASE)
_DISP_FILENAME_RE = re.compile(
    r"""\bfilename\s*=\s*"((?:\\.|[^"\\])*)"|\bfilename\s*=\s*([^;\s]+)""",
    re.IGNORECASE,
)


class ConvertPayloadTooLarge(ValueError):
    """Raised when a multipart upload or one of its files exceeds the configured byte limit."""


class ConvertJobError(RuntimeError):
    """A job failure whose message can be shown to the caller."""


@dataclass
class ConvertJob:
    id: str
    kind: str
    target: str
    count: int
    directory: Path
    inputs: list[Path] = field(default_factory=list)
    stem: str = "converted"
    status: str = "queued"
    progress: int = 0
    message: str = "等待转换"
    error: str | None = None
    created_at: float = field(default_factory=time.monotonic)
    updated_at: float = field(default_factory=time.monotonic)
    running: bool = False
    result_path: Path | None = None
    result_name: str | None = None
    result_type: str | None = None
    cancelled: threading.Event = field(default_factory=threading.Event)
    visual: bool = False

    def summary(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "id": self.id, "kind": self.kind, "status": self.status, "progress": self.progress,
            "message": self.message, "target": self.target, "count": self.count,
            "layoutTrack": "preserved_source" if self.visual else "semantic",
        }
        if self.error is not None:
            payload["error"] = self.error
        if self.status == "succeeded" and self.result_path is not None:
            try:
                size = self.result_path.stat().st_size
            except OSError:
                size = 0
            payload["result"] = {
                "filename": self.result_name, "size": size, "contentType": self.result_type,
                "downloadUrl": f"/api/convert/{self.id}/download",
            }
        return payload


def inline_html_images(path: Path) -> None:
    """Filee emits ``file:///`` image sources in standalone HTML; make them portable."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return

    def replace(match: re.Match) -> str:
        try:
            source = Path(unquote(urlsplit(match.group("url")).path))
            data = source.read_bytes()
        except (OSError, ValueError):
            return match.group(0)
        mime = mimetypes.guess_type(source.name)[0] or "application/octet-stream"
        quote = match.group("quote")
        encoded = base64.b64encode(data).decode("ascii")
        return f'{match.group("prefix")}{quote}data:{mime};base64,{encoded}{quote}'

    updated = _FILE_SRC.sub(replace, text)
    if updated != text:
        try:
            path.write_text(updated, encoding="utf-8")
        except OSError:
            logging.debug("Could not inline images into %s", path, exc_info=True)


class ConvertJobService:
    """In-memory job registry with a single daemon worker and a sweeper."""

    def __init__(self, *, converter_class=DocumentConverter, ttl: float = JOB_TTL,
                 max_jobs: int = MAX_JOBS, max_result_bytes: int = MAX_RESULT_BYTES,
                 sweeper_interval: float = SWEEP_INTERVAL):
        self.converter_class = converter_class
        self.ttl = ttl
        self.max_jobs = max_jobs
        self.max_result_bytes = max_result_bytes
        self.sweeper_interval = sweeper_interval
        self._jobs: dict[str, ConvertJob] = {}
        self._lock = threading.RLock()
        self._work: queue.Queue = queue.Queue()
        self._worker: threading.Thread | None = None
        self._sweeper: threading.Thread | None = None

    # -- submission -------------------------------------------------------

    def submit_uploaded_files(self, target: Any, raw_items: list[tuple[str, bytes]]) -> dict:
        resolved_target = self._target(target)
        if not raw_items:
            raise ValueError("请提供至少一个文件")
        items: list[tuple[str, bytes]] = []
        for raw_name, data in raw_items:
            filename = self._filename(raw_name)
            ext = extension_of(filename)
            if resolved_target not in conversion_targets_for(ext):
                raise ValueError(f"不支持将 .{ext} 转换为 {resolved_target}")
            if not data:
                raise ValueError("文件内容为空")
            if len(data) > MAX_UPLOAD_BYTES:
                raise ConvertPayloadTooLarge(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限")
            items.append((filename, data))
        return self._enqueue_files(resolved_target, items)

    def submit_files(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("请求体必须是 JSON 对象")
        target = self._target(payload.get("target"))
        files = payload.get("files")
        if not isinstance(files, list) or not files:
            raise ValueError("请提供至少一个文件")
        items: list[tuple[str, bytes]] = []
        for entry in files:
            if not isinstance(entry, dict):
                raise ValueError("文件条目格式无效")
            filename = self._filename(entry.get("filename"))
            ext = extension_of(filename)
            if target not in conversion_targets_for(ext):
                raise ValueError(f"不支持将 .{ext} 转换为 {target}")
            data = decode_upload(entry.get("data"))
            if not data:
                raise ValueError("文件内容为空")
            if len(data) > MAX_UPLOAD_BYTES:
                raise ValueError(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限")
            items.append((filename, data))
        return self._enqueue_files(target, items)

    def submit_multipart_files(self, content_type: str, rfile, content_length: int) -> dict:
        """Stream a multipart/form-data multi-file convert request directly onto disk without base64 inflation."""
        if content_length <= 0:
            raise ValueError("请求体不能为空")
        if content_length > MAX_MULTIPART_CONVERT_BYTES:
            raise ConvertPayloadTooLarge(
                f"批量转换上传总大小超过 {MAX_MULTIPART_CONVERT_BYTES // (1024 * 1024)}MB 上限"
            )
        m = _BOUNDARY_RE.search(content_type or "")
        if not m:
            raise ValueError("multipart/form-data 缺少 boundary 参数")
        boundary = (m.group(1) or m.group(2) or "").encode("latin-1")
        if not boundary:
            raise ValueError("multipart/form-data boundary 无效")

        directory = Path(tempfile.mkdtemp(prefix="convert-"))
        target_value: str | None = None
        staged_inputs: list[Path] = []
        try:
            parts = self._stream_multipart_to_dir(rfile, content_length, boundary, directory)
            for field_name, filename, part_path, part_bytes in parts:
                if filename is not None:
                    clean_name = self._filename(filename)
                    ext = extension_of(clean_name)
                    size = part_path.stat().st_size if part_path is not None else 0
                    if size <= 0:
                        raise ValueError("文件内容为空")
                    if size > MAX_UPLOAD_BYTES:
                        raise ConvertPayloadTooLarge(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限")
                    index = len(staged_inputs)
                    dest_folder = directory / "inputs" / str(index)
                    dest_folder.mkdir(parents=True, exist_ok=True)
                    dest_path = dest_folder / clean_name
                    assert part_path is not None
                    shutil.move(str(part_path), str(dest_path))
                    staged_inputs.append(dest_path)
                elif field_name == "target":
                    target_value = part_bytes.decode("utf-8", "replace").strip()

            resolved_target = self._target(target_value)
            if not staged_inputs:
                raise ValueError("请提供至少一个文件")
            for path in staged_inputs:
                ext = extension_of(path.name)
                if resolved_target not in conversion_targets_for(ext):
                    raise ValueError(f"不支持将 .{ext} 转换为 {resolved_target}")
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise

        stems = {path.stem for path in staged_inputs}
        stem = staged_inputs[0].stem if len(stems) == 1 else "converted"
        return self._register(
            kind="files",
            target=resolved_target,
            count=len(staged_inputs),
            directory=directory,
            inputs=staged_inputs,
            stem=stem,
        )

    @staticmethod
    def _parse_part_disposition(header_bytes: bytes) -> tuple[str, str | None]:
        header_text = header_bytes.decode("utf-8", "replace")
        disp_line = ""
        for line in header_text.split("\r\n"):
            if line.lower().startswith("content-disposition:"):
                disp_line = line
                break
        if not disp_line:
            return "", None
        nm = _DISP_NAME_RE.search(disp_line)
        field_name = (nm.group(1) or nm.group(2) or "").strip() if nm else ""
        fm_star = _DISP_FILENAME_STAR_RE.search(disp_line)
        if fm_star:
            return field_name, unquote(fm_star.group("val").strip().strip('"'))
        fm = _DISP_FILENAME_RE.search(disp_line)
        if fm:
            if fm.group(1) is not None:
                raw_fn = re.sub(r"\\(.)", r"\1", fm.group(1))
            else:
                raw_fn = fm.group(2) or ""
            return field_name, raw_fn.strip()
        return field_name, None

    @classmethod
    def _stream_multipart_to_dir(
        cls,
        rfile,
        content_length: int,
        boundary: bytes,
        directory: Path,
    ) -> list[tuple[str, str | None, Path | None, bytes]]:
        """Incremental boundary parser writing file parts to disk with bounded memory."""
        delim = b"--" + boundary
        next_delim = b"\r\n" + delim
        staging_dir = directory / "_parts"
        staging_dir.mkdir(parents=True, exist_ok=True)

        remaining = content_length
        buf = bytearray()

        def fill(min_bytes: int = 1) -> bool:
            nonlocal remaining
            while len(buf) < min_bytes and remaining > 0:
                chunk = rfile.read(min(65536, remaining))
                if not chunk:
                    remaining = 0
                    return False
                remaining -= len(chunk)
                buf.extend(chunk)
            return len(buf) >= min_bytes

        def _consume_boundary_suffix() -> str | None:
            """Check bytes immediately following `--boundary` per RFC 2046 §5.1.1.
            Returns 'end' for `--`, 'next' for optional [ \\t]* + CRLF, or None if not a valid boundary terminator.
            """
            fill(2)
            if buf[:2] == b"--":
                del buf[:2]
                return "end"
            lwsp_checked = 0
            while lwsp_checked < 1024:
                fill(lwsp_checked + 2)
                if lwsp_checked >= len(buf):
                    return None
                byte_val = buf[lwsp_checked]
                if byte_val in (0x20, 0x09):  # SPACE or HTAB (RFC 2046 LWSP)
                    lwsp_checked += 1
                    continue
                if buf[lwsp_checked : lwsp_checked + 2] == b"\r\n":
                    del buf[: lwsp_checked + 2]
                    return "next"
                return None
            return None

        # Advance to initial boundary (ignoring preamble fragments that are not true boundary lines)
        initial_state: str | None = None
        while True:
            search_from = 0
            found_valid = False
            while True:
                idx = buf.find(delim, search_from)
                if idx == -1:
                    break
                at_line_start = idx == 0 or buf[idx - 1 : idx] == b"\n"
                after = idx + len(delim)
                fill(after + 2)
                if at_line_start:
                    # Peek past optional LWSP after delim
                    peek = after
                    while peek - after < 1024:
                        fill(peek + 2)
                        if peek >= len(buf):
                            break
                        if buf[peek] in (0x20, 0x09):
                            peek += 1
                            continue
                        break
                    if buf[after : after + 2] == b"--" or buf[peek : peek + 2] == b"\r\n":
                        del buf[:after]
                        initial_state = _consume_boundary_suffix()
                        found_valid = True
                        break
                search_from = idx + 1
            if found_valid:
                break
            if remaining <= 0:
                raise ValueError("multipart/form-data 格式无效")
            keep = len(delim) + 1
            if len(buf) > keep:
                del buf[: len(buf) - keep]
            fill(len(buf) + 64)

        results: list[tuple[str, str | None, Path | None, bytes]] = []
        part_index = 0
        boundary_state = initial_state
        while True:
            if boundary_state == "end":
                break
            if boundary_state != "next":
                raise ValueError("multipart/form-data 分隔符格式无效")

            # Read part headers up to \r\n\r\n
            while True:
                hdr_end = buf.find(b"\r\n\r\n")
                if hdr_end != -1:
                    header_bytes = bytes(buf[:hdr_end])
                    del buf[: hdr_end + 4]
                    break
                if len(buf) > 65536 or remaining <= 0:
                    raise ValueError("multipart/form-data 头部格式无效")
                fill(len(buf) + 1)

            field_name, filename = cls._parse_part_disposition(header_bytes)
            part_index += 1

            is_file = filename is not None
            part_path: Path | None = (staging_dir / f"part-{part_index}") if is_file else None
            fh = part_path.open("wb") if part_path is not None else None
            small_buf = bytearray()
            written = 0
            try:
                while True:
                    idx = buf.find(next_delim)
                    if idx != -1:
                        tail = bytes(buf[:idx])
                        del buf[: idx + len(next_delim)]
                        if fh is not None:
                            written += len(tail)
                            if written > MAX_UPLOAD_BYTES:
                                raise ConvertPayloadTooLarge(
                                    f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
                                )
                            fh.write(tail)
                        else:
                            if len(small_buf) + len(tail) > 64 * 1024:
                                raise ValueError("表单字段过大")
                            small_buf.extend(tail)
                        boundary_state = _consume_boundary_suffix()
                        break

                    # Flush safe prefix keeping len(next_delim) bytes in case boundary straddles chunks.
                    safe_len = len(buf) - len(next_delim)
                    if safe_len > 0:
                        chunk_out = bytes(buf[:safe_len])
                        del buf[:safe_len]
                        if fh is not None:
                            written += len(chunk_out)
                            if written > MAX_UPLOAD_BYTES:
                                raise ConvertPayloadTooLarge(
                                    f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
                                )
                            fh.write(chunk_out)
                        else:
                            if len(small_buf) + len(chunk_out) > 64 * 1024:
                                raise ValueError("表单字段过大")
                            small_buf.extend(chunk_out)

                    if remaining <= 0:
                        raise ValueError("multipart/form-data 未正常结束")
                    fill(len(buf) + 1)
            finally:
                if fh is not None:
                    fh.close()

            results.append((field_name, filename, part_path, bytes(small_buf)))

        return results

    def submit_export(self, store, chapters, source_id: str, page_id: str | None, fmt: Any, visual: bool = False, framework: str | None = None, variant: str | None = None) -> dict:
        target = str(fmt or "").strip().lower()
        if target not in EXPORT_TARGETS:
            raise ValueError(f"不支持的导出格式：{fmt}")
        # Complex imports keep the original upload under source/. Export that file
        # directly (or ask Filee to render it), never round-trip flattened Markdown.
        manifest = chapters.root / source_id / "manifest.json"
        normalized_framework = str(framework or "").strip()
        visual_source = None
        if (visual and not page_id and not variant
                and (not normalized_framework or normalized_framework.lower() == "all")
                and manifest.is_file()):
            try:
                info = json.loads(manifest.read_text(encoding="utf-8"))
                preservation = info.get("layout_preservation") or {}
                candidate = preservation.get("source")
                if preservation.get("track") == "preserved_source" and candidate:
                    visual_source = chapters.root / source_id / candidate
            except (OSError, ValueError, TypeError):
                visual_source = None
        if visual_source is not None:
            # Preserved source rendering is deliberately bypassing Markdown
            # materialization, so enforce the same framework guard when no
            # explicit scope (such as framework="all") was provided.
            if not normalized_framework:
                frameworks = source_frameworks(store, chapters, source_id)
                if len(frameworks) >= 2:
                    raise FrameworkSelectionRequired(frameworks)
            if not visual_source.is_file():
                raise ConvertJobError("layout_preservation_unavailable: preserved source is missing")
            source_ext = visual_source.suffix.lstrip(".").lower()
            if target != source_ext and target != "pdf":
                raise ConvertJobError("layout_preservation_unavailable: visual export supports PDF only")
            directory = Path(tempfile.mkdtemp(prefix="convert-"))
            copied = directory / visual_source.name
            shutil.copy2(visual_source, copied)
            return self._register(kind="export", target=target, count=1, directory=directory,
                                  inputs=[copied], stem=visual_source.stem, visual=True)
        if page_id:
            stem, markdown, assets = materialize_chapter(store, chapters, source_id, page_id, framework, variant)
        else:
            stem, markdown, assets = materialize_source(store, chapters, source_id, framework, variant)
        directory = Path(tempfile.mkdtemp(prefix="convert-"))
        try:
            from .file_import import _safe_filename

            source = directory / _safe_filename(f"{stem}.md")
            source.write_text(markdown, encoding="utf-8")
            for name, data in assets.items():
                path = directory / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        return self._register(kind="export", target=target, count=1, directory=directory,
                              inputs=[source], stem=stem)

    def _enqueue_files(self, target: str, items: list[tuple[str, bytes]]) -> dict:
        from .file_import import _safe_filename

        directory = Path(tempfile.mkdtemp(prefix="convert-"))
        try:
            inputs: list[Path] = []
            for index, (filename, data) in enumerate(items):
                folder = directory / "inputs" / str(index)
                folder.mkdir(parents=True, exist_ok=True)
                path = folder / _safe_filename(filename)
                path.write_bytes(data)
                inputs.append(path)
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        stems = {path.stem for path in inputs}
        stem = inputs[0].stem if len(stems) == 1 else "converted"
        return self._register(kind="files", target=target, count=len(inputs), directory=directory,
                              inputs=inputs, stem=stem)

    def _register(self, *, kind: str, target: str, count: int, directory: Path,
                  inputs: list[Path], stem: str, visual: bool = False) -> dict:
        self.sweep()
        job = ConvertJob(id=f"job-{uuid.uuid4()}", kind=kind, target=target, count=count,
                         directory=directory, inputs=inputs, stem=stem, visual=visual)
        with self._lock:
            self._jobs[job.id] = job
        self._ensure_worker()
        self._ensure_sweeper()
        self._work.put(job)
        self.sweep()
        return job.summary()

    @staticmethod
    def _target(value: Any) -> str:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("请提供转换目标")
        target = value.strip().lower()
        if target not in DOWNLOAD_TARGETS:
            raise ValueError(f"不支持的转换目标：{target}")
        return target

    @staticmethod
    def _filename(value: Any) -> str:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("请提供文件名")
        name = re.sub(r"[\x00-\x1f]", "", Path(value.replace("\\", "/")).name).strip()
        if not name or name in (".", "..") or "/" in name or "\\" in name:
            raise ValueError("文件名无效")
        ext = extension_of(name)
        if not is_source_ext(ext) or not conversion_targets_for(ext):
            raise ValueError("不支持的文件类型")
        return name

    # -- reads ------------------------------------------------------------

    def get(self, job_id: str) -> dict:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise LookupError("转换任务不存在或已过期")
        return job.summary()

    def path(self, job_id: str) -> Path:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None or job.result_path is None or not job.result_path.is_file():
            raise LookupError("转换结果不存在或已过期")
        return job.result_path

    def cancel(self, job_id: str) -> dict:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise LookupError("转换任务不存在或已过期")
            job.cancelled.set()
            job.status = "cancelled"
            job.message = "已取消"
            job.error = None
            job.result_path = None
            job.result_name = None
            job.result_type = None
            job.updated_at = time.monotonic()
            running = job.running
        if not running:
            shutil.rmtree(job.directory, ignore_errors=True)
        return {"id": job.id, "status": "cancelled"}

    def sweep(self, now: float | None = None) -> int:
        """Drop expired jobs, then the oldest finished ones beyond the cap.

        Queued and running jobs are never evicted: a result nobody asked for
        would be produced for nothing, and the worker drains them anyway.
        """
        now = time.monotonic() if now is None else now
        with self._lock:
            finished = [job for job in self._jobs.values()
                        if not job.running and job.status in _TERMINAL_STATUSES]
            expired = [job for job in finished if now - job.updated_at > self.ttl]
            alive = sorted((job for job in finished if job not in expired),
                           key=lambda job: job.updated_at)
            overflow = alive[:max(0, len(self._jobs) - self.max_jobs)]
            victims = {job.id for job in expired} | {job.id for job in overflow}
            for job_id in victims:
                job = self._jobs.pop(job_id)
                shutil.rmtree(job.directory, ignore_errors=True)
        return len(victims)

    def join(self, timeout: float = 30.0) -> bool:
        deadline = time.monotonic() + timeout
        while self._work.unfinished_tasks:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.01)
        return True

    # -- worker -----------------------------------------------------------

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._worker is not None and self._worker.is_alive():
                return
            self._worker = threading.Thread(target=self._run, name="convert-job-worker", daemon=True)
            self._worker.start()

    def _ensure_sweeper(self) -> None:
        with self._lock:
            if self._sweeper is not None and self._sweeper.is_alive():
                return
            self._sweeper = threading.Thread(target=self._sweep_forever, name="convert-job-sweeper",
                                             daemon=True)
            self._sweeper.start()

    def _sweep_forever(self) -> None:
        while True:
            time.sleep(self.sweeper_interval)
            try:
                self.sweep()
            except Exception:
                logging.debug("Convert job sweep failed", exc_info=True)

    def _run(self) -> None:
        while True:
            job = self._work.get()
            try:
                self._process(job)
            except ConvertJobError as exc:
                self._fail(job, str(exc))
            except ConversionError as exc:
                self._fail(job, str(exc))
            except Exception as exc:
                logging.exception("Convert job %s failed", job.id)
                self._fail(job, str(exc) or type(exc).__name__)
            finally:
                with self._lock:
                    job.running = False
                    job.updated_at = time.monotonic()
                    cancelled = job.cancelled.is_set()
                if cancelled:
                    shutil.rmtree(job.directory, ignore_errors=True)
                else:
                    self.sweep()
                self._work.task_done()

    def _process(self, job: ConvertJob) -> None:
        with self._lock:
            if job.cancelled.is_set():
                return
            job.running = True
        self._update(job, status="running", message="正在转换文件…", progress=0)
        converter = self.converter_class()
        outputs: list[Path] = []
        total = max(1, len(job.inputs))
        for index, source in enumerate(job.inputs):
            if job.cancelled.is_set():
                return
            # A PDF already is the visual-preserving target; copying avoids an
            # unnecessary PDF->PDF engine round-trip and preserves every image.
            if job.visual and source.suffix.lower() == ".pdf" and job.target == "pdf":
                outdir = job.directory / "out" / str(index)
                outdir.mkdir(parents=True, exist_ok=True)
                result = outdir / source.name
                shutil.copy2(source, result)
                outputs.append(result)
                continue
            outdir = job.directory / "out" / str(index)
            produced = converter.convert_to_files(
                source, job.target, outdir, on_progress=self._reporter(job, index, total))
            outputs.extend(produced)
        if job.cancelled.is_set():
            return
        self._update(job, message="正在准备下载文件…", progress=95)
        self._finish(job, outputs)

    def _finish(self, job: ConvertJob, outputs: list[Path]) -> None:
        if not outputs:
            raise ConvertJobError("文档转换没有生成任何输出文件")
        if job.target == "html":
            for path in outputs:
                if path.suffix.lower() in (".html", ".htm"):
                    inline_html_images(path)
        if len(outputs) == 1:
            result = outputs[0]
            name = result.name
            content_type = content_type_for(job.target)
        else:
            result = job.directory / f"{job.stem}.zip"
            used_arcnames: set[str] = set()
            with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                for path in outputs:
                    base_name = path.name
                    if base_name.lower() not in used_arcnames:
                        arcname = base_name
                    else:
                        seq = 2
                        while True:
                            candidate = f"{path.stem} ({seq}){path.suffix}"
                            if candidate.lower() not in used_arcnames:
                                arcname = candidate
                                break
                            seq += 1
                    used_arcnames.add(arcname.lower())
                    archive.write(path, arcname=arcname)
            name = result.name
            content_type = content_type_for("zip")
        size = result.stat().st_size
        if size > self.max_result_bytes:
            raise ConvertJobError(f"转换结果超过 {self.max_result_bytes // (1024 * 1024)}MB 上限")
        with self._lock:
            if job.cancelled.is_set():
                return
            job.result_path = result
            job.result_name = name
            job.result_type = content_type
        self._update(job, status="succeeded", message="转换完成", progress=100)

    def _reporter(self, job: ConvertJob, index: int, total: int) -> Callable[[float], None]:
        state = {"progress": job.progress}
        base = 95.0 * index / total
        span = 95.0 / total

        def report(fraction: float) -> None:
            progress = int(base + span * max(0.0, min(1.0, fraction)))
            if progress <= state["progress"] or progress >= 95:
                return
            state["progress"] = progress
            self._update(job, message="正在转换文件…", progress=progress)

        return report

    def _update(self, job: ConvertJob, *, status: str | None = None, message: str | None = None,
                progress: int | None = None) -> None:
        with self._lock:
            if job.cancelled.is_set() and status != "cancelled":
                return
            if status is not None:
                job.status = status
            if message is not None:
                job.message = message
            if progress is not None:
                job.progress = progress
            job.updated_at = time.monotonic()

    def _fail(self, job: ConvertJob, error: str) -> None:
        with self._lock:
            if job.cancelled.is_set():
                return
            job.status = "failed"
            job.message = "转换失败"
            job.error = error
            job.progress = min(job.progress, 95)
            job.updated_at = time.monotonic()
        shutil.rmtree(job.directory, ignore_errors=True)
