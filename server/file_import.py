"""Convert an uploaded document with the Filee CLI into a reader snapshot.

The crawler handles websites; this module handles a single uploaded file. It
runs the external converter without a shell, rewrites inline and side-car
images into the source's ``assets/`` folder and publishes the same layout the
crawler writes (``manifest.json``, ``pages/<pageId>.html``) so the existing
catalog, chapters and import polling APIs keep working unchanged.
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
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, unquote_to_bytes, urlsplit

from bs4 import BeautifulSoup

from .article_assets import asset_attributes, rewrite_attributes
from .models import FILE_SOURCE_KIND, ImportProgress, SourceConfig
from .snapshot_files import identifier, publish
from .task_store import TaskStore, utc_now

# Extension -> Filee target. Extending the spike to more formats starts here.
FILE_TARGETS = {"docx": "html"}
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
CONVERT_TIMEOUT = 240.0
ENABLE_ENV = "LEARNING_FILE_IMPORT"
DEFAULT_CLI = (Path(__file__).resolve().parents[1] / ".tools" / "filee" / "Filee-2.6.0-osx-arm64"
               / "Filee.app" / "Contents" / "MacOS" / "filee-cli")

_DATA_URL = re.compile(r"^data:(?P<mime>[^,;]*)(?P<parameters>[^,]*),(?P<payload>.*)$", re.S)
_MIME_EXTENSIONS = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/gif": ".gif",
    "image/webp": ".webp", "image/svg+xml": ".svg", "image/bmp": ".bmp",
    "image/tiff": ".tif", "image/x-emf": ".emf", "image/x-wmf": ".wmf",
}
# Tags a reader snapshot must never contain; src/lib/catalog.ts drops them anyway.
_REMOVED_TAGS = "script, style, link, meta, base, title"


class FileeError(RuntimeError):
    """A conversion failure whose message can be shown to the uploader."""


def file_import_enabled() -> bool:
    """Opt-in switch so deployments and the front end can ship without Filee."""
    return os.environ.get(ENABLE_ENV, "").strip() == "1"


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


def _extension(mime: str, fallback: str = "") -> str:
    known = _MIME_EXTENSIONS.get((mime or "").split(";")[0].strip().lower())
    return known or mimetypes.guess_extension((mime or "").split(";")[0].strip().lower()) or fallback


@dataclass(frozen=True)
class ConvertedDocument:
    """The converted HTML plus files the CLI wrote next to it."""

    html: bytes
    resources: dict[str, bytes] = field(default_factory=dict)


class FileeConverter:
    """Run ``filee convert`` without a shell and validate its JSON report."""

    def __init__(self, cli: Path | str | None = None, *, timeout: float = CONVERT_TIMEOUT):
        self.cli = Path(cli or os.environ.get("FILEE_CLI") or DEFAULT_CLI)
        self.timeout = timeout

    def command(self, source: Path, target: str, outdir: Path) -> list[str]:
        return [str(self.cli), "convert", str(source), "--to", target, "-o", str(outdir), "--json", "--quiet"]

    def convert(self, source: Path, target: str = "html") -> ConvertedDocument:
        if not self.cli.is_file():
            raise FileeError(f"未找到 Filee 命令行工具：{self.cli}")
        with tempfile.TemporaryDirectory(prefix="filee-") as name:
            outdir = Path(name)
            completed = self._invoke(self.command(source, target, outdir))
            output = self._output(completed, source)
            resources = {}
            for path in sorted(outdir.rglob("*")):
                if not path.is_file() or path == output:
                    continue
                try:
                    key = path.relative_to(output.parent).as_posix()
                except ValueError:
                    key = path.relative_to(outdir).as_posix()
                resources[key] = path.read_bytes()
            return ConvertedDocument(output.read_bytes(), resources)

    def _invoke(self, command: list[str]) -> subprocess.CompletedProcess:
        try:
            return subprocess.run(command, capture_output=True, timeout=self.timeout, check=False,
                                  stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired as exc:
            raise FileeError(f"Filee 转换超时（超过 {self.timeout:g} 秒）") from exc
        except OSError as exc:
            raise FileeError(f"无法启动 Filee：{exc}") from exc

    @staticmethod
    def _detail(completed: subprocess.CompletedProcess) -> str:
        for stream in (completed.stderr, completed.stdout):
            text = re.sub(r"\s+", " ", (stream or b"").decode("utf-8", "replace")).strip()
            if text:
                return text[:400]
        return ""

    def _output(self, completed: subprocess.CompletedProcess, source: Path) -> Path:
        stdout = (completed.stdout or b"").decode("utf-8", "replace").strip()
        try:
            report = json.loads(stdout) if stdout else None
        except ValueError:
            report = None
        entry = None
        items = report.get("files") if isinstance(report, dict) else None
        if isinstance(items, list):
            entries = [item for item in items if isinstance(item, dict)]
            entry = next((item for item in entries if Path(str(item.get("source", ""))) == source), None)
            if entry is None and len(entries) == 1:
                entry = entries[0]
        if completed.returncode != 0:
            reason = str(entry.get("error") or "") if entry else ""
            raise FileeError(f"Filee 转换失败（退出码 {completed.returncode}）：{reason or self._detail(completed) or '没有输出'}")
        if entry is None:
            raise FileeError(f"Filee 没有返回转换结果：{self._detail(completed) or '输出为空'}")
        if entry.get("state") != "done":
            reason = entry.get("error") or entry.get("state") or "未知状态"
            raise FileeError(f"Filee 转换失败：{reason}")
        outputs = entry.get("outputs")
        if not isinstance(outputs, list) or not outputs:
            raise FileeError("Filee 报告转换成功但没有输出文件")
        output = Path(str(outputs[0]))
        if not output.is_file():
            raise FileeError(f"Filee 输出文件不存在：{output.name}")
        return output


class AssetCollector:
    """Content-addressed copies of inline images and files shipped beside the HTML."""

    def __init__(self, folder: Path, store: TaskStore, task_id: str, source_id: str, filename: str,
                 resources: dict[str, bytes]):
        self.folder = folder
        self.store = store
        self.task_id = task_id
        self.source_id = source_id
        self.filename = filename
        self.resources = resources
        self._records: dict[str, dict[str, Any]] = {}
        self._refs: list[str] = []

    def localize(self, value: str) -> str:
        try:
            data, mime, origin = self._read(value)
        except (ValueError, binascii.Error) as exc:
            # One damaged image must not discard an otherwise readable document.
            self.store.add_diagnostic(self.task_id, "warning", "file_asset_invalid", str(exc),
                                      {"src": value[:200]})
            return value
        if data is None:
            return value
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

    def _read(self, value: str) -> tuple[bytes | None, str, str]:
        if value.startswith("data:"):
            mime, data = decode_data_url(value)
            return data, mime, ""
        if not value or value.startswith(("#", "/")) or urlsplit(value).scheme:
            return None, "", ""  # Remote URLs and anchors stay untouched.
        name = unquote(re.split(r"[?#]", value, maxsplit=1)[0])
        name = re.sub(r"^(?:\./)+", "", name)
        data = self.resources.get(name) if name else None
        if data is None and name:
            data = self.resources.get(Path(name).name)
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
                title: str | None = None) -> dict[str, Any]:
        folder = self.root / source.id
        document = html.decode("utf-8", "replace") if isinstance(html, bytes) else html
        soup = BeautifulSoup(document, "html.parser")
        for tag in soup.select(_REMOVED_TAGS):
            tag.decompose()
        body = soup.body if soup.body is not None else soup
        assets = AssetCollector(folder, self.store, task_id, source.id, filename, resources or {})
        rewrite_attributes(list(asset_attributes(body)), assets.localize)
        fragment = body.decode_contents().strip()
        if not fragment:
            raise ValueError("转换结果没有正文内容")
        encoded = fragment.encode("utf-8")
        checksum = hashlib.sha256(encoded).hexdigest()
        original_url = f"file:///{quote(filename)}"
        page_id = identifier(original_url)
        stem = Path(filename).stem or "document"
        record = {
            "id": page_id, "source_id": source.id, "parent_id": None,
            "title": title or stem, "slug": stem, "order": 0, "page_type": "article",
            "original_url": original_url, "local_path": f"pages/{page_id}.html", "checksum": checksum,
        }
        version_path = f"versions/{page_id}/{checksum}.html"
        publish(folder / version_path, encoded)
        publish(folder / record["local_path"], encoded)
        refs = assets.commit()
        self.store.save_page(task_id, source.id, record, version_path=version_path, asset_refs=refs)
        manifest = {
            "sourceId": source.id, "sourceUrl": source.homepage, "importTaskId": task_id,
            "importAttempt": attempt, "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "pages": [record],
        }
        # The manifest rename is the publication marker, exactly like the crawler.
        publish(folder / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode())
        return record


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
        target = FILE_TARGETS[Path(filename).suffix.lower().lstrip(".")]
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
            staged.unlink(missing_ok=True)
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

    @staticmethod
    def _filename(value: Any) -> str:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("请提供文件名")
        # Only the basename survives, so an upload can never escape the upload folder.
        name = re.sub(r"[\x00-\x1f]", "", Path(value.replace("\\", "/")).name).strip()
        if not name or name in (".", "..") or "/" in name or "\\" in name:
            raise ValueError("文件名无效")
        suffix = Path(name).suffix.lower().lstrip(".")
        if suffix not in FILE_TARGETS:
            raise ValueError(f"目前仅支持导入 {'、'.join('.' + key for key in FILE_TARGETS)} 文件")
        return name

    @staticmethod
    def _name(value: Any, filename: str) -> str:
        if value is not None and not isinstance(value, str):
            raise ValueError("资料源名称应为文本")
        name = (value or "").strip()
        return name[:120] if name else Path(filename).stem or filename

    @staticmethod
    def _decode(value: Any) -> bytes:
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

    def _stage(self, filename: str, data: bytes) -> Path:
        self.uploads.mkdir(parents=True, exist_ok=True)
        target = self.uploads / f"{uuid.uuid4().hex}-{filename}"
        target.write_bytes(data)
        return target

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
                staged.unlink(missing_ok=True)
                self._work.task_done()

    def _convert(self, task: ImportProgress, filename: str, staged: Path, target: str) -> None:
        self._update(task, status="running", message="正在转换文件…", progress=10)
        try:
            document = self.converter_class().convert(staged, target)
        except FileeError as exc:
            self._fail(task, str(exc), code="filee_failed")
            return
        self._update(task, message="正在写入内容…", progress=60)
        source = SourceConfig.from_dict(task.source)
        self.publisher.publish(task_id=task.task_id, source=source, filename=filename,
                               html=document.html, resources=document.resources,
                               attempt=task.attempt, title=Path(filename).stem)
        self._update(task, status="succeeded", message="导入完成", progress=100)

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
