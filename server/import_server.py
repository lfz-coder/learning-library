from __future__ import annotations

import base64
import hashlib
from hmac import compare_digest as hmac_compare_digest
import json
import mimetypes
import os
import select
import socket
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote, parse_qsl

from .asset_upload import (
    AssetUploadError,
    MAX_JSON_ASSET_BYTES,
    MAX_MULTIPART_BYTES,
    MIME_TO_EXT,
    parse_json_upload,
    parse_multipart_upload,
    save_diagram_pair,
    save_source_asset,
)
from .diagram_sanitize import DiagramValidationError
from .auto_backup import (
    AutoBackupConflict,
    AutoBackupError,
    AutoBackupManager,
    MAX_SNAPSHOT_UPLOAD_BYTES,
)
from .backup import (
    build_backup_payload,
    create_backup_zip,
    get_max_backup_bytes,
    restore_backup_json,
    restore_backup_zip,
)
from .chapters import ChapterConflict, Chapters
from .media_gc import clean_orphan_media, scan_orphan_media
from .models import ACTIVE_IMPORT_STATUSES, SourceConfig
from .convert_formats import MAX_UPLOAD_BYTES, capabilities, formats_payload
from .convert_jobs import ConvertJobError, ConvertJobService, ConvertPayloadTooLarge
from .dictionary import DictionaryService
from .review_service import ReviewService
from .exporter import (
    export_chapter_markdown,
    export_source_markdown,
    export_source_zip,
    invalidate_source_frameworks_cache,
    source_frameworks,
)
from .framework_scope import FrameworkSelectionRequired
from .file_import import FileImportService, FileeError
from .management import manage
from .live_preview import live_preview
from .import_control import BrowserSessionError
from .import_queue import ImportConflict, ImportQueue
from .lan_transfer import LanTransferManager
from .media_mirror import MediaMirrorError, MediaMirrorSyncer
from .mcp_auth import (
    McpAuthError,
    authenticate_mcp_request,
    build_mcp_config_payload,
    ensure_mcp_config,
    record_mcp_call,
    rotate_mcp_token,
    set_mcp_enabled,
)
from .mcp_server import (
    McpRuntime,
    SERVER_INFO,
    SUPPORTED_PROTOCOL_VERSIONS,
    handle_mcp_jsonrpc,
    list_tool_descriptors_for_ui,
)
from .net_guard import validate_proxy_url
from .search_index import SearchIndex
from .integrity_check import run_storage_integrity_check
from .portable import (
    DataDirLock,
    DataDirLockConflict,
    ensure_portable_manifest,
    resolve_storage_layout,
)
from .storage_paths import (
    decode_save_export_payload,
    get_storage_paths_info,
    open_allowed_path,
    save_to_default_export_dir,
    set_default_export_dir,
)
from .task_store import (
    NoteConflict,
    TaskStore,
    get_history_retention_days,
    normalize_note_color,
    normalize_note_style,
    normalize_note_tags,
    utc_now,
)
from .trash import TrashCleaner

LAYOUT = resolve_storage_layout()
ROOT = LAYOUT.content_dir
DATA = LAYOUT.data_root
if LAYOUT.unified:
    LAYOUT.ensure_dirs()
STORE = TaskStore(
    LAYOUT.db_path,
    data_root=LAYOUT.data_root if LAYOUT.unified else None,
    content_root=ROOT,
    storage_mode=LAYOUT.mode,
    local_prefs_path=LAYOUT.local_prefs_path if (LAYOUT.unified or os.environ.get("LEARNING_CACHE_DIR")) else None,
)
if LAYOUT.unified:
    ensure_portable_manifest(LAYOUT.data_root, library_id=STORE.get_library_id())
DATA_LOCK: DataDirLock | None = None
CHAPTERS = Chapters(STORE, ROOT)
IMPORT_WORKERS = max(1, min(8, int(os.getenv("IMPORT_WORKERS", "2"))))
IMPORTS = ImportQueue(STORE, ROOT, workers=IMPORT_WORKERS, manual_login=True)
FILE_IMPORTS = FileImportService(STORE, ROOT, IMPORTS, uploads_dir=LAYOUT.uploads_dir)
CONVERT_JOBS = ConvertJobService()
TRASH_CLEANER = TrashCleaner(STORE, CHAPTERS, IMPORTS)
DICTIONARY = DictionaryService(
    DATA,
    audio_cache_dir=LAYOUT.dict_audio_cache_dir if LAYOUT.unified else None,
)
REVIEW = ReviewService(STORE, CHAPTERS, DICTIONARY)
SEARCH = SearchIndex(STORE, CHAPTERS, ROOT)
STORE.search_index = SEARCH
LAN_TRANSFER = LanTransferManager(
    STORE,
    CHAPTERS,
    ROOT,
    DATA,
    cache_dir=LAYOUT.cache_dir,
    local_prefs_path=LAYOUT.local_prefs_path if (LAYOUT.unified or os.environ.get("LEARNING_CACHE_DIR")) else None,
)
_READ_ONLY_ENV = (os.environ.get("LEARNING_READ_ONLY") or "").strip().lower() in ("1", "true", "yes")
_LOCAL_PREFS_PATH = LAYOUT.local_prefs_path if (LAYOUT.unified or os.environ.get("LEARNING_CACHE_DIR")) else None

AUTO_BACKUP = AutoBackupManager(
    STORE,
    LAYOUT,
    search_index=SEARCH,
    local_prefs_path=_LOCAL_PREFS_PATH,
    read_only=_READ_ONLY_ENV,
)
MEDIA_MIRROR = MediaMirrorSyncer(
    STORE,
    ROOT,
    layout=LAYOUT,
    local_prefs_path=_LOCAL_PREFS_PATH,
    backup_dir_provider=AUTO_BACKUP.resolve_backup_dir,
    read_only=_READ_ONLY_ENV,
)

_MEDIA_MIRROR_TRIGGER_REASONS = frozenset({
    "import_succeeded",
    "media_upload",
    "asset_upload",
    "asset_fetch_url",
    "media_fetch_url",
    "chapter_import_file",
    "diagram_save",
    "backup_restore",
    "single_source_zip_import",
    "lan_import_zip",
})


def _mark_backup_dirty(reason: str) -> None:
    try:
        AUTO_BACKUP.mark_dirty(reason)
    except Exception:
        pass
    if reason in _MEDIA_MIRROR_TRIGGER_REASONS:
        try:
            MEDIA_MIRROR.trigger_async(reason)
        except Exception:
            pass


IMPORTS.on_mutation = _mark_backup_dirty
LAN_TRANSFER.on_mutation = _mark_backup_dirty
METRICS = {"requests": 0}
# A 50 MB file is ~67 MB of base64, so the JSON envelope gets a little headroom.
MAX_JSON_BYTES = int(MAX_UPLOAD_BYTES * 4 / 3) + 1024 * 1024

_CONTENT_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".xhtml": "application/xhtml+xml; charset=utf-8",
    ".xht": "application/xhtml+xml; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".mhtml": "multipart/related",
    ".mht": "multipart/related",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
    ".srt": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".svg": "image/svg+xml",
    ".svgz": "image/svg+xml",
    ".drawio": "application/xml; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
}

_ACTIVE_CONTENT_DOC_EXTS = frozenset({
    ".html", ".htm", ".xhtml", ".xht", ".xml", ".svg", ".svgz", ".mhtml", ".mht",
})


def _is_active_content_doc(path: Path, content_type: str) -> bool:
    if path.suffix.lower() in _ACTIVE_CONTENT_DOC_EXTS:
        return True
    ct_base = (content_type or "").split(";", 1)[0].strip().lower()
    if ct_base in ("text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml", "multipart/related"):
        return True
    return any(token in ct_base for token in ("html", "xml", "svg"))


def _guess_content_type(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in _CONTENT_MIME_TYPES:
        return _CONTENT_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


def _parse_byte_range(range_header: str | None, file_size: int) -> tuple[int, int] | None:
    """Parse a single HTTP byte Range header.

    Returns (start, end) inclusive, None if no usable bytes Range header was provided,
    or raises ValueError when the requested byte range is unsatisfiable (HTTP 416).
    """
    if not range_header:
        return None
    raw = range_header.strip()
    if not raw.lower().startswith("bytes="):
        return None
    spec = raw[6:].strip()
    if not spec or "," in spec:
        return None
    start_str, sep, end_str = spec.partition("-")
    if not sep:
        return None
    start_str = start_str.strip()
    end_str = end_str.strip()
    if file_size <= 0:
        raise ValueError("empty file")
    if not start_str:
        # Suffix range: bytes=-N
        if not end_str or not end_str.isdigit():
            return None
        suffix = int(end_str)
        if suffix <= 0:
            raise ValueError("unsatisfiable suffix range")
        start = max(0, file_size - suffix)
        return start, file_size - 1
    if not start_str.isdigit():
        return None
    start = int(start_str)
    if start >= file_size:
        raise ValueError("range start beyond end of file")
    if not end_str:
        end = file_size - 1
    else:
        if not end_str.isdigit():
            return None
        end = int(end_str)
        if end < start:
            raise ValueError("range end before start")
        end = min(end, file_size - 1)
    return start, end


class PayloadTooLarge(Exception):
    """The request body is bigger than the largest upload the server accepts."""


class _PreviewCancellation(threading.Event):
    """Propagate a reader's aborted GET to both network clients without another thread."""

    def __init__(self, connection: socket.socket):
        super().__init__()
        self.connection = connection

    def is_set(self) -> bool:
        if super().is_set():
            return True
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            if not readable or self.connection.recv(1, socket.MSG_PEEK):
                return False
        except (OSError, ValueError):
            pass
        self.set()
        return True


class Handler(BaseHTTPRequestHandler):
    def _attachment_headers(self, filename: str, content_type: str, size: int) -> None:
        ascii_fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in '"\\;' else "_" for ch in filename) or "export"
        encoded = quote(filename, safe="")
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.send_header("content-disposition", f"attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}")
        self.send_header("content-length", str(size))
        self.end_headers()

    def send_attachment(self, filename: str, content_type: str, data: bytes) -> None:
        self._attachment_headers(filename, content_type, len(data))
        self.wfile.write(data)

    def send_file(self, path: Path, content_type: str, filename: str) -> None:
        """Stream a finished conversion from disk instead of buffering it."""
        self._attachment_headers(filename, content_type, path.stat().st_size)
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(256 * 1024), b""):
                self.wfile.write(chunk)

    def send_json(
        self,
        status: int,
        payload: object,
        *,
        etag: str | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        if status == 204 or (status == 202 and payload is None):
            self.send_response(status)
            if extra_headers:
                for key, value in extra_headers.items():
                    self.send_header(key, value)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        if etag:
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "private, no-store")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    @staticmethod
    def _is_trusted_desktop_origin(origin: str) -> bool:
        o = (origin or "").strip().lower()
        if not o:
            return False
        if o in ("tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"):
            return True
        return (
            o.startswith("http://localhost:")
            or o.startswith("http://127.0.0.1:")
            or o in ("http://localhost", "http://127.0.0.1")
        )

    def end_headers(self) -> None:
        origin = (self.headers.get("Origin") or "").strip() if hasattr(self, "headers") and self.headers else ""
        if origin and self._is_trusted_desktop_origin(origin):
            buf = getattr(self, "_headers_buffer", None) or []
            has_acao = any(
                (line.decode("latin-1", errors="ignore") if isinstance(line, (bytes, bytearray)) else str(line))
                .lower()
                .startswith("access-control-allow-origin:")
                for line in buf
            )
            if not has_acao:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS")
                self.send_header(
                    "Access-Control-Allow-Headers",
                    "Content-Type, Authorization, X-Learning-Token, X-API-Key, X-Import-Delta, X-Pair-Code, X-Filename, Accept, If-None-Match, If-Modified-Since, Cache-Control, Pragma, Range",
                )
                self.send_header(
                    "Access-Control-Expose-Headers",
                    "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag",
                )
                self.send_header("Access-Control-Max-Age", "600")
        super().end_headers()

    @staticmethod
    def _mcp_cors_headers() -> dict[str, str]:
        return {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Accept, MCP-Protocol-Version, Mcp-Session-Id",
        }

    def _mcp_endpoint_url(self) -> str:
        override = (os.environ.get("LEARNING_MCP_ENDPOINT_URL") or "").strip()
        if override:
            return override
        return f"http://127.0.0.1:{self.server.server_port}/mcp"

    def handle_mcp_admin(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if path == "/api/mcp/config":
            if method == "GET":
                payload = build_mcp_config_payload(
                    STORE,
                    endpoint_url=self._mcp_endpoint_url(),
                    tools=list_tool_descriptors_for_ui(),
                )
                self.send_json(200, payload)
                return True
            if method == "PUT":
                try:
                    data = self.read_json()
                    if "enabled" not in data or not isinstance(data["enabled"], bool):
                        raise ValueError("请提供布尔类型的 enabled 字段")
                    set_mcp_enabled(STORE, data["enabled"])
                    payload = build_mcp_config_payload(
                        STORE,
                        endpoint_url=self._mcp_endpoint_url(),
                        tools=list_tool_descriptors_for_ui(),
                    )
                    self.send_json(200, payload)
                except ValueError as exc:
                    self.send_json(400, {"error": str(exc)})
                return True
        if path == "/api/mcp/token/rotate" and method == "POST":
            rotate_mcp_token(STORE)
            payload = build_mcp_config_payload(
                STORE,
                endpoint_url=self._mcp_endpoint_url(),
                tools=list_tool_descriptors_for_ui(),
            )
            self.send_json(200, payload)
            return True
        return False

    def handle_mcp_endpoint(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if path != "/mcp":
            return False
        cors = self._mcp_cors_headers()
        if method == "OPTIONS":
            self.send_json(204, None, extra_headers=cors)
            return True
        try:
            authenticate_mcp_request(STORE, self.headers)
        except McpAuthError as exc:
            headers = {**cors, **exc.headers}
            self.send_json(exc.status, {"error": str(exc)}, extra_headers=headers)
            return True

        if method == "GET":
            self.send_json(
                405,
                {
                    "error": "Method Not Allowed: send JSON-RPC 2.0 requests via POST /mcp",
                    "server": SERVER_INFO,
                    "protocolVersions": list(SUPPORTED_PROTOCOL_VERSIONS),
                },
                extra_headers={**cors, "Allow": "POST, OPTIONS"},
            )
            return True

        if method != "POST":
            self.send_json(
                405,
                {"error": "Method Not Allowed"},
                extra_headers={**cors, "Allow": "POST, OPTIONS"},
            )
            return True

        try:
            length = int(self.headers.get("content-length", "0") or 0)
        except (TypeError, ValueError):
            self.send_json(
                400,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Invalid Content-Length"}},
                extra_headers=cors,
            )
            return True
        if length < 0 or length > MAX_JSON_BYTES:
            self.send_json(
                413 if length > MAX_JSON_BYTES else 400,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request size"}},
                extra_headers=cors,
            )
            return True
        try:
            raw_body = self.rfile.read(length) if length > 0 else b""
            rpc_payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
            self.send_json(
                400,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {exc}"}},
                extra_headers=cors,
            )
            return True

        record_mcp_call(STORE)
        active_search = STORE.search_index if getattr(STORE, "search_index", None) is not None else (SEARCH if SEARCH.store is STORE else None)
        rt = McpRuntime(
            STORE,
            CHAPTERS,
            IMPORTS,
            ROOT,
            search=active_search,
            dictionary=DICTIONARY,
            review=self._review_service(),
        )
        status, resp_payload = handle_mcp_jsonrpc(rt, rpc_payload)
        self.send_json(status, resp_payload, extra_headers=cors)
        return True

    def do_OPTIONS(self) -> None:
        if self.handle_mcp_endpoint("OPTIONS"):
            return
        self.send_json(204, None)

    def read_json(self, max_bytes: int | None = None) -> dict:
        limit = MAX_JSON_BYTES if max_bytes is None else max_bytes
        try:
            length = int(self.headers.get("content-length", "0") or 0)
        except (TypeError, ValueError) as exc:
            raise ValueError("请求体必须是有效 JSON") from exc
        if length < 0:
            raise ValueError("请求体必须是有效 JSON")
        if length > limit:
            # Reject before reading, so an oversized upload never lands in memory.
            raise PayloadTooLarge(f"请求体超过 {limit // (1024 * 1024)}MB 上限")
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(data, dict):
                raise ValueError("请求体必须是 JSON 对象")
            return data
        except (ValueError, json.JSONDecodeError) as exc:
            raise ValueError("请求体必须是有效 JSON") from exc

    def handle_convert(self, method: str) -> bool:
        path, _, query = self.path.partition("?")
        if not path.startswith("/api/convert") and path != "/api/export/convert":
            return False
        parts = [unquote(part) for part in path.strip("/").split("/") if part]
        try:
            if method == "GET" and parts == ["api", "convert", "formats"]:
                ext = dict(parse_qsl(query)).get("ext")
                self.send_json(200, capabilities(ext) if ext else formats_payload())
            elif method == "GET" and len(parts) == 4 and parts[:2] == ["api", "convert"] and parts[3] == "download":
                job_id = parts[2]
                params = dict(parse_qsl(query))
                result = CONVERT_JOBS.get(job_id).get("result") or {}
                filename = result.get("filename") or "converted"
                if (params.get("saveTo") or "").strip().lower() == "default":
                    saved = save_to_default_export_dir(STORE, filename, src_path=CONVERT_JOBS.path(job_id))
                    self.send_json(200, saved)
                else:
                    self.send_file(CONVERT_JOBS.path(job_id),
                                   result.get("contentType") or "application/octet-stream",
                                   filename)
            elif method == "GET" and len(parts) == 3 and parts[:2] == ["api", "convert"]:
                self.send_json(200, CONVERT_JOBS.get(parts[2]))
            elif method == "POST" and parts in (["api", "convert", "file"], ["api", "convert"]):
                ct = (self.headers.get("content-type") or "").strip()
                if ct.lower().startswith("multipart/form-data"):
                    try:
                        length = int(self.headers.get("content-length", "0") or 0)
                    except (TypeError, ValueError) as exc:
                        raise ValueError("Content-Length 无效") from exc
                    self.send_json(202, CONVERT_JOBS.submit_multipart_files(ct, self.rfile, length))
                else:
                    self.send_json(202, CONVERT_JOBS.submit_files(self.read_json()))
            elif method == "POST" and parts == ["api", "export", "convert"]:
                data = self.read_json()
                source_id = data.get("sourceId")
                if not isinstance(source_id, str) or not source_id.strip():
                    raise ValueError("请提供资料源 ID")
                page_id = data.get("pageId")
                if page_id is not None and not isinstance(page_id, str):
                    raise ValueError("章节 ID 应为文本")
                if "visual" in data:
                    visual = data["visual"]
                    if not isinstance(visual, bool):
                        raise ValueError("visual 参数应为布尔值")
                    job = CONVERT_JOBS.submit_export(STORE, CHAPTERS, source_id,
                                                     page_id or None, data.get("format"), visual, data.get("framework"), data.get("variant"))
                else:
                    if data.get("framework") is not None or data.get("variant") is not None:
                        job = CONVERT_JOBS.submit_export(STORE, CHAPTERS, source_id,
                                                         page_id or None, data.get("format"), False,
                                                         data.get("framework"), data.get("variant"))
                    else:
                        job = CONVERT_JOBS.submit_export(STORE, CHAPTERS, source_id,
                                                         page_id or None, data.get("format"))
                self.send_json(202, job)
            elif method == "DELETE" and len(parts) == 3 and parts[:2] == ["api", "convert"]:
                self.send_json(200, CONVERT_JOBS.cancel(parts[2]))
            else:
                return False
        except (PayloadTooLarge, ConvertPayloadTooLarge) as exc:
            self.send_json(413, {"error": str(exc)})
        except KeyError as exc:
            self.send_json(404, {"error": str(exc.args[0] if exc.args else exc)})
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except ConvertJobError as exc:
            self.send_json(422, {"error": str(exc)})
        except FrameworkSelectionRequired as exc:
            self.send_json(409, {"error": str(exc), "frameworks": exc.frameworks})
        except (TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        return True

    def handle_import(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if path != "/api/import" and not path.startswith("/api/import/"):
            return False
        parts = [unquote(part) for part in path.strip("/").split("/")[2:]]
        try:
            if method == "GET" and not parts:
                etag, payload = IMPORTS.snapshot(
                    self.headers.get("If-None-Match"), delta=self.headers.get("X-Import-Delta") == "1",
                )
                if payload is None:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                else:
                    self.send_json(200, payload, etag=etag)
            elif method == "GET" and len(parts) == 1:
                self.send_json(200, IMPORTS.get(parts[0]))
            elif method == "POST" and parts == ["file"]:
                task = FILE_IMPORTS.submit(self.read_json())
                invalidate_source_frameworks_cache(task.get("sourceId"))
                self.send_json(202, task)
            elif method == "POST" and parts == ["probe-video"]:
                from .video_import import is_bilibili_video_url, load_saved_bilibili_cookies, probe_video

                data = self.read_json()
                url = str(data.get("url") or "").strip()
                if not url:
                    raise ValueError("请提供视频链接")
                proxy = validate_proxy_url(str(data.get("proxy") or "").strip())
                browser_prof = str(data.get("browserProfile") or data.get("browser_profile") or "").strip()
                cookies: dict[str, str] | None = None
                if is_bilibili_video_url(url):
                    try:
                        saved_cookies = load_saved_bilibili_cookies(DATA, browser_profile=browser_prof)
                        if saved_cookies:
                            cookies = saved_cookies
                    except Exception:
                        cookies = None
                try:
                    result = probe_video(url, cookies=cookies, proxy=proxy)
                except (OSError, RuntimeError) as exc:
                    self.send_json(502, {"error": f"探测视频画质失败：{exc}"})
                    return True
                self.send_json(200, result)
            elif method == "POST" and not parts:
                data = self.read_json()
                raw_source = dict(data["source"])
                explicit_top_eps = None
                for key in ("selectedEpisodes", "selected_episodes", "episodeIndices", "episode_indices"):
                    if key in data and data[key] is not None:
                        explicit_top_eps = data[key]
                        break
                if explicit_top_eps is not None:
                    if not isinstance(explicit_top_eps, (list, tuple)):
                        raise ValueError("selectedEpisodes 应为分集列表")
                    cleaned_eps = [str(item).strip() for item in explicit_top_eps if str(item).strip()]
                    if not cleaned_eps:
                        raise ValueError("请至少选择一集")
                    if "selectedEpisodes" not in raw_source:
                        raw_source["selectedEpisodes"] = cleaned_eps
                source = SourceConfig.from_dict(raw_source)
                invalidate_source_frameworks_cache(source.id)
                self.send_json(202, IMPORTS.start(source, data.get("taskId")))
            elif method == "DELETE" and parts == ["history"]:
                self.send_json(200, IMPORTS.clear_finished_history())
            elif method == "DELETE" and len(parts) == 1:
                self.send_json(202, IMPORTS.cancel(parts[0]))
            elif method == "DELETE" and len(parts) == 2 and parts[1] == "history":
                self.send_json(200, IMPORTS.delete(parts[0]))
            elif method == "PUT" and len(parts) == 2 and parts[1] == "retry":
                self.send_json(202, IMPORTS.retry(parts[0]))
            elif method == "POST" and len(parts) == 2 and parts[1] == "confirm-login":
                self.send_json(202, IMPORTS.confirm_login(parts[0]))
            elif method == "POST" and len(parts) == 2 and parts[1] == "skip-page":
                self.send_json(202, IMPORTS.skip_page(parts[0]))
            elif method == "POST" and len(parts) == 2 and parts[1] == "fallback-quality":
                self.send_json(202, IMPORTS.fallback_quality(parts[0]))
            else:
                self.send_json(404, {"error": "Not found"})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except ImportConflict as exc:
            self.send_json(409, {"error": str(exc)})
        except BrowserSessionError as exc:
            self.send_json(503, {"error": str(exc)})
        except (PayloadTooLarge, ConvertPayloadTooLarge) as exc:
            self.send_json(413, {"error": str(exc)})
        return True

    def handle_chapter_import(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if method != "POST" or not path.startswith("/api/sources/") or not path.endswith("/chapters/import-file"):
            return False
        parts = [unquote(part) for part in path.strip("/").split("/") if part]
        if len(parts) != 5 or parts[:2] != ["api", "sources"] or parts[3:] != ["chapters", "import-file"]:
            return False
        source_id = parts[2]
        try:
            result = FILE_IMPORTS.import_chapter(source_id, self.read_json(), CHAPTERS)
            invalidate_source_frameworks_cache(source_id)
            _mark_backup_dirty("chapter_import_file")
            self.send_json(201, result)
        except (PayloadTooLarge, ConvertPayloadTooLarge) as exc:
            self.send_json(413, {"error": str(exc)})
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except ChapterConflict as exc:
            self.send_json(409, {"error": str(exc)})
        except FileeError as exc:
            self.send_json(422, {"error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        return True

    def handle_diagram_save(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if method != "POST" or not path.startswith("/api/sources/") or not path.endswith("/diagrams"):
            return False
        parts = [unquote(part) for part in path.strip("/").split("/") if part]
        if len(parts) != 4 or parts[:2] != ["api", "sources"] or parts[3] != "diagrams":
            return False
        source_id = parts[2]
        try:
            data = self.read_json(max_bytes=25 * 1024 * 1024)
            xml = data.get("xml")
            if not isinstance(xml, str) or not xml.strip():
                raise DiagramValidationError("缺少 draw.io XML 内容", status=400)
            svg = data.get("svg")
            page_svgs = data.get("pageSvgs") or data.get("page_svgs")
            if page_svgs is not None and not isinstance(page_svgs, list):
                raise DiagramValidationError("pageSvgs 必须是字符串数组", status=400)
            page_names = data.get("pageNames") or data.get("page_names")
            page_ids = data.get("pageIds") or data.get("page_ids")
            title = str(data.get("title") or "").strip()
            diagram_id = str(data.get("diagramId") or data.get("diagram_id") or "").strip() or None
            result = save_diagram_pair(
                STORE,
                ROOT,
                source_id,
                xml=xml,
                svg=svg if isinstance(svg, str) else None,
                page_svgs=page_svgs,
                title=title,
                diagram_id=diagram_id,
                page_names=page_names if isinstance(page_names, list) else None,
                page_ids=page_ids if isinstance(page_ids, list) else None,
            )
            _mark_backup_dirty("diagram_save")
            self.send_json(201, result)
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except (DiagramValidationError, AssetUploadError) as exc:
            self.send_json(exc.status, {"error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        return True

    def handle_asset_upload(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if method != "POST" or not path.startswith("/api/sources/") or not path.endswith("/assets/upload"):
            return False
        parts = [unquote(part) for part in path.strip("/").split("/") if part]
        if len(parts) != 5 or parts[:2] != ["api", "sources"] or parts[3:] != ["assets", "upload"]:
            return False
        source_id = parts[2]
        content_type = self.headers.get("content-type", "") or ""
        try:
            length = int(self.headers.get("content-length", "0") or 0)
        except (TypeError, ValueError):
            self.send_json(400, {"error": "无效的 Content-Length"})
            return True
        if length < 0:
            self.send_json(400, {"error": "无效的 Content-Length"})
            return True
        is_multipart = content_type.lower().startswith("multipart/form-data")
        hard_limit = MAX_MULTIPART_BYTES if is_multipart else MAX_JSON_ASSET_BYTES
        if length > hard_limit:
            self.send_json(413, {"error": f"上传请求超过 {hard_limit // (1024 * 1024)}MB 上限"})
            return True
        try:
            body = self.rfile.read(length) if length > 0 else b""
            if is_multipart:
                filename, mime, binary = parse_multipart_upload(content_type, body)
            else:
                filename, mime, binary = parse_json_upload(body)
            result = save_source_asset(
                STORE,
                ROOT,
                source_id,
                filename=filename,
                content_type=mime,
                data=binary,
            )
            _mark_backup_dirty("asset_upload")
            self.send_json(201, result)
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except AssetUploadError as exc:
            self.send_json(exc.status, {"error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        return True

    def handle_media_inspect_and_fetch(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if method != "POST":
            return False
        if path == "/api/media/inspect":
            from .media_inspect import inspect_media_url
            from .video_import import is_bilibili_video_url, load_saved_bilibili_cookies
            try:
                data = self.read_json()
                url = str(data.get("url") or "").strip()
                if not url:
                    raise ValueError("请提供有效网址")
                proxy = validate_proxy_url(str(data.get("proxy") or "").strip())
                browser_prof = str(data.get("browserProfile") or data.get("browser_profile") or "").strip()
                allow_sniff = bool(data.get("allowBrowserSniff", True))
                cookies: dict[str, str] | None = None
                if is_bilibili_video_url(url):
                    try:
                        cookies = load_saved_bilibili_cookies(DATA, browser_profile=browser_prof) or None
                    except Exception:
                        cookies = None
                result = inspect_media_url(
                    url,
                    cookies=cookies,
                    proxy=proxy,
                    allow_browser_sniff=allow_sniff,
                )
                self.send_json(200, result)
            except PayloadTooLarge as exc:
                self.send_json(413, {"error": str(exc)})
            except (KeyError, TypeError, ValueError) as exc:
                self.send_json(400, {"error": str(exc)})
            except Exception as exc:
                self.send_json(502, {"error": f"网址识别失败：{exc}"})
            return True

        if path == "/api/media/fetch-url":
            from .media_inspect import fetch_remote_media
            try:
                data = self.read_json()
                url = str(data.get("url") or "").strip()
                if not url:
                    raise ValueError("请提供媒体网址")
                result = fetch_remote_media(
                    url,
                    media_dir=ROOT / "_media",
                    referer=str(data.get("referer") or "").strip(),
                    proxy=validate_proxy_url(str(data.get("proxy") or "").strip()),
                    allow_browser_sniff=bool(data.get("allowBrowserSniff", True)),
                )
                _mark_backup_dirty("media_fetch_url")
                self.send_json(201, result)
            except PayloadTooLarge as exc:
                self.send_json(413, {"error": str(exc)})
            except AssetUploadError as exc:
                self.send_json(exc.status, {"error": str(exc)})
            except (KeyError, TypeError, ValueError) as exc:
                self.send_json(400, {"error": str(exc)})
            except Exception as exc:
                self.send_json(502, {"error": f"媒体抓取失败：{exc}"})
            return True

        if path.startswith("/api/sources/") and path.endswith("/assets/fetch-url"):
            parts = [unquote(part) for part in path.strip("/").split("/") if part]
            if len(parts) != 5 or parts[:2] != ["api", "sources"] or parts[3:] != ["assets", "fetch-url"]:
                return False
            source_id = parts[2]
            from .media_inspect import fetch_remote_media
            try:
                data = self.read_json()
                url = str(data.get("url") or "").strip()
                if not url:
                    raise ValueError("请提供媒体网址")
                result = fetch_remote_media(
                    url,
                    store=STORE,
                    root=ROOT,
                    source_id=source_id,
                    referer=str(data.get("referer") or "").strip(),
                    proxy=validate_proxy_url(str(data.get("proxy") or "").strip()),
                    allow_browser_sniff=bool(data.get("allowBrowserSniff", True)),
                )
                _mark_backup_dirty("asset_fetch_url")
                self.send_json(201, result)
            except PayloadTooLarge as exc:
                self.send_json(413, {"error": str(exc)})
            except LookupError as exc:
                self.send_json(404, {"error": str(exc)})
            except AssetUploadError as exc:
                self.send_json(exc.status, {"error": str(exc)})
            except (KeyError, TypeError, ValueError) as exc:
                self.send_json(400, {"error": str(exc)})
            except Exception as exc:
                self.send_json(502, {"error": f"媒体抓取失败：{exc}"})
            return True

        return False

    def _review_service(self) -> ReviewService:
        if REVIEW.store is STORE and REVIEW.chapters is CHAPTERS and REVIEW.dictionary is DICTIONARY:
            return REVIEW
        return ReviewService(STORE, CHAPTERS, DICTIONARY)

    def handle_review(self, method: str) -> bool:
        path_only, _, query = self.path.partition("?")
        if not (path_only.startswith("/api/review") or path_only.startswith("/api/vocabulary")):
            return False
        params = dict(parse_qsl(query))
        review = self._review_service()
        try:
            if path_only == "/api/review/summary" and method == "GET":
                source_id = params.get("sourceId") or params.get("source_id") or None
                self.send_json(200, review.get_summary(source_id=source_id))
                return True
            if path_only == "/api/review/queue" and method == "GET":
                source_id = params.get("sourceId") or params.get("source_id") or None
                types_raw = params.get("types") or None
                due_raw = (params.get("dueOnly") or params.get("due_only") or "1").strip().lower()
                due_only = due_raw not in ("0", "false", "no")
                limit_raw = params.get("limit")
                limit = int(limit_raw) if limit_raw not in (None, "") else 50
                self.send_json(
                    200,
                    review.list_queue(
                        source_id=source_id,
                        types=types_raw,
                        due_only=due_only,
                        limit=limit,
                    ),
                )
                return True
            if path_only == "/api/review/submit" and method == "POST":
                data = self.read_json()
                item_type = data.get("itemType") or data.get("item_type") or ""
                item_id = data.get("itemId") or data.get("item_id") or ""
                rating = data.get("rating") or ""
                res = review.submit_review(item_type, item_id, rating)
                _mark_backup_dirty("review_submit")
                self.send_json(200, res)
                return True
            if path_only == "/api/review/reset" and method == "POST":
                data = self.read_json()
                item_type = data.get("itemType") or data.get("item_type") or ""
                item_id = data.get("itemId") or data.get("item_id") or ""
                res = review.reset_review(item_type, item_id)
                _mark_backup_dirty("review_reset")
                self.send_json(200, res)
                return True

            if path_only == "/api/vocabulary/status" and method == "GET":
                word = params.get("word") or params.get("q") or ""
                self.send_json(200, review.lookup_status(word))
                return True
            if path_only == "/api/vocabulary" and method == "GET":
                q = params.get("q") or params.get("query") or None
                source_id = params.get("sourceId") or params.get("source_id") or None
                mastered_raw = (params.get("mastered") or "").strip().lower()
                mastered: bool | None = None
                if mastered_raw in ("1", "true", "yes"):
                    mastered = True
                elif mastered_raw in ("0", "false", "no"):
                    mastered = False
                limit_raw = params.get("limit")
                limit = int(limit_raw) if limit_raw not in (None, "") else 200
                self.send_json(
                    200,
                    review.list_vocabulary(
                        query=q,
                        source_id=source_id,
                        mastered=mastered,
                        limit=limit,
                    ),
                )
                return True
            if path_only == "/api/vocabulary" and method == "POST":
                data = self.read_json()
                res = review.save_vocabulary(
                    data.get("word"),
                    phonetic=data.get("phonetic"),
                    meanings=data.get("meanings"),
                    tags=data.get("tags"),
                    lemma=data.get("lemma"),
                    lemma_hint=data.get("lemmaHint") if "lemmaHint" in data else data.get("lemma_hint"),
                    source_id=data.get("sourceId") if "sourceId" in data else data.get("source_id"),
                    page_id=data.get("pageId") if "pageId" in data else data.get("page_id"),
                    page_title=data.get("pageTitle") if "pageTitle" in data else data.get("page_title"),
                    context_snippet=data.get("contextSnippet") if "contextSnippet" in data else data.get("context_snippet"),
                    note=data.get("note"),
                    mastered=data.get("mastered"),
                )
                _mark_backup_dirty("vocabulary_save")
                self.send_json(201 if res["created"] else 200, res)
                return True
            if path_only.startswith("/api/vocabulary/"):
                vocab_id = unquote(path_only.removeprefix("/api/vocabulary/")).strip()
                if not vocab_id or "/" in vocab_id:
                    return False
                if method == "PUT":
                    data = self.read_json()
                    res = review.update_vocabulary(vocab_id, data)
                    _mark_backup_dirty("vocabulary_update")
                    self.send_json(200, res)
                    return True
                if method == "DELETE":
                    res = review.delete_vocabulary(vocab_id=vocab_id)
                    _mark_backup_dirty("vocabulary_delete")
                    self.send_json(200, res)
                    return True
            return False
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
            return True
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
            return True

    def _verify_internal_token(self) -> bool:
        expected = (os.environ.get("LEARNING_INTERNAL_TOKEN") or "").strip()
        if not expected:
            return True
        provided = (self.headers.get("X-Learning-Token") or "").strip()
        if not provided:
            auth = (self.headers.get("Authorization") or "").strip()
            if auth.lower().startswith("bearer "):
                provided = auth[7:].strip()
        if not provided and "?" in self.path:
            params = dict(parse_qsl(self.path.partition("?")[2]))
            provided = (params.get("token") or "").strip()
        return bool(provided) and hmac_compare_digest(provided, expected)

    @staticmethod
    def _is_read_only_mode() -> bool:
        return (os.environ.get("LEARNING_READ_ONLY") or "").strip().lower() in ("1", "true", "yes")

    def _check_desktop_guard(self, method: str) -> bool:
        """Enforce internal token (when configured) and read-only mode on /api/* endpoints.

        Returns True if the request was rejected and a response was already sent.
        """
        path = self.path.partition("?")[0]
        if not path.startswith("/api/"):
            return False
        if path == "/api/health" and method == "GET":
            return False
        if not self._verify_internal_token():
            self.send_json(401, {"error": "缺少或无效的内部启动令牌"})
            return True
        if self._is_read_only_mode() and method in ("POST", "PUT", "DELETE", "PATCH"):
            if path in (
                "/api/auto-backup/media-mirror/run",
                "/api/auto-backup/media-mirror/cancel",
                "/api/auto-backup/config",
            ):
                self.send_json(403, {
                    "error": "只读模式下禁止修改自动备份或执行冷媒体同步操作",
                    "readOnly": True,
                })
                return True
            parts = [p for p in path.strip("/").split("/") if p]
            if (
                method == "DELETE"
                and len(parts) in (6, 7)
                and parts[0] == "api"
                and parts[1] == "library"
                and parts[3] == "chapters"
                and parts[5] == "history"
            ):
                self.send_json(403, {
                    "error": "只读模式下禁止删除章节历史快照",
                    "readOnly": True,
                })
                return True
            if path not in ("/api/system/prepare-shutdown", "/api/storage/open-path"):
                self.send_json(423, {
                    "error": "当前处于只读浏览模式，已禁用写入操作",
                    "readOnly": True,
                })
                return True
        return False

    def handle_system(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if path == "/api/health" and method == "GET":
            self.send_json(200, {
                "ok": True,
                "storageMode": LAYOUT.mode if STORE is not None else "unknown",
                "singleFileSafeMode": bool(getattr(STORE, "single_file_safe_mode", False)),
                "journalMode": str(getattr(STORE, "journal_mode", "WAL")),
                "readOnly": self._is_read_only_mode(),
            })
            return True
        if path != "/api/system/prepare-shutdown" or method != "POST":
            return False
        client_ip = (self.client_address[0] if self.client_address else "") or ""
        if client_ip not in ("127.0.0.1", "::1"):
            self.send_json(403, {"error": "系统安全退出接口仅允许本机访问"})
            return True
        if not self._verify_internal_token():
            self.send_json(401, {"error": "缺少或无效的内部启动令牌"})
            return True
        try:
            raw_len = int(self.headers.get("Content-Length") or "0")
            data = self.read_json() if raw_len > 0 else {}
        except (ValueError, PayloadTooLarge) as exc:
            self.send_json(400, {"error": str(exc)})
            return True
        mode = str(data.get("mode") or "shutdown").strip().lower()
        if mode not in ("shutdown", "migrate"):
            mode = "shutdown"
        active_tasks = [t for t in STORE.recover() if t.status in ACTIVE_IMPORT_STATUSES]
        lock_released = False
        if mode == "shutdown":
            from .browser_session import BrowserSession
            try:
                LAN_TRANSFER.disable()
            except Exception:
                pass
            try:
                IMPORTS.shutdown(timeout=8.0)
            except Exception:
                pass
            try:
                BrowserSession.close_all_active()
            except Exception:
                pass
            try:
                MEDIA_MIRROR.stop(timeout=2.0)
            except Exception:
                pass
            try:
                AUTO_BACKUP.stop(timeout=2.0)
                AUTO_BACKUP.flush_if_dirty(reason="shutdown", timeout=4.0)
            except Exception:
                pass
            checkpoint = STORE.checkpoint("TRUNCATE")
            if DATA_LOCK is not None:
                lock_released = DATA_LOCK.release()
            self.send_json(200, {
                "ok": bool(checkpoint.get("ok", True)),
                "mode": "shutdown",
                "checkpoint": checkpoint,
                "lockReleased": lock_released,
                "activeImports": 0,
                "safeToCopy": bool(checkpoint.get("ok", True)),
                "message": "已完成安全落盘并释放锁，可以安全退出或弹出设备",
            })
            return True
        # mode == "migrate": flush DB without killing running server
        if active_tasks:
            self.send_json(409, {
                "ok": False,
                "mode": "migrate",
                "activeImports": len(active_tasks),
                "safeToCopy": False,
                "error": f"当前有 {len(active_tasks)} 个导入任务正在运行，请等待完成或取消后再准备迁移",
            })
            return True
        checkpoint = STORE.checkpoint("TRUNCATE")
        self.send_json(200, {
            "ok": bool(checkpoint.get("ok", True)),
            "mode": "migrate",
            "checkpoint": checkpoint,
            "lockReleased": False,
            "activeImports": 0,
            "safeToCopy": bool(checkpoint.get("ok", True)),
            "message": "已完成数据库安全落盘（WAL 已合并），现在可以安全拷贝数据目录或弹出移动盘",
        })
        return True

    def handle_storage(self, method: str) -> bool:
        path, _, query = self.path.partition("?")
        if path not in (
            "/api/storage/paths",
            "/api/storage/export-path",
            "/api/storage/open-path",
            "/api/storage/save-export",
            "/api/storage/integrity-check",
        ):
            return False
        try:
            active_layout = LAYOUT if (DATA == LAYOUT.data_root and ROOT == LAYOUT.content_dir) else None
            if method == "GET" and path == "/api/storage/paths":
                info = get_storage_paths_info(STORE, DATA, ROOT, layout=active_layout)
                info["readOnly"] = self._is_read_only_mode()
                self.send_json(200, info)
                return True
            if method == "GET" and path == "/api/storage/integrity-check":
                params = dict(parse_qsl(query))
                mode = (params.get("mode") or "quick").strip().lower()
                active_ids = {t.source_id for t in STORE.recover() if t.status in ACTIVE_IMPORT_STATUSES}
                result = run_storage_integrity_check(
                    STORE,
                    ROOT,
                    mode=mode,
                    active_import_source_ids=active_ids,
                )
                self.send_json(200, result)
                return True
            if method in ("PUT", "POST") and path == "/api/storage/export-path":
                data = self.read_json()
                raw_path = data.get("path")
                create_if_missing = bool(data.get("createIfMissing", False))
                set_default_export_dir(STORE, raw_path, create_if_missing=create_if_missing, data_dir=DATA)
                self.send_json(200, get_storage_paths_info(STORE, DATA, ROOT, layout=active_layout))
                return True
            if method == "POST" and path == "/api/storage/open-path":
                data = self.read_json()
                target = str(data.get("target") or "")
                file_path = data.get("path")
                result = open_allowed_path(
                    STORE,
                    DATA,
                    ROOT,
                    target,
                    file_path if isinstance(file_path, str) else None,
                    backup_dir=self._auto_backup_manager().resolve_backup_dir(),
                    media_mirror_dir=self._media_mirror_syncer().resolve_mirror_dir(),
                )
                self.send_json(200, result)
                return True
            if method == "POST" and path == "/api/storage/save-export":
                data = self.read_json()
                filename, raw_bytes = decode_save_export_payload(data)
                saved = save_to_default_export_dir(STORE, filename, data=raw_bytes)
                self.send_json(200, saved)
                return True
            return False
        except (PayloadTooLarge, ConvertPayloadTooLarge) as exc:
            self.send_json(413, {"error": str(exc)})
        except PermissionError as exc:
            self.send_json(403, {"error": str(exc)})
        except FileNotFoundError as exc:
            self.send_json(404, {"error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            self.send_json(500, {"error": str(exc)})
        return True

    def _auto_backup_manager(self) -> AutoBackupManager:
        if AUTO_BACKUP.store is STORE:
            return AUTO_BACKUP
        return AutoBackupManager(
            STORE,
            LAYOUT if (DATA == LAYOUT.data_root and ROOT == LAYOUT.content_dir) else None,
            search_index=STORE.search_index if getattr(STORE, "search_index", None) is not None else (
                SEARCH if SEARCH.store is STORE else None
            ),
            read_only=self._is_read_only_mode(),
        )

    def _media_mirror_syncer(self) -> MediaMirrorSyncer:
        if MEDIA_MIRROR.store is STORE and MEDIA_MIRROR.content_dir == ROOT.resolve():
            return MEDIA_MIRROR
        mgr = self._auto_backup_manager()
        return MediaMirrorSyncer(
            STORE,
            ROOT,
            layout=LAYOUT if (DATA == LAYOUT.data_root and ROOT == LAYOUT.content_dir) else None,
            local_prefs_path=getattr(STORE, "local_prefs_path", None),
            backup_dir_provider=mgr.resolve_backup_dir,
            read_only=self._is_read_only_mode(),
        )

    def handle_auto_backup(self, method: str) -> bool:
        path_only, _, query = self.path.partition("?")
        if not path_only.startswith("/api/auto-backup"):
            return False
        parts = [unquote(p) for p in path_only.strip("/").split("/") if p]
        params = dict(parse_qsl(query))
        mgr = self._auto_backup_manager()
        try:
            if method == "GET" and parts == ["api", "auto-backup", "media-mirror", "status"]:
                mirror_status = self._media_mirror_syncer().status()
                if self._is_read_only_mode():
                    mirror_status = {**mirror_status, "readOnly": True, "enabled": False}
                self.send_json(200, mirror_status)
                return True
            if method == "POST" and parts == ["api", "auto-backup", "media-mirror", "run"]:
                syncer = self._media_mirror_syncer()
                if self._is_read_only_mode() or syncer.read_only:
                    raise PermissionError("只读模式下禁止执行冷媒体同步操作")
                raw_len = int(self.headers.get("Content-Length") or "0")
                data = self.read_json() if raw_len > 0 else {}
                strict_sha256 = bool(data.get("strict") or data.get("strictSha256") or False)
                blocking = bool(data.get("blocking", False))
                trigger = str(data.get("trigger") or "manual").strip() or "manual"
                if blocking:
                    res = syncer.run_sync(strict_sha256=strict_sha256, trigger=trigger)
                else:
                    res = syncer.start_async(strict_sha256=strict_sha256, trigger=trigger, require_enabled=False)
                self.send_json(200, res)
                return True
            if method == "POST" and parts == ["api", "auto-backup", "media-mirror", "cancel"]:
                syncer = self._media_mirror_syncer()
                if self._is_read_only_mode() or syncer.read_only:
                    raise PermissionError("只读模式下禁止操作冷媒体同步")
                self.send_json(200, syncer.cancel())
                return True
            if method == "GET" and parts == ["api", "auto-backup", "status"]:
                ab_status = mgr.status()
                if self._is_read_only_mode():
                    ab_status = {**ab_status, "readOnly": True, "enabled": False, "mediaMirrorEnabled": False, "health": "disabled"}
                self.send_json(200, ab_status)
                return True
            if method == "PUT" and parts == ["api", "auto-backup", "config"]:
                if self._is_read_only_mode() or mgr.read_only:
                    raise PermissionError("只读模式下禁止修改自动备份配置")
                data = self.read_json()
                enabled = data.get("enabled") if "enabled" in data else None
                backup_dir = data.get("backupDir") if "backupDir" in data else None
                create_if_missing = bool(data.get("createIfMissing", True))
                media_mirror_enabled = (
                    data.get("mediaMirrorEnabled") if "mediaMirrorEnabled" in data else None
                )
                media_mirror_dir = (
                    data.get("mediaMirrorDir") if "mediaMirrorDir" in data else None
                )
                self.send_json(
                    200,
                    mgr.update_config(
                        enabled=enabled,
                        backup_dir=backup_dir,
                        create_if_missing=create_if_missing,
                        media_mirror_enabled=media_mirror_enabled,
                        media_mirror_dir=media_mirror_dir,
                    ),
                )
                return True
            if method == "POST" and parts == ["api", "auto-backup", "run"]:
                raw_len = int(self.headers.get("Content-Length") or "0")
                data = self.read_json() if raw_len > 0 else {}
                trigger = str(data.get("trigger") or "manual").strip() or "manual"
                raw_tier = str(data.get("tier") or "manual").strip() or "manual"
                tier = raw_tier if raw_tier in ("manual", "realtime") else "manual"
                res = mgr.create_snapshot(trigger=trigger, tier=tier, force=True)
                self.send_json(200, {**res, "status": mgr.status()})
                return True
            if method == "GET" and parts == ["api", "auto-backup", "snapshots"]:
                self.send_json(200, {"items": mgr.list_snapshots()})
                return True
            if method == "GET" and len(parts) == 5 and parts[:3] == ["api", "auto-backup", "snapshots"] and parts[4] == "download":
                snap_id = parts[3]
                snap_path = mgr.resolve_snapshot_path(snap_id)
                self.send_file(snap_path, "application/zip", snap_path.name)
                return True
            if method == "POST" and parts == ["api", "auto-backup", "restore"]:
                data = self.read_json()
                snap_id = str(data.get("snapshotId") or "").strip()
                if not snap_id:
                    raise ValueError("请指定要恢复的快照 ID")
                mode = str(data.get("mode") or "replace").strip().lower()
                res = mgr.restore_snapshot(snap_id, mode=mode, rebuild_search_sync=False)
                self.send_json(200, res)
                return True
            if method == "POST" and parts == ["api", "auto-backup", "import-restore"]:
                content_type = (self.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                mode = (params.get("mode") or "merge").strip().lower()
                fd, tmp_name = tempfile.mkstemp(prefix="ll-snap-import-", suffix=".koma-snap.zip")
                os.close(fd)
                tmp_path = Path(tmp_name)
                try:
                    if content_type == "application/json":
                        data = self.read_json(max_bytes=MAX_SNAPSHOT_UPLOAD_BYTES)
                        if "mode" in data and data["mode"]:
                            mode = str(data["mode"]).strip().lower()
                        raw_b64 = data.get("contentBase64")
                        if not isinstance(raw_b64, str) or not raw_b64.strip():
                            raise ValueError("请提供快照文件内容")
                        binary = base64.b64decode(raw_b64.strip())
                        tmp_path.write_bytes(binary)
                    else:
                        try:
                            length = int(self.headers.get("content-length", "0") or 0)
                        except (TypeError, ValueError) as exc:
                            raise ValueError("无效的 Content-Length") from exc
                        if length <= 0:
                            raise ValueError("上传的快照文件不能为空")
                        if length > MAX_SNAPSHOT_UPLOAD_BYTES:
                            raise PayloadTooLarge(f"快照文件超过 {MAX_SNAPSHOT_UPLOAD_BYTES // (1024 * 1024)}MB 上限")
                        remaining = length
                        with tmp_path.open("wb") as out:
                            while remaining > 0:
                                chunk = self.rfile.read(min(256 * 1024, remaining))
                                if not chunk:
                                    break
                                out.write(chunk)
                                remaining -= len(chunk)
                        if remaining > 0:
                            raise ValueError("快照上传中断，文件不完整")
                    res = mgr.import_and_restore_zip(tmp_path, mode=mode, rebuild_search_sync=False)
                    self.send_json(200, res)
                finally:
                    tmp_path.unlink(missing_ok=True)
                return True
            return False
        except (PayloadTooLarge, ConvertPayloadTooLarge) as exc:
            self.send_json(413, {"error": str(exc)})
        except PermissionError as exc:
            self.send_json(403, {"error": str(exc)})
        except AutoBackupConflict as exc:
            self.send_json(409, {"error": str(exc)})
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except (KeyError, TypeError, ValueError, base64.binascii.Error) as exc:
            self.send_json(400, {"error": str(exc)})
        except (AutoBackupError, MediaMirrorError) as exc:
            self.send_json(500, {"error": str(exc)})
        except Exception as exc:
            self.send_json(500, {"error": f"自动备份操作失败：{exc}"})
        return True

    def handle_lan_transfer(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if path not in (
            "/api/lan-transfer/status",
            "/api/lan-transfer/enable",
            "/api/lan-transfer/disable",
            "/api/lan-transfer/refresh-code",
            "/api/lan-transfer/apk",
        ):
            return False
        client_ip = (self.client_address[0] if self.client_address else "") or ""
        if client_ip not in ("127.0.0.1", "::1"):
            self.send_json(403, {"error": "局域网快传管理接口仅允许本机访问"})
            return True
        try:
            if method == "GET" and path == "/api/lan-transfer/status":
                self.send_json(200, LAN_TRANSFER.status())
                return True
            if method == "POST" and path == "/api/lan-transfer/enable":
                raw_len = int(self.headers.get("Content-Length") or "0")
                data = self.read_json() if raw_len > 0 else {}
                ttl = data.get("ttlSeconds") if isinstance(data, dict) else None
                port = data.get("port") if isinstance(data, dict) else None
                self.send_json(200, LAN_TRANSFER.enable(ttl_seconds=ttl, port=port))
                return True
            if method == "POST" and path == "/api/lan-transfer/disable":
                self.send_json(200, LAN_TRANSFER.disable())
                return True
            if method == "POST" and path == "/api/lan-transfer/refresh-code":
                raw_len = int(self.headers.get("Content-Length") or "0")
                data = self.read_json() if raw_len > 0 else {}
                ttl = data.get("ttlSeconds") if isinstance(data, dict) else None
                self.send_json(200, LAN_TRANSFER.refresh_code(ttl_seconds=ttl))
                return True
            if method == "POST" and path == "/api/lan-transfer/apk":
                raw_len = int(self.headers.get("Content-Length") or "0")
                data = self.read_json() if raw_len > 0 else {}
                apk_path = data.get("path") if isinstance(data, dict) else ""
                self.send_json(200, LAN_TRANSFER.set_apk_path(apk_path))
                return True
            return False
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            self.send_json(500, {"error": f"局域网快传操作失败：{exc}"})
        return True

    def handle_chapter_subtitles(self, method: str) -> bool:
        path = self.path.partition("?")[0]
        if method not in ("POST", "DELETE"):
            return False
        if not path.startswith("/api/sources/") or not path.endswith("/subtitles"):
            return False
        parts = [unquote(p) for p in path.strip("/").split("/")]
        if len(parts) != 6 or parts[:2] != ["api", "sources"] or parts[3] != "chapters" or parts[5] != "subtitles":
            return False
        source_id, page_id = parts[2], parts[4]
        try:
            if method == "POST":
                data = self.read_json()
                content: str | bytes
                if isinstance(data.get("contentBase64"), str) and data["contentBase64"].strip():
                    import base64
                    content = base64.b64decode(data["contentBase64"].strip())
                elif isinstance(data.get("content"), str):
                    content = data["content"]
                else:
                    raise ValueError("请提供字幕文件内容")
                filename = str(data.get("filename") or "subtitles.srt").strip() or "subtitles.srt"
                label = str(data.get("label") or "").strip()
                srclang = str(data.get("srclang") or "zh").strip() or "zh"
                result = CHAPTERS.set_chapter_subtitles(
                    source_id,
                    page_id,
                    content=content,
                    filename=filename,
                    label=label,
                    srclang=srclang,
                )
                _mark_backup_dirty("subtitles_set")
                self.send_json(200, result)
                return True
            result = CHAPTERS.clear_chapter_subtitles(source_id, page_id)
            _mark_backup_dirty("subtitles_clear")
            self.send_json(200, result)
            return True
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
            return True
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
            return True
        except Exception as exc:
            self.send_json(500, {"error": f"字幕操作失败：{exc}"})
            return True

    def do_POST(self) -> None:
        if self._check_desktop_guard("POST"):
            return
        if self.handle_system("POST"):
            return
        if self.handle_chapter_subtitles("POST"):
            return
        if self.handle_mcp_endpoint("POST"):
            return
        if self.handle_mcp_admin("POST"):
            return
        if self.handle_storage("POST"):
            return
        if self.handle_auto_backup("POST"):
            return
        if self.handle_lan_transfer("POST"):
            return
        if self.handle_review("POST"):
            return
        if self.handle_import("POST"):
            return
        if self.handle_convert("POST"):
            return
        if self.handle_chapter_import("POST"):
            return
        if self.handle_diagram_save("POST"):
            return
        if self.handle_asset_upload("POST"):
            return
        if self.handle_media_inspect_and_fetch("POST"):
            return
        if manage(self, "POST", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER, on_mutation=_mark_backup_dirty):
            return
        if self.path.partition("?")[0] == "/api/backup/restore":
            self._handle_backup_restore()
            return
        if self.path.partition("?")[0] == "/api/storage/orphans/clean":
            try:
                data = self.read_json()
                active_ids = {t.source_id for t in STORE.recover() if t.status in ACTIVE_IMPORT_STATUSES}
                result = clean_orphan_media(
                    STORE,
                    ROOT,
                    data.get("relPaths"),
                    active_import_source_ids=active_ids,
                )
                self.send_json(200, result)
            except PayloadTooLarge as exc:
                self.send_json(413, {"error": str(exc)})
            except (KeyError, TypeError, ValueError) as exc:
                self.send_json(400, {"error": str(exc)})
            except Exception as exc:
                self.send_json(500, {"error": str(exc)})
            return
        try:
            data = self.read_json()
            if self.path == "/api/media":
                raw = data["data"]
                if not isinstance(raw, str) or not raw.strip():
                    raise ValueError("上传数据不能为空")
                header, encoded = raw.split(",", 1) if raw.startswith("data:") else ("", raw)
                content_type = (
                    str(data.get("contentType") or header[5:].split(";", 1)[0] or "application/octet-stream")
                    .split(";", 1)[0]
                    .strip()
                    .lower()
                )
                ext = ".txt" if content_type == "text/plain" else MIME_TO_EXT.get(content_type)
                if not ext:
                    if content_type in ("application/octet-stream", "binary/octet-stream"):
                        ext = ".bin"
                    else:
                        return self.send_json(415, {"error": f"不支持的媒体类型：{content_type}"})
                binary = base64.b64decode(encoded)
                checksum = hashlib.sha256(binary).hexdigest()
                media_id = f"media-{checksum[:20]}"
                relative = f"_media/{media_id}{ext}"
                target = ROOT / "_media" / f"{media_id}{ext}"
                target.parent.mkdir(parents=True, exist_ok=True)
                from .file_commit import file_commit
                with tempfile.TemporaryDirectory() as tmp:
                    staged = Path(tmp) / "media"
                    if staged.write_bytes(binary) != len(binary):
                        raise IOError("媒体写入不完整")
                    with file_commit(STORE, ROOT, [(staged, relative)]):
                        STORE.save_media({"id": media_id, "filename": data.get("filename", media_id + ext), "content_type": content_type, "local_path": relative, "size": len(binary), "checksum": checksum, "created_at": utc_now()})
                _mark_backup_dirty("media_upload")
                self.send_json(201, {"id": media_id, "url": f"/content/_media/{media_id}{ext}", "contentType": content_type})
                return
            if self.path == "/api/notes":
                note = data["note"]
                with IMPORTS.lock:
                    CHAPTERS.require_visible(note["source_id"],note["page_id"])
                    saved = STORE.save_note(note)
                _mark_backup_dirty("note_create")
                self.send_json(201, saved)
                return
            self.send_json(404, {"error": "Not found"})
        except (ChapterConflict, NoteConflict) as exc:
            self.send_json(409, {"error":str(exc)})
        except (KeyError, TypeError, ValueError, base64.binascii.Error) as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            self.send_json(500, {"error": str(exc)})

    def _handle_backup_restore(self) -> None:
        active_tasks = [t for t in STORE.recover() if t.status in ACTIVE_IMPORT_STATUSES]
        if active_tasks:
            self.send_json(409, {"error": "当前有正在进行的导入任务，请等待完成或取消后再恢复备份"})
            return
        content_type = (self.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        is_zip = content_type in ("application/zip", "application/x-zip-compressed", "application/octet-stream")
        try:
            if is_zip:
                max_bytes = get_max_backup_bytes()
                try:
                    length = int(self.headers.get("content-length", "0") or 0)
                except (TypeError, ValueError) as exc:
                    raise ValueError("无效的 Content-Length") from exc
                if length <= 0:
                    raise ValueError("上传的备份文件不能为空")
                if length > max_bytes:
                    raise PayloadTooLarge(f"备份文件超过 {max_bytes // (1024 * 1024)}MB 上限")
                fd, tmp_name = tempfile.mkstemp(prefix="ll-restore-upload-", suffix=".zip")
                os.close(fd)
                tmp_path = Path(tmp_name)
                try:
                    remaining = length
                    with tmp_path.open("wb") as out:
                        while remaining > 0:
                            chunk = self.rfile.read(min(256 * 1024, remaining))
                            if not chunk:
                                break
                            out.write(chunk)
                            remaining -= len(chunk)
                    if remaining > 0:
                        raise ValueError("备份上传中断，文件不完整")
                    result = restore_backup_zip(STORE, ROOT, tmp_path)
                finally:
                    tmp_path.unlink(missing_ok=True)
            else:
                data = self.read_json()
                counts = restore_backup_json(STORE, data)
                result = {"restored": counts}

            invalidate_source_frameworks_cache()
            active_search = STORE.search_index if getattr(STORE, "search_index", None) is not None else (SEARCH if SEARCH.store is STORE else None)
            if active_search is not None:
                active_search.rebuild_all()
            _mark_backup_dirty("backup_restore")
            self.send_json(200, result)
        except (PayloadTooLarge, ConvertPayloadTooLarge) as exc:
            self.send_json(413, {"error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            self.send_json(500, {"error": str(exc)})

    def serve_preview(self, source_id: str, query: str) -> None:
        event = _PreviewCancellation(self.connection)
        try:
            with IMPORTS.preview(source_id, event):
                raw = STORE.get_source(source_id)
                if not raw or STORE.is_archived(source_id):
                    raise LookupError("资料源不存在")
                source = SourceConfig.from_dict(raw)
                if not source.homepage:
                    raise ValueError("该资料源未配置在线地址")
                target = (dict(parse_qsl(query)).get("url") or source.homepage).strip()
                response = 200, live_preview(source, target, DATA, event)
        except ImportConflict as exc:
            response = 409, {"error": str(exc)}
        except LookupError as exc:
            response = 404, {"error": str(exc)}
        except (ValueError, TypeError) as exc:
            response = 400, {"error": str(exc)}
        except Exception as exc:
            response = 502, {"error": f"在线预览失败，{exc}"}
        try:
            self.send_json(*response)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The reader navigated away before the preview completed.

    def handle_dictionary(self, method: str) -> bool:
        path_only, _, query = self.path.partition("?")
        if not path_only.startswith("/api/dictionary/"):
            return False
        if method != "GET":
            self.send_json(405, {"error": "Method Not Allowed"})
            return True
        params = dict(parse_qsl(query))
        if path_only == "/api/dictionary/status":
            self.send_json(200, DICTIONARY.status())
            return True
        if path_only == "/api/dictionary/lookup":
            q = params.get("q") or params.get("word") or ""
            try:
                result = DICTIONARY.lookup(q)
                self.send_json(200, result)
            except ValueError as exc:
                self.send_json(400, {"error": str(exc)})
            return True
        if path_only == "/api/dictionary/audio":
            word = params.get("word") or params.get("q") or ""
            accent = params.get("accent") or "us"
            audio = DICTIONARY.get_audio(word, accent)
            if audio is None:
                self.send_json(404, {"error": "audio unavailable", "fallback": "speechSynthesis"})
                return True
            data, content_type, cached = audio
            self.send_response(200)
            self.send_header("content-type", content_type)
            self.send_header("cache-control", "public, max-age=86400")
            self.send_header("x-audio-cache", "hit" if cached else "miss")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return True
        return False

    def handle_search(self, method: str) -> bool:
        path_only, _, query = self.path.partition("?")
        if path_only not in ("/api/search", "/api/search/status"):
            return False
        if method != "GET":
            self.send_json(405, {"error": "Method Not Allowed"})
            return True
        active_search = STORE.search_index if getattr(STORE, "search_index", None) is not None else (
            SEARCH if SEARCH.store is STORE else SearchIndex(STORE, CHAPTERS, ROOT)
        )
        if path_only == "/api/search/status":
            self.send_json(200, active_search.status())
            return True
        params = dict(parse_qsl(query))
        q = params.get("q") or ""
        types_raw = params.get("types") or None
        source_id = params.get("sourceId") or params.get("source_id") or None
        group_id = params.get("groupId") or params.get("group_id") or None
        cloze_raw = (params.get("clozeOnly") or params.get("cloze_only") or "").strip().lower()
        cloze_only = cloze_raw in ("1", "true", "yes")
        tag = params.get("tag") or None
        color = params.get("color") or None
        limit_raw = params.get("limit")
        try:
            limit = int(limit_raw) if limit_raw not in (None, "") else 30
            result = active_search.search(
                q,
                types=types_raw,
                source_id=source_id,
                group_id=group_id,
                cloze_only=cloze_only,
                tag=tag,
                color=color,
                limit=limit,
            )
            self.send_json(200, result)
        except ValueError as exc:
            self.send_json(400, {"error": str(exc)})
        return True

    def _send_empty(self, status: int, extra_headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def serve_content(self, path_only: str, *, head_only: bool = False) -> bool:
        if not path_only.startswith("/content/"):
            return False
        raw_rel = unquote(path_only[len("/content/"):])
        if not raw_rel or "\x00" in raw_rel or "\\" in raw_rel:
            if head_only:
                self._send_empty(404)
            else:
                self.send_json(404, {"error": "Not found"})
            return True
        rel_parts = [part for part in raw_rel.split("/") if part]
        if (
            not rel_parts
            or any(part in {".", ".."} for part in rel_parts)
            or (len(rel_parts) >= 2 and rel_parts[1].lower() in {"source", "versions"})
        ):
            if head_only:
                self._send_empty(404)
            else:
                self.send_json(404, {"error": "Not found"})
            return True
        root_resolved = ROOT.resolve()
        try:
            target = (root_resolved / Path(*rel_parts)).resolve()
        except OSError:
            if head_only:
                self._send_empty(404)
            else:
                self.send_json(404, {"error": "Not found"})
            return True
        if not target.is_relative_to(root_resolved) or not target.is_file():
            if head_only:
                self._send_empty(404)
            else:
                self.send_json(404, {"error": "Not found"})
            return True
        resolved_rel_parts = target.relative_to(root_resolved).parts
        if len(resolved_rel_parts) >= 2 and resolved_rel_parts[1].lower() in {"source", "versions"}:
            if head_only:
                self._send_empty(404)
            else:
                self.send_json(404, {"error": "Not found"})
            return True

        try:
            file_size = target.stat().st_size
        except OSError:
            if head_only:
                self._send_empty(404)
            else:
                self.send_json(404, {"error": "Not found"})
            return True

        content_type = _guess_content_type(target)
        is_active_doc = _is_active_content_doc(target, content_type)
        range_header = self.headers.get("Range")
        try:
            byte_range = _parse_byte_range(range_header, file_size)
        except ValueError:
            self._send_empty(416, {
                "Content-Range": f"bytes */{file_size}",
                "Accept-Ranges": "bytes",
            })
            return True

        if byte_range is not None:
            start, end = byte_range
            length = end - start + 1
            self.send_response(206)
            self.send_header("Content-Type", content_type)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            if is_active_doc:
                self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
            self.end_headers()
            if head_only:
                return True
            remaining = length
            try:
                with target.open("rb") as fh:
                    fh.seek(start)
                    while remaining > 0:
                        chunk = fh.read(min(64 * 1024, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            return True

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(file_size))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        if is_active_doc:
            self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.end_headers()
        if head_only:
            return True
        try:
            with target.open("rb") as fh:
                for chunk in iter(lambda: fh.read(64 * 1024), b""):
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        return True

    def do_HEAD(self) -> None:
        METRICS["requests"] += 1
        path_only, _, _query = self.path.partition("?")
        if self.serve_content(path_only, head_only=True):
            return
        self._send_empty(404)

    def serve_original_html(self, path_only: str) -> bool:
        """Serve read-only original HTML inside a strict offline-sandbox CSP."""
        if not path_only.startswith("/api/library/") or not path_only.endswith("/original-html"):
            return False
        raw_parts = [p for p in path_only.strip("/").split("/") if p]
        if len(raw_parts) != 6 or raw_parts[:2] != ["api", "library"] or raw_parts[3] != "chapters" or raw_parts[5] != "original-html":
            return False
        # Reject raw traversal segments before and after percent-decoding.
        for seg in (raw_parts[2], raw_parts[4]):
            decoded = unquote(seg)
            if not decoded or "/" in decoded or "\\" in decoded or ".." in decoded or "\x00" in decoded:
                self.send_json(400, {"error": "非法的资料源或章节路径"})
                return True
        source_id = unquote(raw_parts[2])
        page_id = unquote(raw_parts[4])
        try:
            body = CHAPTERS.read_original_html(source_id, page_id)
        except ValueError as exc:
            self.send_json(400, {"error": str(exc)})
            return True
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
            return True
        except OSError:
            self.send_json(404, {"error": "原版 HTML 文件不可读取"})
            return True

        frame_ancestors = (
            "'self' tauri: http://tauri.localhost https://tauri.localhost http://localhost:5178 http://127.0.0.1:5178"
            if (os.environ.get("LEARNING_INTERNAL_TOKEN") or "").strip()
            else "'self'"
        )
        csp = (
            "default-src 'none'; "
            "style-src 'unsafe-inline' 'self' data:; "
            "img-src 'self' data: blob:; "
            "font-src 'self' data:; "
            "media-src 'self' data: blob:; "
            "script-src 'unsafe-inline'; "
            "connect-src 'none'; "
            "form-action 'none'; "
            "base-uri 'none'; "
            "object-src 'none'; "
            f"frame-ancestors {frame_ancestors}"
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Security-Policy", csp)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        return True

    def do_GET(self) -> None:
        METRICS["requests"] += 1
        path_only, _, query = self.path.partition("?")
        if self._check_desktop_guard("GET"):
            return
        if self.handle_system("GET"):
            return
        clean_path = path_only.rstrip("/")
        if clean_path.startswith("/api/chapter-order/") and clean_path.count("/") == 3:
            return self.chapter_order(unquote(clean_path.split("/", 3)[3]), False)
        if self.serve_content(path_only, head_only=False):
            return
        if self.serve_original_html(path_only):
            return
        if self.handle_mcp_endpoint("GET"):
            return
        if self.handle_mcp_admin("GET"):
            return
        if self.handle_search("GET"):
            return
        if self.handle_review("GET"):
            return
        if self.handle_dictionary("GET"):
            return
        if self.handle_import("GET"):
            return
        if self.handle_convert("GET"):
            return
        if self.handle_storage("GET"):
            return
        if self.handle_auto_backup("GET"):
            return
        if self.handle_lan_transfer("GET"):
            return
        if path_only.startswith("/api/sources/") and path_only.endswith("/live-preview"):
            parts = [unquote(p) for p in path_only.strip("/").split("/")]
            if len(parts) == 4 and parts[0] == "api" and parts[1] == "sources" and parts[3] == "live-preview":
                return self.serve_preview(parts[2], query)
        if path_only.startswith("/api/sources/") and path_only.endswith("/notes"):
            parts = [unquote(p) for p in path_only.strip("/").split("/")]
            if len(parts) == 4 and parts[:2] == ["api", "sources"] and parts[3] == "notes":
                source_id = parts[2]
                if not STORE.get_source(source_id) or STORE.is_archived(source_id):
                    return self.send_json(404, {"error": "资料源不存在或已移入回收站"})
                params = dict(parse_qsl(query))
                try:
                    return self.send_json(
                        200,
                        STORE.list_source_notes(
                            source_id,
                            color=params.get("color") or None,
                            tag=params.get("tag") or None,
                            query=params.get("q") or None,
                        ),
                    )
                except ValueError as exc:
                    return self.send_json(400, {"error": str(exc)})
        if path_only.startswith("/api/sources/") and path_only.endswith("/states"):
            parts = [unquote(p) for p in path_only.strip("/").split("/")]
            if len(parts) == 4 and parts[:2] == ["api", "sources"] and parts[3] == "states":
                source_id = parts[2]
                if not STORE.get_source(source_id) or STORE.is_archived(source_id):
                    return self.send_json(404, {"error": "资料源不存在或已移入回收站"})
                return self.send_json(200, CHAPTERS.list_reading_states(source_id))
        if path_only.startswith("/api/sources/") and path_only.endswith("/frameworks"):
            parts = [unquote(p) for p in path_only.strip("/").split("/")]
            if len(parts) == 4 and parts[:2] == ["api", "sources"] and parts[3] == "frameworks":
                try:
                    return self.send_json(200, {"frameworks": source_frameworks(STORE, CHAPTERS, parts[2])})
                except KeyError as exc:
                    return self.send_json(404, {"error": str(exc.args[0] if exc.args else exc)})

        if path_only.startswith("/api/sources/") and path_only.endswith("/export"):
            parts = [unquote(p) for p in path_only.strip("/").split("/")]
            params = dict(parse_qsl(query))
            fmt = (params.get("format") or "zip").lower()
            save_to_default = (params.get("saveTo") or "").strip().lower() == "default"
            try:
                if len(parts) == 4 and parts[0] == "api" and parts[1] == "sources" and parts[3] == "export":
                    source_id = parts[2]
                    if fmt == "md":
                        filename, md_text = export_source_markdown(STORE, CHAPTERS, source_id, params.get("framework"), params.get("variant"))
                        md_bytes = md_text.encode("utf-8")
                        if save_to_default:
                            return self.send_json(200, save_to_default_export_dir(STORE, filename, data=md_bytes))
                        return self.send_attachment(filename, "text/markdown; charset=utf-8", md_bytes)
                    filename, zip_bytes = export_source_zip(STORE, CHAPTERS, source_id)
                    if save_to_default:
                        return self.send_json(200, save_to_default_export_dir(STORE, filename, data=zip_bytes))
                    return self.send_attachment(filename, "application/zip", zip_bytes)
                if len(parts) == 6 and parts[0] == "api" and parts[1] == "sources" and parts[3] == "chapters" and parts[5] == "export":
                    source_id, page_id = parts[2], parts[4]
                    filename, md_text = export_chapter_markdown(STORE, CHAPTERS, source_id, page_id, params.get("framework"), params.get("variant"))
                    md_bytes = md_text.encode("utf-8")
                    if save_to_default:
                        return self.send_json(200, save_to_default_export_dir(STORE, filename, data=md_bytes))
                    return self.send_attachment(filename, "text/markdown; charset=utf-8", md_bytes)
            except KeyError as exc:
                return self.send_json(404, {"error": str(exc.args[0] if exc.args else exc)})
            except FrameworkSelectionRequired as exc:
                return self.send_json(409, {"error": str(exc), "frameworks": exc.frameworks})
            except ValueError as exc:
                return self.send_json(400 if save_to_default else 422, {"error": str(exc)})
            except Exception as exc:
                return self.send_json(500, {"error": f"导出失败：{exc}"})
        if manage(self, "GET", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER):
            return
        if path_only == "/api/media/tools-status":
            from .browser_session import BrowserSession
            from .media_inspect import get_yt_dlp_status
            from .runtime_tools import runtime_tools_summary
            from .video_import import has_ffmpeg
            rt = runtime_tools_summary()
            self.send_json(200, {
                "ytDlp": get_yt_dlp_status(),
                "ffmpeg": {"available": has_ffmpeg(), "path": rt["ffmpeg"]["path"]},
                "pandoc": rt["pandoc"],
                "browser": BrowserSession.browser_status(),
                "runtimeDir": rt["runtimeDir"],
            })
            return
        if path_only == "/api/metrics":
            from .media_inspect import get_yt_dlp_status
            from .video_import import has_ffmpeg
            IMPORTS.prune_expired()
            payload = {
                **METRICS,
                **STORE.content_counts(),
                "workers": IMPORT_WORKERS,
                **IMPORTS.metrics(),
                "retentionDays": get_history_retention_days(),
                "mediaTools": {
                    "ytDlp": get_yt_dlp_status(),
                    "ffmpeg": {"available": has_ffmpeg()},
                },
            }
            self.send_json(200, payload)
            return
        if self.path.startswith("/api/diagnostics"):
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            params = dict(parse_qsl(query))
            self.send_json(200, STORE.list_diagnostics(params.get("taskId")))
            return
        if path_only.startswith("/api/pages/") and path_only.endswith("/versions"):
            parts = [unquote(p) for p in path_only.strip("/").split("/")]
            if len(parts) == 5 and parts[:2] == ["api", "pages"] and parts[4] == "versions":
                source_id, page_id = parts[2], parts[3]
                self.send_json(200, STORE.list_versions(source_id, page_id))
                return
        if path_only == "/api/sources":
            def has_local_copy(source_id: str) -> bool:
                if (CHAPTERS.root / source_id / "manifest.json").is_file():
                    return True
                return source_id == "d2l-zh" and (CHAPTERS.root / "d2l" / "manifest.json").is_file()
            self.send_json(200, [{**s, "imported": has_local_copy(s["id"])} for s in STORE.list_sources()])
            return
        if path_only == "/api/backup":
            params = dict(parse_qsl(query))
            fmt = (params.get("format") or "json").strip().lower()
            save_to_default = (params.get("saveTo") or "").strip().lower() == "default"
            if fmt == "zip":
                tmp_path: Path | None = None
                try:
                    tmp_path, filename, _meta = create_backup_zip(STORE, ROOT)
                    if save_to_default:
                        saved = save_to_default_export_dir(STORE, filename, src_path=tmp_path)
                        self.send_json(200, saved)
                    else:
                        self.send_file(tmp_path, "application/zip", filename)
                except ValueError as exc:
                    self.send_json(400, {"error": str(exc)})
                except Exception as exc:
                    self.send_json(500, {"error": f"打包完整备份失败：{exc}"})
                finally:
                    if tmp_path is not None:
                        tmp_path.unlink(missing_ok=True)
                return
            payload = build_backup_payload(STORE)
            if save_to_default:
                try:
                    date_tag = time.strftime("%Y-%m-%d")
                    json_bytes = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
                    saved = save_to_default_export_dir(
                        STORE,
                        f"learning-library-backup-{date_tag}.json",
                        data=json_bytes,
                    )
                    self.send_json(200, saved)
                except ValueError as exc:
                    self.send_json(400, {"error": str(exc)})
                except Exception as exc:
                    self.send_json(500, {"error": f"保存备份失败：{exc}"})
                return
            self.send_json(200, payload)
            return
        if path_only == "/api/storage/orphans":
            active_ids = {t.source_id for t in STORE.recover() if t.status in ACTIVE_IMPORT_STATUSES}
            self.send_json(200, scan_orphan_media(STORE, ROOT, active_import_source_ids=active_ids))
            return
        if self.path.startswith("/api/notes"):
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            params = dict(parse_qsl(query))
            source_id, page_id = params.get("sourceId"), params.get("pageId")
            if source_id and page_id:
                self.send_json(200, STORE.list_notes(source_id, page_id))
                return
            if source_id:
                self.send_json(200, STORE.list_source_notes(source_id))
                return
        self.send_json(404, {"error": "Not found"})

    def do_DELETE(self) -> None:
        if self._check_desktop_guard("DELETE"):
            return
        if self.handle_chapter_subtitles("DELETE"):
            return
        if self.handle_review("DELETE"):
            return
        if self.handle_import("DELETE"):
            return
        if self.handle_convert("DELETE"):
            return
        if manage(self, "DELETE", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER, on_mutation=_mark_backup_dirty):
            return
        if self.path == "/api/diagnostics" or self.path.startswith("/api/diagnostics?"):
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            params = dict(parse_qsl(query))
            cleared = STORE.clear_diagnostics(params.get("taskId"))
            self.send_json(200, {"cleared": cleared})
            return
        if self.path.startswith("/api/notes/"):
            STORE.delete_note(unquote(self.path.removeprefix("/api/notes/")))
            _mark_backup_dirty("note_delete")
            self.send_json(204, {})
            return
        self.send_json(404, {"error": "Not found"})

    def chapter_order(self, source_id: str, write: bool) -> None:
        if not STORE.get_source(source_id) or STORE.is_archived(source_id):
            return self.send_json(404, {"error": "资料源不存在或已移入回收站"})
        if write:
            try:
                descending = self.read_json().get("descending")
                if not isinstance(descending, bool):
                    raise ValueError()
            except (ValueError, AttributeError):
                return self.send_json(400, {"error": "无效的章节顺序"})
            with STORE.lock, STORE.db() as conn:
                conn.execute("INSERT OR REPLACE INTO chapter_orders VALUES (?,?)", (source_id, descending))
            _mark_backup_dirty("chapter_order_update")
        else:
            with STORE.db() as conn:
                row = conn.execute("SELECT descending FROM chapter_orders WHERE source_id=?", (source_id,)).fetchone()
                descending = bool(row and row[0])
        return self.send_json(200, {"descending": descending})

    def do_PUT(self) -> None:
        if self._check_desktop_guard("PUT"):
            return
        clean_path = self.path.partition("?")[0].rstrip("/")
        if clean_path.startswith("/api/chapter-order/") and clean_path.count("/") == 3:
            return self.chapter_order(unquote(clean_path.split("/", 3)[3]), True)
        if self.handle_mcp_admin("PUT"):
            return
        if self.handle_storage("PUT"):
            return
        if self.handle_auto_backup("PUT"):
            return
        if self.handle_review("PUT"):
            return
        if self.handle_import("PUT"):
            return
        if manage(self, "PUT", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER, on_mutation=_mark_backup_dirty):
            return
        if self.path.startswith("/api/notes/"):
            note_id = unquote(self.path.removeprefix("/api/notes/").partition("?")[0])
            try:
                data = self.read_json()
                changes = data["note"] if isinstance(data.get("note"), dict) else data
                existing = STORE.get_note(note_id)
                if not existing:
                    return self.send_json(404, {"error": "标注不存在"})
                with IMPORTS.lock:
                    CHAPTERS.require_visible(existing["source_id"], existing["page_id"])
                    saved = STORE.update_note(note_id, changes)
                _mark_backup_dirty("note_update")
                return self.send_json(200, saved)
            except (ChapterConflict, NoteConflict) as exc:
                return self.send_json(409, {"error": str(exc)})
            except LookupError as exc:
                return self.send_json(404, {"error": str(exc)})
            except (KeyError, TypeError, ValueError) as exc:
                return self.send_json(400, {"error": str(exc)})
        self.send_json(404, {"error": "Not found"})

    def log_message(self, *_args) -> None:
        return


if __name__ == "__main__":
    import atexit
    import signal
    import sys
    import threading
    from .browser_session import BrowserSession

    read_only_mode = (os.environ.get("LEARNING_READ_ONLY") or "").strip().lower() in ("1", "true", "yes")
    if not read_only_mode:
        ensure_mcp_config(STORE)
        DATA_LOCK = DataDirLock(DATA)
        force_lock = (os.environ.get("LEARNING_FORCE_LOCK") or "").strip().lower() in ("1", "true", "yes")
        try:
            DATA_LOCK.acquire(force=force_lock)
            DATA_LOCK.start_heartbeat()
        except DataDirLockConflict as exc:
            conflict_payload = {
                **(exc.lock_info or {}),
                "lockPath": str(DATA_LOCK.lock_path),
                "dataDir": str(DATA),
                "message": str(exc),
            }
            print(f"LOCK_CONFLICT_JSON:{json.dumps(conflict_payload, ensure_ascii=False)}", file=sys.stderr, flush=True)
            print(f"ERROR: {exc}", file=sys.stderr, flush=True)
            sys.exit(2)
    else:
        DATA_LOCK = None

    listen_port = int(os.environ.get("LEARNING_PORT", "8787"))
    http = ThreadingHTTPServer(("127.0.0.1", listen_port), Handler)
    if not read_only_mode:
        IMPORTS.recover()
        TRASH_CLEANER.run_once(force=True)
        TRASH_CLEANER.start_background()
        IMPORTS.start_workers()
        SEARCH.ensure_ready_background()
        AUTO_BACKUP.start()

    _shutdown_once = threading.Event()

    def _graceful_shutdown(*_args) -> None:
        if _shutdown_once.is_set():
            return
        _shutdown_once.set()
        try:
            LAN_TRANSFER.disable()
        except Exception:
            pass
        try:
            IMPORTS.shutdown(timeout=8.0)
        finally:
            BrowserSession.close_all_active()
            try:
                MEDIA_MIRROR.stop(timeout=2.0)
            except Exception:
                pass
            try:
                AUTO_BACKUP.stop(timeout=2.0)
                AUTO_BACKUP.flush_if_dirty(reason="shutdown", timeout=4.0)
            except Exception:
                pass
            try:
                STORE.checkpoint("TRUNCATE")
            except Exception:
                pass
            if DATA_LOCK is not None:
                try:
                    DATA_LOCK.release()
                except Exception:
                    pass

    def _handle_signal(_signum, _frame) -> None:
        threading.Thread(target=http.shutdown, name="http-shutdown", daemon=True).start()

    atexit.register(_graceful_shutdown)
    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    ready_file = (os.environ.get("LEARNING_READY_FILE") or "").strip()
    if ready_file:
        try:
            Path(ready_file).write_text(
                json.dumps({"port": http.server_port, "pid": os.getpid(), "storageMode": LAYOUT.mode}),
                encoding="utf-8",
            )
        except OSError:
            pass

    print(f"Listening on http://127.0.0.1:{http.server_port}", flush=True)
    try:
        http.serve_forever()
    finally:
        http.server_close()
        _graceful_shutdown()
