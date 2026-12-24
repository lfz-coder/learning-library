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
SWEEP_INTERVAL = 60.0
_TERMINAL_STATUSES = frozenset({"succeeded", "failed", "cancelled"})

_FILE_SRC = re.compile(r"""(?P<prefix>\bsrc\s*=\s*)(?P<quote>["'])(?P<url>file:[^"']+)(?P=quote)""", re.I)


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
            source = directory / f"{stem}.md"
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
        directory = Path(tempfile.mkdtemp(prefix="convert-"))
        try:
            inputs: list[Path] = []
            for index, (filename, data) in enumerate(items):
                folder = directory / "inputs" / str(index)
                folder.mkdir(parents=True, exist_ok=True)
                path = folder / filename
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
        if not is_source_ext(extension_of(name)):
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
            with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                for path in outputs:
                    archive.write(path, arcname=path.name)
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
