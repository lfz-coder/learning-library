"""Convert an uploaded document with the Filee CLI into a reader snapshot.

The crawler handles websites; this module handles a single uploaded file. It
runs the external converter without a shell, rewrites inline and side-car
images into the source's ``assets/`` folder and publishes the same layout the
crawler writes (``manifest.json``, ``pages/<pageId>.html``) so the existing
catalog, chapters and import polling APIs keep working unchanged.

Three ingest paths share that publisher:

* ``docx``/``pdf``/``epub``/``hwpx`` -> ``html`` through Filee;
* anything -> ``md`` keeps the Markdown as the chapter body source, publishes
  the rendered HTML snapshot and stores a ``personal-markdown`` wrapper row;
* ``html``/``htm`` -> ``html`` never reaches Filee (html -> html has no engine)
  and is parsed directly.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import logging
import mimetypes
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, unquote, unquote_to_bytes, urlsplit

from bs4 import BeautifulSoup

from .article_assets import asset_attributes, rewrite_attributes
from .document_analysis import analyse_layout
from .convert_formats import (DEFAULT_CLI, MAX_UPLOAD_BYTES, SOURCES, extension_of,
                              ingest_targets_for, is_source_ext)
from .models import FILE_SOURCE_KIND, ImportProgress, SourceConfig
from .pdf_import import PdfImportError, convert_pdf_to_markdown
from .snapshot_files import identifier, publish
from .task_store import TaskStore, utc_now

CONVERT_TIMEOUT = 240.0

_DATA_URL = re.compile(r"^data:(?P<mime>[^,;]*)(?P<parameters>[^,]*),(?P<payload>.*)$", re.S)
_MIME_EXTENSIONS = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/gif": ".gif",
    "image/webp": ".webp", "image/svg+xml": ".svg", "image/bmp": ".bmp",
    "image/tiff": ".tif", "image/x-emf": ".emf", "image/x-wmf": ".wmf",
}
# Tags a reader snapshot must never contain; src/lib/catalog.ts drops them anyway.
_REMOVED_TAGS = "script, style, link, meta, base, title"
# Markdown extensions Filee can render on its own.
_MARKDOWN_EXTENSIONS = ("md", "markdown")
# Extensions parsed without the converter at all.
_HTML_EXTENSIONS = ("html", "htm")
_MD_IMAGE = re.compile(r"(?P<prefix>!\[[^\]]*\]\(\s*)(?P<dest><[^>]*>|[^\s)]+)"
                       r"(?P<suffix>(?:\s+\"[^\"]*\")?\s*\))")
_MD_HTML_SRC = re.compile(r"(?P<prefix><img[^>]*?\ssrc\s*=\s*[\"'])(?P<dest>[^\"']+)(?P<suffix>[\"'])")


class FileeError(RuntimeError):
    """A conversion failure whose message can be shown to the uploader."""


def decode_data_url(value: str) -> tuple[str, bytes]:
    match = _DATA_URL.match(value)
    if not match:
        raise ValueError("内联数据格式无效")
    payload = match.group("payload")
    if "base64" in [part.strip() for part in match.group("parameters").split(";")]:
        data = base64.b64decode(re.sub(r"\s+", "", payload))
    else:
        data = unquote_to_bytes(payload)
    return match.group("mime") or "application/octet-stream", data


def decode_upload(value: Any) -> bytes:
    """Accept a base64 payload or a data URL and return the raw bytes."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("请提供文件内容")
    payload = value
    if value.startswith("data:"):
        header, _, payload = value.partition(",")
        if not any(part.strip().lower() == "base64" for part in header[5:].split(";")):
            return unquote_to_bytes(payload)
    compact = re.sub(r"\s+", "", payload)
    if not compact:
        return b""
    try:
        return base64.b64decode(compact, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("文件内容不是有效的 base64 数据") from exc


def markdown_wrapper(source: str, rendered: str) -> str:
    """The app's Markdown chapter convention (src/lib/markdown.ts:294)."""
    escaped = (source.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
               .replace('"', "&quot;").replace("'", "&#39;")
               .replace("\n", "&#10;").replace("\r", "&#13;"))
    return f'<div class="personal-markdown" data-markdown="{escaped}">{rendered}</div>'


def _extension(mime: str, fallback: str = "") -> str:
    known = _MIME_EXTENSIONS.get((mime or "").split(";")[0].strip().lower())
    return known or mimetypes.guess_extension((mime or "").split(";")[0].strip().lower()) or fallback


@dataclass(frozen=True)
class ConvertedDocument:
    """The converted HTML plus files the CLI wrote next to it."""

    html: bytes
    resources: dict[str, bytes] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)


class FileeConverter:
    """Run ``filee convert`` without a shell and validate its JSON report."""

    def __init__(self, cli: Path | str | None = None, *, timeout: float = CONVERT_TIMEOUT):
        self.cli = Path(cli or os.environ.get("FILEE_CLI") or DEFAULT_CLI)
        self.timeout = timeout

    def command(self, source: Path, target: str, outdir: Path) -> list[str]:
        return [str(self.cli), "convert", str(source), "--to", target, "-o", str(outdir), "--json", "--quiet"]

    def progress_command(self, source: Path, target: str, outdir: Path) -> list[str]:
        """``--quiet`` would silence the stderr progress events Filee streams."""
        return [str(self.cli), "convert", str(source), "--to", target, "-o", str(outdir),
                "--json", "--overwrite"]

    def convert(self, source: Path, target: str = "html") -> ConvertedDocument:
        if not self.cli.is_file():
            raise FileeError(f"未找到 Filee 命令行工具：{self.cli}")
        with tempfile.TemporaryDirectory(prefix="filee-") as name:
            outdir = Path(name)
            completed = self._invoke(self.command(source, target, outdir))
            output = self._output(completed, source)
            return ConvertedDocument(output.read_bytes(), self._resources(outdir, output), analyse_layout(source, source.suffix.lstrip(".")))

    def convert_with_progress(self, source: Path, target: str = "html", *,
                              on_progress: Callable[[float], None] | None = None) -> ConvertedDocument:
        if not self.cli.is_file():
            raise FileeError(f"未找到 Filee 命令行工具：{self.cli}")
        with tempfile.TemporaryDirectory(prefix="filee-") as name:
            outdir = Path(name)
            outputs = self.convert_to_files(source, target, outdir, on_progress=on_progress)
            output = outputs[0]
            return ConvertedDocument(output.read_bytes(), self._resources(outdir, output), analyse_layout(source, source.suffix.lstrip(".")))

    def convert_to_files(self, source: Path, target: str, outdir: Path, *,
                         on_progress: Callable[[float], None] | None = None) -> list[Path]:
        """Progress-aware run returning every output file Filee reported."""
        if not self.cli.is_file():
            raise FileeError(f"未找到 Filee 命令行工具：{self.cli}")
        outdir = Path(outdir)
        outdir.mkdir(parents=True, exist_ok=True)
        code, stdout, stderr, timed_out = self._invoke_streaming(
            self.progress_command(Path(source), target, outdir), on_progress)
        if timed_out:
            raise FileeError(f"Filee 转换超时（超过 {self.timeout:g} 秒）")
        return self._select(self._parse(stdout), code, Path(source), self._detail_from(stdout, stderr))

    @staticmethod
    def _resources(outdir: Path, output: Path) -> dict[str, bytes]:
        resources: dict[str, bytes] = {}
        for path in sorted(outdir.rglob("*")):
            if not path.is_file() or path == output:
                continue
            try:
                key = path.relative_to(output.parent).as_posix()
            except ValueError:
                key = path.relative_to(outdir).as_posix()
            resources[key] = path.read_bytes()
        return resources

    def _invoke(self, command: list[str]) -> subprocess.CompletedProcess:
        try:
            return subprocess.run(command, capture_output=True, timeout=self.timeout, check=False,
                                  stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired as exc:
            raise FileeError(f"Filee 转换超时（超过 {self.timeout:g} 秒）") from exc
        except OSError as exc:
            raise FileeError(f"无法启动 Filee：{exc}") from exc

    def _invoke_streaming(self, command: list[str], on_progress: Callable[[float], None] | None
                          ) -> tuple[int, bytes, bytes, bool]:
        """stdout goes to a temp file so a large report cannot deadlock a pipe."""
        timed_out = threading.Event()
        with tempfile.TemporaryFile(prefix="filee-out-") as handle:
            try:
                process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=handle,
                                           stderr=subprocess.PIPE)
            except OSError as exc:
                raise FileeError(f"无法启动 Filee：{exc}") from exc

            def kill() -> None:
                timed_out.set()
                try:
                    process.kill()
                except OSError:
                    pass

            watchdog = threading.Timer(self.timeout, kill)
            watchdog.start()
            events: list[bytes] = []
            try:
                stream = process.stderr
                if stream is not None:
                    for raw in iter(stream.readline, b""):
                        events.append(raw)
                        self._emit(raw, on_progress)
                code = process.wait()
            finally:
                watchdog.cancel()
                if process.stderr is not None:
                    try:
                        process.stderr.close()
                    except OSError:
                        pass
            handle.seek(0)
            return code, handle.read(), b"".join(events), timed_out.is_set()

    @staticmethod
    def _emit(raw: bytes, on_progress: Callable[[float], None] | None) -> None:
        if on_progress is None:
            return
        text = raw.decode("utf-8", "replace").strip()
        if not text.startswith("{"):
            return
        try:
            event = json.loads(text)
        except ValueError:
            return
        if not isinstance(event, dict) or event.get("event") != "progress":
            return
        fraction = event.get("fraction")
        if not isinstance(fraction, (int, float)) or isinstance(fraction, bool):
            return
        try:
            on_progress(max(0.0, min(1.0, float(fraction))))
        except Exception:  # A progress callback must never break a conversion.
            logging.debug("Filee progress callback failed", exc_info=True)

    @staticmethod
    def _detail(completed: subprocess.CompletedProcess) -> str:
        for stream in (completed.stderr, completed.stdout):
            text = re.sub(r"\s+", " ", (stream or b"").decode("utf-8", "replace")).strip()
            if text:
                return text[:400]
        return ""

    @staticmethod
    def _detail_from(stdout: bytes, stderr: bytes) -> str:
        for stream in (stdout, stderr):
            text = re.sub(r"\s+", " ", (stream or b"").decode("utf-8", "replace")).strip()
            if text:
                return text[:400]
        return ""

    @staticmethod
    def _parse(stdout: bytes | str) -> dict | None:
        text = stdout.decode("utf-8", "replace") if isinstance(stdout, bytes) else (stdout or "")
        text = text.strip()
        try:
            report = json.loads(text) if text else None
        except ValueError:
            return None
        return report if isinstance(report, dict) else None

    def _output(self, completed: subprocess.CompletedProcess, source: Path) -> Path:
        outputs = self._select(self._parse(completed.stdout or b""), completed.returncode,
                               Path(source), self._detail(completed))
        return outputs[0]

    @staticmethod
    def _select(report: dict | None, returncode: int, source: Path, detail: str) -> list[Path]:
        entry = None
        items = report.get("files") if isinstance(report, dict) else None
        if isinstance(items, list):
            entries = [item for item in items if isinstance(item, dict)]
            entry = next((item for item in entries if Path(str(item.get("source", ""))) == source), None)
            if entry is None and len(entries) == 1:
                entry = entries[0]
        if returncode != 0:
            reason = str(entry.get("error") or "") if entry else ""
            if not reason and isinstance(report, dict):
                reason = str(report.get("error") or "")
            if returncode == 3 and not reason:
                raise FileeError("Filee 没有可转换的内容（退出码 3）")
            raise FileeError(f"Filee 转换失败（退出码 {returncode}）：{reason or detail or '没有输出'}")
        if entry is None:
            raise FileeError(f"Filee 没有返回转换结果：{detail or '输出为空'}")
        if entry.get("state") != "done":
            reason = entry.get("error") or entry.get("state") or "未知状态"
            raise FileeError(f"Filee 转换失败：{reason}")
        outputs = entry.get("outputs")
        if not isinstance(outputs, list) or not outputs:
            raise FileeError("Filee 报告转换成功但没有输出文件")
        paths: list[Path] = []
        for item in outputs:
            path = Path(str(item))
            if not path.is_file():
                raise FileeError(f"Filee 输出文件不存在：{path.name}")
            paths.append(path)
        return paths


class AssetCollector:
    """Content-addressed copies of inline images and files shipped beside the HTML."""

    def __init__(self, folder: Path, store: TaskStore, task_id: str, source_id: str, filename: str,
                 resources: dict[str, bytes], *, staging: Path | None = None,
                 asset_url_prefix: str = "../"):
        self.folder = folder
        self.store = store
        self.task_id = task_id
        self.source_id = source_id
        self.filename = filename
        self.resources = resources
        self.staging = Path(staging).resolve() if staging is not None else None
        self.asset_url_prefix = asset_url_prefix
        self._records: dict[str, dict[str, Any]] = {}
        self._refs: list[str] = []

    def localize(self, value: str) -> str:
        try:
            data, mime, origin = self._read(value)
        except (ValueError, binascii.Error, OSError) as exc:
            # One damaged image must not discard an otherwise readable document.
            self.store.add_diagnostic(self.task_id, "warning", "file_asset_invalid", str(exc),
                                      {"src": value[:200]})
            return value
        if data is None:
            if self._unresolved(value):
                self.store.add_diagnostic(self.task_id, "warning", "file_asset_missing",
                                          f"无法解析图片引用：{value[:200]}", {"src": value[:200]})
            return value
        # Pages live in ``pages/`` by default (``../assets/...``), while chapter
        # edits use app-absolute ``/content/<sourceId>/assets/...`` URLs.
        return f"{self.asset_url_prefix}{self._register(data, mime, origin)}"

    def markdown_url(self, value: str) -> str | None:
        """Resolve one Markdown image reference to an app-absolute URL, or None to keep it."""
        try:
            data, mime, origin = self._read(value)
        except (ValueError, binascii.Error, OSError) as exc:
            self.store.add_diagnostic(self.task_id, "warning", "file_asset_invalid", str(exc),
                                      {"src": value[:200]})
            return None
        if data is None:
            if self._unresolved(value):
                self.store.add_diagnostic(self.task_id, "warning", "file_asset_missing",
                                          f"无法解析图片引用：{value[:200]}", {"src": value[:200]})
            return None
        return f"/content/{self.source_id}/{self._register(data, mime, origin)}"

    def rewrite_markdown(self, markdown: str) -> str:
        """Point the stored Markdown at the localized assets so editing and export resolve them."""

        def swap(match: re.Match[str]) -> str:
            dest = match.group("dest")
            wrapped = dest.startswith("<") and dest.endswith(">")
            localized = self.markdown_url(dest[1:-1] if wrapped else dest)
            if localized is None:
                return match.group(0)
            return f'{match.group("prefix")}{f"<{localized}>" if wrapped else localized}{match.group("suffix")}'

        return _MD_HTML_SRC.sub(swap, _MD_IMAGE.sub(swap, markdown))

    def _register(self, data: bytes, mime: str, origin: str) -> str:
        digest = hashlib.sha256(data).hexdigest()
        relative = f"assets/{digest}{_extension(mime, Path(origin).suffix)}"
        if relative not in self._records:
            publish(self.folder / relative, data)
            self._records[relative] = {
                "id": digest, "original_url": f"file:///{quote(self.filename)}#asset/{digest}",
                "local_path": relative, "content_type": mime or None, "size": len(data), "checksum": digest,
            }
        if relative not in self._refs:
            self._refs.append(relative)
        return relative

    def _unresolved(self, value: str) -> bool:
        """Only local references can be missing; remote URLs stay untouched."""
        if not value:
            return False
        scheme = urlsplit(value).scheme
        if scheme == "file":
            return True
        if scheme or value.startswith(("#", "/")):
            return False
        return self.staging is not None

    def _inside(self, path: Path) -> Path | None:
        if self.staging is None:
            return None
        try:
            resolved = path.resolve()
            resolved.relative_to(self.staging)
        except (OSError, ValueError):
            return None
        return resolved

    def _read(self, value: str) -> tuple[bytes | None, str, str]:
        if value.startswith("data:"):
            mime, data = decode_data_url(value)
            return data, mime, ""
        parts = urlsplit(value)
        if parts.scheme == "file":
            # Filee rewrites relative Markdown images to absolute file:// URLs.
            path = self._inside(Path(unquote(parts.path)))
            if path is None or not path.is_file():
                return None, "", ""
            return path.read_bytes(), mimetypes.guess_type(path.name)[0] or "", str(path)
        if not value or value.startswith(("#", "/")) or parts.scheme:
            return None, "", ""  # Remote URLs and anchors stay untouched.
        name = unquote(re.split(r"[?#]", value, maxsplit=1)[0])
        name = re.sub(r"^(?:\./)+", "", name)
        data = self.resources.get(name) if name else None
        if data is None and name:
            data = self.resources.get(Path(name).name)
        if data is None and name:
            path = self._inside(self.staging / name) if self.staging is not None else None
            if path is not None and path.is_file():
                return path.read_bytes(), mimetypes.guess_type(path.name)[0] or "", str(path)
        if data is None:
            return None, "", ""
        return data, mimetypes.guess_type(name)[0] or "", name

    def commit(self) -> list[str]:
        self.store.save_assets(self.task_id, self.source_id, list(self._records.values()))
        return list(self._refs)


class DocumentPublisher:
    """Write one converted document into ``<root>/<sourceId>/``."""

    def __init__(self, root: Path, store: TaskStore):
        self.root = root
        self.store = store

    def publish(self, *, task_id: str, source: SourceConfig, filename: str, html: bytes | str,
                resources: dict[str, bytes] | None = None, attempt: int = 0,
                title: str | None = None, markdown: str | None = None,
                staging: Path | None = None, metadata: dict[str, Any] | None = None) -> dict[str, Any]:
        folder = self.root / source.id
        document = html.decode("utf-8", "replace") if isinstance(html, bytes) else html
        resources = dict(resources or {})
        layout_source_name = next((key.split("/", 1)[1] for key in resources if key.startswith("__layout_source__/")), None)
        layout_source = resources.pop(f"__layout_source__/{layout_source_name}", None) if layout_source_name else None
        soup = BeautifulSoup(document, "html.parser")
        for tag in soup.select(_REMOVED_TAGS):
            tag.decompose()
        body = soup.body if soup.body is not None else soup
        layout = metadata or analyse_layout(document, "html")
        assets = AssetCollector(folder, self.store, task_id, source.id, filename, resources or {},
                                staging=staging)
        rewrite_attributes(list(asset_attributes(body)), assets.localize)
        self._drop_unusable_images(body, folder, task_id)
        fragment = body.decode_contents().strip()
        if not fragment:
            raise ValueError("转换结果没有正文内容")
        encoded = fragment.encode("utf-8")
        checksum = hashlib.sha256(encoded).hexdigest()
        original_url = f"file:///{quote(filename)}"
        page_id = identifier(original_url)
        stem = Path(filename).stem or "document"
        if layout_source is not None and layout_source_name:
            source_rel = f"source/{layout_source_name}"
            publish(folder / source_rel, layout_source)
            layout = {**layout, "layout_track": "preserved_source", "layout_source": source_rel}
        record = {
            "id": page_id, "source_id": source.id, "parent_id": None,
            "title": title or stem, "slug": stem, "order": 0, "page_type": "article",
            "original_url": original_url, "local_path": f"pages/{page_id}.html", "checksum": checksum,
            **layout,
        }
        version_path = f"versions/{page_id}/{checksum}.html"
        publish(folder / version_path, encoded)
        publish(folder / record["local_path"], encoded)
        body_markdown = assets.rewrite_markdown(markdown) if markdown is not None else None
        refs = assets.commit()
        self.store.save_page(task_id, source.id, record, version_path=version_path, asset_refs=refs)
        if body_markdown is not None:
            self._save_markdown_body(source.id, record, body_markdown, fragment)
        manifest = {
            "sourceId": source.id, "sourceUrl": source.homepage, "importTaskId": task_id,
            "importAttempt": attempt, "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "pages": [record],
            "layout_preservation": {"track": layout.get("layout_track", "semantic"),
                                    "source": layout.get("layout_source")},
        }
        # The manifest rename is the publication marker, exactly like the crawler.
        publish(folder / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode())
        self.store._notify_search("sync_chapter", source.id, record["id"])
        return record

    def _drop_unusable_images(self, body, folder: Path, task_id: str) -> None:
        """Filee emits an empty src for images it could not read; a broken image helps nobody."""
        for node in body.find_all("img"):
            src = (node.get("src") or "").strip()
            if src and (src.startswith(("data:", "http:", "https:", "//", "#")) or urlsplit(src).scheme):
                continue
            if src:
                if src.startswith("/content/"):
                    content_rel = unquote(src.removeprefix("/content/").lstrip("/"))
                    if (self.root / content_rel).is_file():
                        continue
                relative = src.removeprefix("../")
                if (folder / "pages" / src).is_file() or (folder / relative).is_file():
                    continue
            self.store.add_diagnostic(task_id, "warning", "file_asset_missing",
                                      "图片没有可用的本地来源，已忽略", {"src": src[:200]})
            node.attrs.pop("src", None)

    def _save_markdown_body(self, source_id: str, record: dict[str, Any], markdown: str,
                            fragment: str) -> None:
        """Keep the original Markdown editable; the reader still renders the snapshot."""
        body = markdown_wrapper(markdown, fragment)
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                """INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,revision,sort_order)
                   VALUES(?,?,?,?,?,0,1,NULL)
                   ON CONFLICT(source_id,id) DO UPDATE SET title=excluded.title,
                     parent_id=excluded.parent_id,body=excluded.body,deleted=0,
                     revision=chapter_edits.revision+1""",
                (source_id, record["id"], record["title"], record.get("parent_id"), body),
            )


class FileImportService:
    """Decode uploads, convert them in the background and expose them as tasks."""

    def __init__(self, store: TaskStore, root: Path, imports, *, converter_class=FileeConverter):
        self.store = store
        self.root = root
        self.imports = imports
        self.publisher = DocumentPublisher(root, store)
        self.converter_class = converter_class
        self.uploads = store.path.parent / "uploads"
        self._work: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._worker: threading.Thread | None = None

    def submit(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("请求体必须是 JSON 对象")
        filename = self._filename(payload.get("filename"))
        target = self._target(payload.get("target"), extension_of(filename))
        data = self._decode(payload.get("data"))
        if not data:
            raise ValueError("文件内容为空")
        if len(data) > MAX_UPLOAD_BYTES:
            raise ValueError(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限")
        staged = self._stage(filename, data)
        try:
            source = SourceConfig(f"source-{uuid.uuid4()}", self._name(payload.get("name"), filename), "",
                                  description=f"上传文件导入：{filename}", kind=FILE_SOURCE_KIND)
            task = ImportProgress(f"task-{uuid.uuid4()}", source.id, status="queued",
                                  message="等待转换文件", source=source.as_dict())
            self.store.save_source(source)
            summary = self.imports.track(task)
        except Exception:
            self._discard(staged)
            raise
        self._ensure_worker()
        self._work.put((task, filename, staged, target))
        return summary

    def join(self, timeout: float = 30.0) -> bool:
        """Wait for submitted conversions; returns False on timeout."""
        deadline = time.monotonic() + timeout
        while self._work.unfinished_tasks:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.01)
        return True

    def import_chapter(self, source_id: str, payload: dict, chapters) -> dict[str, Any]:
        """Convert one local document and persist it as a new chapter inside ``source_id``."""
        if not self.store.get_source(source_id) or self.store.is_archived(source_id):
            raise LookupError("资料源不存在或已移入回收站")
        if not isinstance(payload, dict):
            raise ValueError("请求体必须是 JSON 对象")
        filename = self._filename(payload.get("filename"))
        ext = extension_of(filename)
        if payload.get("target") is not None:
            target = self._target(payload.get("target"), ext)
        else:
            target = "md" if ext in ("md", "markdown", "docx", "pdf") else "html"
        data = self._decode(payload.get("data"))
        if not data:
            raise ValueError("文件内容为空")
        if len(data) > MAX_UPLOAD_BYTES:
            raise ValueError(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限")

        explicit_title = payload.get("title")
        if explicit_title is not None and not isinstance(explicit_title, str):
            raise ValueError("章节标题应为文本")
        parent_id = payload.get("parentId")
        if parent_id == "":
            parent_id = None
        if parent_id is not None and not isinstance(parent_id, str):
            raise ValueError("上级目录 ID 应为文本")
        after_id = payload.get("afterId")
        if after_id == "":
            after_id = None
        if after_id is not None and not isinstance(after_id, str):
            raise ValueError("排序锚点 ID 应为文本")

        with self.store.db() as conn:
            existing_pages = chapters.catalog(source_id, conn)
        if parent_id is not None and (parent_id not in existing_pages or existing_pages[parent_id].get("deleted")):
            raise ValueError("上级目录不存在")

        staged = self._stage(filename, data)
        md_staging: Path | None = None
        try:
            document, markdown, md_staging = self._convert_chapter_document(filename, staged, ext, target)
            raw_html = document.html.decode("utf-8", "replace") if isinstance(document.html, bytes) else str(document.html)
            soup = BeautifulSoup(raw_html, "html.parser")
            chapter_title = self._extract_chapter_title(explicit_title, filename, markdown=markdown, soup=soup)
            for tag in soup.select(_REMOVED_TAGS):
                tag.decompose()
            body = soup.body if soup.body is not None else soup

            folder = self.root / source_id
            import_id = f"chapter-import-{uuid.uuid4()}"
            assets = AssetCollector(
                folder, self.store, import_id, source_id, filename,
                dict(document.resources or {}), staging=md_staging,
                asset_url_prefix=f"/content/{source_id}/",
            )
            rewrite_attributes(list(asset_attributes(body)), assets.localize)
            self.publisher._drop_unusable_images(body, folder, import_id)
            fragment = body.decode_contents().strip()
            if not fragment:
                raise ValueError("转换结果没有正文内容")
            body_markdown = assets.rewrite_markdown(markdown) if markdown is not None else None
            refs = assets.commit()
            chapter_body = markdown_wrapper(body_markdown, fragment) if body_markdown is not None else fragment

            effective_after_id = after_id
            if effective_after_id is None:
                visible = chapters.list(source_id)["pages"]
                siblings = [page for page in visible if page.get("parentId") == parent_id]
                if siblings:
                    effective_after_id = siblings[-1]["id"]

            created = chapters.change(source_id, None, "create", {
                "title": chapter_title,
                "parentId": parent_id,
                "afterId": effective_after_id,
                "body": chapter_body,
            })
            return {
                "pageId": created["id"],
                "id": created["id"],
                "sourceId": source_id,
                "title": chapter_title,
                "parentId": parent_id,
                "format": "md" if body_markdown is not None else "html",
                "assetCount": len(refs),
            }
        finally:
            if md_staging is not None:
                shutil.rmtree(md_staging, ignore_errors=True)
            self._discard(staged)

    def _convert_chapter_document(self, filename: str, staged: Path, ext: str, target: str
                                  ) -> tuple[ConvertedDocument, str | None, Path | None]:
        if ext in _HTML_EXTENSIONS and target == "html":
            return ConvertedDocument(staged.read_bytes(), {}, {}), None, None
        if target == "md":
            if ext in _MARKDOWN_EXTENSIONS:
                markdown = staged.read_text(encoding="utf-8", errors="replace")
                resources: dict[str, bytes] = {}
            else:
                pdf_result = self._try_convert_pdf_markdown(staged) if ext == "pdf" else None
                if pdf_result is not None:
                    markdown, resources = pdf_result
                else:
                    converted = self.converter_class().convert(staged, "md")
                    markdown = converted.html.decode("utf-8", "replace")
                    resources = converted.resources
            if not markdown.strip():
                raise ValueError("转换结果没有正文内容")
            rendered, staging = self._render_markdown_stage(filename, markdown, resources)
            return rendered, markdown, staging
        if ext == "pdf":
            pdf_result = self._try_convert_pdf_markdown(staged)
            if pdf_result is not None:
                markdown, resources = pdf_result
                rendered, staging = self._render_markdown_stage(filename, markdown, resources)
                return rendered, None, staging
        return self.converter_class().convert(staged, target), None, None

    def _try_convert_pdf_markdown(
        self,
        staged: Path,
        *,
        on_progress: Callable[[float], None] | None = None,
    ) -> tuple[str, dict[str, bytes]] | None:
        try:
            result = convert_pdf_to_markdown(staged, on_progress=on_progress)
        except PdfImportError as exc:
            logging.warning("PyMuPDF PDF 转换不可用或失败，自动回退到 Filee：%s", exc)
            return None
        if not result.markdown.strip():
            logging.warning("PyMuPDF PDF 转换结果为空，自动回退到 Filee")
            return None
        return result.markdown, result.resources

    def _render_markdown_stage(
        self,
        filename: str,
        markdown: str,
        resources: dict[str, bytes],
        *,
        staged: Path | None = None,
        ext: str | None = None,
        task: ImportProgress | None = None,
    ) -> tuple[ConvertedDocument, Path]:
        self.uploads.mkdir(parents=True, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix="mdstage-", dir=str(self.uploads)))
        try:
            stem = Path(filename).stem or "document"
            source = staging / f"{stem}.md"
            source.write_text(markdown, encoding="utf-8")
            for name, blob in resources.items():
                path = staging / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(blob)
            if task is not None:
                rendered = self.converter_class().convert_with_progress(
                    source, "html", on_progress=self._reporter(task))
            else:
                rendered = self.converter_class().convert(source, "html")
        except Exception:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        merged_resources = {**resources, **rendered.resources}
        metadata = (
            analyse_layout(staged, ext)
            if (staged is not None and ext is not None)
            else rendered.metadata
        )
        return replace(rendered, resources=merged_resources, metadata=metadata), staging

    @staticmethod
    def _clean_filename_title(filename: str) -> str:
        stem = (Path(filename).stem or filename).strip()
        if "__" in stem:
            first_part = stem.split("__", 1)[0].strip(" _-")
            if len(first_part) >= 2:
                stem = re.sub(r"_+", " ", first_part).strip()
        return stem[:120]

    @staticmethod
    def _extract_chapter_title(explicit_title: str | None, filename: str, *,
                               markdown: str | None = None, soup: BeautifulSoup | None = None) -> str:
        if explicit_title and explicit_title.strip():
            return explicit_title.strip()[:120]
        if markdown:
            in_fence = False
            non_empty_lines = 0
            seen_body_chars = 0
            early_h2: str | None = None
            for raw_line in markdown.replace("\r\n", "\n").splitlines():
                line = raw_line.strip()
                if line.startswith(("```", "~~~")):
                    in_fence = not in_fence
                    continue
                if in_fence or not line:
                    continue
                non_empty_lines += 1
                if non_empty_lines > 25 or seen_body_chars > 600:
                    break
                h1_match = re.match(r"^#\s+(.+?)\s*#*$", line)
                if h1_match:
                    cleaned = re.sub(r"[`*_~]+", "", h1_match.group(1)).strip()
                    if cleaned:
                        return cleaned[:120]
                if early_h2 is None and non_empty_lines <= 6 and seen_body_chars <= 120:
                    h2_match = re.match(r"^##\s+(.+?)\s*#*$", line)
                    if h2_match:
                        cleaned = re.sub(r"[`*_~]+", "", h2_match.group(1)).strip()
                        if cleaned:
                            early_h2 = cleaned[:120]
                            continue
                if not line.startswith("!["):
                    seen_body_chars += len(line)
            if early_h2:
                return early_h2
        if soup is not None:
            body = soup.body if soup.body is not None else soup
            h1 = body.find("h1")
            if h1 is not None:
                preceding_chars = 0
                for prev in h1.previous_elements:
                    if isinstance(prev, str):
                        preceding_chars += len(prev.strip())
                        if preceding_chars > 600:
                            break
                if preceding_chars <= 600:
                    text = re.sub(r"\s+", " ", h1.get_text(" ", strip=True)).strip()
                    if text:
                        return text[:120]
            title_node = soup.find("title")
            if title_node is not None:
                text = re.sub(r"\s+", " ", title_node.get_text(" ", strip=True)).strip()
                if text:
                    return text[:120]
        return FileImportService._clean_filename_title(filename)

    @staticmethod
    def _filename(value: Any) -> str:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("请提供文件名")
        # Only the basename survives, so an upload can never escape the upload folder.
        name = re.sub(r"[\x00-\x1f]", "", Path(value.replace("\\", "/")).name).strip()
        if not name or name in (".", "..") or "/" in name or "\\" in name:
            raise ValueError("文件名无效")
        if not is_source_ext(extension_of(name)):
            raise ValueError(f"目前仅支持导入 {'、'.join('.' + key for key in SOURCES)} 文件")
        return name

    @staticmethod
    def _target(value: Any, ext: str) -> str:
        if value is None:
            target = "html"
        elif not isinstance(value, str):
            raise ValueError("转换目标应为文本")
        else:
            target = value.strip().lower() or "html"
        allowed = ingest_targets_for(ext)
        if target not in allowed:
            raise ValueError(f"不支持将 .{ext} 转换为 {target}，可选目标：{'、'.join(allowed) or '无'}")
        return target

    @staticmethod
    def _name(value: Any, filename: str) -> str:
        if value is not None and not isinstance(value, str):
            raise ValueError("资料源名称应为文本")
        name = (value or "").strip()
        return name[:120] if name else Path(filename).stem or filename

    @staticmethod
    def _decode(value: Any) -> bytes:
        return decode_upload(value)

    def _stage(self, filename: str, data: bytes) -> Path:
        self.uploads.mkdir(parents=True, exist_ok=True)
        folder = self.uploads / uuid.uuid4().hex
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / filename
        target.write_bytes(data)
        return target

    @staticmethod
    def _discard(staged: Path) -> None:
        shutil.rmtree(staged.parent, ignore_errors=True)

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._worker is not None and self._worker.is_alive():
                return
            self._worker = threading.Thread(target=self._run, name="file-import-worker", daemon=True)
            self._worker.start()

    def _run(self) -> None:
        while True:
            task, filename, staged, target = self._work.get()
            try:
                self._convert(task, filename, staged, target)
            except Exception as exc:  # A failed conversion must still finish the task.
                logging.exception("File import %s failed", task.task_id)
                try:
                    self._fail(task, str(exc) or type(exc).__name__)
                except Exception:
                    logging.exception("Could not record the failed file import %s", task.task_id)
            finally:
                self._discard(staged)
                self._work.task_done()

    def _convert(self, task: ImportProgress, filename: str, staged: Path, target: str) -> None:
        self._update(task, status="running", message="正在转换文件…", progress=10)
        staging: Path | None = None
        try:
            document, markdown, staging = self._document(task, filename, staged, target)
        except FileeError as exc:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)
            self._fail(task, str(exc), code="filee_failed")
            return
        except Exception as exc:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)
            self._fail(task, str(exc) or type(exc).__name__)
            return
        try:
            # Complex imports retain the uploaded source for layout-preserving export.
            if document.metadata.get("layout_complexity") == "complex":
                document.resources[f"__layout_source__/{filename}"] = staged.read_bytes()
                document = replace(
                    document,
                    metadata={**document.metadata, "layout_track": "preserved_source",
                              "layout_source_name": filename},
                )
            self._update(task, message="正在写入内容…", progress=60)
            source = SourceConfig.from_dict(task.source)
            self.publisher.publish(task_id=task.task_id, source=source, filename=filename,
                                   html=document.html, resources=document.resources,
                                   attempt=task.attempt, title=Path(filename).stem,
                                   markdown=markdown, staging=staging, metadata=document.metadata)
            self._update(task, message="正在写入内容…", progress=95)
        finally:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)
        self._update(task, status="succeeded", message="导入完成", progress=100)

    def _document(self, task: ImportProgress, filename: str, staged: Path, target: str
                  ) -> tuple[ConvertedDocument, str | None, Path | None]:
        ext = extension_of(filename)
        if ext in _HTML_EXTENSIONS and target == "html":
            # html -> html has no engine, so the upload is parsed directly.
            return ConvertedDocument(staged.read_bytes(), {}, analyse_layout(staged.read_bytes(), ext)), None, None
        if target == "md":
            return self._markdown_document(task, filename, staged, ext)
        if ext == "pdf":
            pdf_result = self._try_convert_pdf_markdown(staged, on_progress=self._reporter(task))
            if pdf_result is not None:
                markdown, resources = pdf_result
                rendered, staging = self._render_markdown_stage(
                    filename, markdown, resources, staged=staged, ext=ext, task=task,
                )
                return rendered, None, staging
        document = self.converter_class().convert_with_progress(
            staged, target, on_progress=self._reporter(task))
        return document, None, None

    def _markdown_document(self, task: ImportProgress, filename: str, staged: Path, ext: str
                           ) -> tuple[ConvertedDocument, str, Path]:
        if ext in _MARKDOWN_EXTENSIONS:
            markdown = staged.read_text(encoding="utf-8", errors="replace")
            resources: dict[str, bytes] = {}
        else:
            pdf_result = (
                self._try_convert_pdf_markdown(staged, on_progress=self._reporter(task))
                if ext == "pdf"
                else None
            )
            if pdf_result is not None:
                markdown, resources = pdf_result
            else:
                converted = self.converter_class().convert_with_progress(
                    staged, "md", on_progress=self._reporter(task))
                markdown = converted.html.decode("utf-8", "replace")
                resources = converted.resources
        # Preserve complexity classification from the uploaded source, not the
        # flattened HTML intermediate produced for the reader.
        rendered, staging = self._render_markdown_stage(
            filename, markdown, resources, staged=staged, ext=ext, task=task,
        )
        return rendered, markdown, staging

    def _reporter(self, task: ImportProgress) -> Callable[[float], None]:
        state = {"progress": task.progress}

        def report(fraction: float) -> None:
            progress = 10 + int(50 * max(0.0, min(1.0, fraction)))
            if progress <= state["progress"]:
                return
            state["progress"] = progress
            self._update(task, message="正在转换文件…", progress=progress)

        return report

    def _update(self, task: ImportProgress, *, status: str | None = None, message: str | None = None,
                progress: int | None = None) -> None:
        if status is not None:
            task.status = status
            if status == "running" and not task.started_at:
                task.started_at = utc_now()
            if status in ("succeeded", "failed"):
                task.finished_at = utc_now()
        if message is not None:
            task.message = message
        if progress is not None:
            task.progress = progress
        self.imports.track(task)

    def _fail(self, task: ImportProgress, error: str, *, code: str = "file_import_failed") -> None:
        self.store.add_diagnostic(task.task_id, "error", code, error, {"sourceId": task.source_id})
        task.error = error
        self._update(task, status="failed", message="文件导入失败")
