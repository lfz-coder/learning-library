from __future__ import annotations

import base64
import hashlib
import json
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
    save_source_asset,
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
from .convert_jobs import ConvertJobError, ConvertJobService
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
from .search_index import SearchIndex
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

ROOT = Path(os.environ.get("LEARNING_CONTENT_DIR", Path(__file__).resolve().parents[1] / "public" / "content"))
DATA = Path(os.environ.get("LEARNING_DATA_DIR", Path(__file__).resolve().parent / "data"))
STORE = TaskStore(DATA / "tasks.sqlite")
CHAPTERS = Chapters(STORE, ROOT)
IMPORT_WORKERS = max(1, min(8, int(os.getenv("IMPORT_WORKERS", "2"))))
IMPORTS = ImportQueue(STORE, ROOT, workers=IMPORT_WORKERS, manual_login=True)
FILE_IMPORTS = FileImportService(STORE, ROOT, IMPORTS)
CONVERT_JOBS = ConvertJobService()
TRASH_CLEANER = TrashCleaner(STORE, CHAPTERS, IMPORTS)
DICTIONARY = DictionaryService(DATA)
REVIEW = ReviewService(STORE, CHAPTERS, DICTIONARY)
SEARCH = SearchIndex(STORE, CHAPTERS, ROOT)
STORE.search_index = SEARCH
METRICS = {"requests": 0}
# A 50 MB file is ~67 MB of base64, so the JSON envelope gets a little headroom.
MAX_JSON_BYTES = int(MAX_UPLOAD_BYTES * 4 / 3) + 1024 * 1024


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
                result = CONVERT_JOBS.get(job_id).get("result") or {}
                self.send_file(CONVERT_JOBS.path(job_id),
                               result.get("contentType") or "application/octet-stream",
                               result.get("filename") or "converted")
            elif method == "GET" and len(parts) == 3 and parts[:2] == ["api", "convert"]:
                self.send_json(200, CONVERT_JOBS.get(parts[2]))
            elif method == "POST" and parts == ["api", "convert", "file"]:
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
        except PayloadTooLarge as exc:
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
            elif method == "POST" and not parts:
                data = self.read_json()
                source = SourceConfig.from_dict(data["source"])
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
        except PayloadTooLarge as exc:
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
            self.send_json(201, result)
        except PayloadTooLarge as exc:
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
            self.send_json(201, result)
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
        except AssetUploadError as exc:
            self.send_json(exc.status, {"error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
        return True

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
                self.send_json(200, review.submit_review(item_type, item_id, rating))
                return True
            if path_only == "/api/review/reset" and method == "POST":
                data = self.read_json()
                item_type = data.get("itemType") or data.get("item_type") or ""
                item_id = data.get("itemId") or data.get("item_id") or ""
                self.send_json(200, review.reset_review(item_type, item_id))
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
                self.send_json(201 if res["created"] else 200, res)
                return True
            if path_only.startswith("/api/vocabulary/"):
                vocab_id = unquote(path_only.removeprefix("/api/vocabulary/")).strip()
                if not vocab_id or "/" in vocab_id:
                    return False
                if method == "PUT":
                    data = self.read_json()
                    self.send_json(200, review.update_vocabulary(vocab_id, data))
                    return True
                if method == "DELETE":
                    self.send_json(200, review.delete_vocabulary(vocab_id=vocab_id))
                    return True
            return False
        except LookupError as exc:
            self.send_json(404, {"error": str(exc)})
            return True
        except (KeyError, TypeError, ValueError) as exc:
            self.send_json(400, {"error": str(exc)})
            return True

    def do_POST(self) -> None:
        if self.handle_mcp_endpoint("POST"):
            return
        if self.handle_mcp_admin("POST"):
            return
        if self.handle_review("POST"):
            return
        if self.handle_import("POST"):
            return
        if self.handle_convert("POST"):
            return
        if self.handle_chapter_import("POST"):
            return
        if self.handle_asset_upload("POST"):
            return
        if manage(self, "POST", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER):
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
                ext = MIME_TO_EXT.get(content_type)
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
                if not target.exists():
                    target.write_bytes(binary)
                STORE.save_media({"id": media_id, "filename": data.get("filename", media_id + ext), "content_type": content_type, "local_path": relative, "size": len(binary), "checksum": checksum, "created_at": utc_now()})
                self.send_json(201, {"id": media_id, "url": f"/content/_media/{media_id}{ext}", "contentType": content_type})
                return
            if self.path == "/api/notes":
                note = data["note"]
                with IMPORTS.lock:
                    CHAPTERS.require_visible(note["source_id"],note["page_id"])
                    saved = STORE.save_note(note)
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
            self.send_json(200, result)
        except PayloadTooLarge as exc:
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

    def do_GET(self) -> None:
        METRICS["requests"] += 1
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
        path_only, _, query = self.path.partition("?")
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
            try:
                if len(parts) == 4 and parts[0] == "api" and parts[1] == "sources" and parts[3] == "export":
                    source_id = parts[2]
                    if fmt == "md":
                        filename, md_text = export_source_markdown(STORE, CHAPTERS, source_id, params.get("framework"), params.get("variant"))
                        return self.send_attachment(filename, "text/markdown; charset=utf-8", md_text.encode("utf-8"))
                    filename, zip_bytes = export_source_zip(STORE, CHAPTERS, source_id)
                    return self.send_attachment(filename, "application/zip", zip_bytes)
                if len(parts) == 6 and parts[0] == "api" and parts[1] == "sources" and parts[3] == "chapters" and parts[5] == "export":
                    source_id, page_id = parts[2], parts[4]
                    filename, md_text = export_chapter_markdown(STORE, CHAPTERS, source_id, page_id, params.get("framework"), params.get("variant"))
                    return self.send_attachment(filename, "text/markdown; charset=utf-8", md_text.encode("utf-8"))
            except KeyError as exc:
                return self.send_json(404, {"error": str(exc.args[0] if exc.args else exc)})
            except FrameworkSelectionRequired as exc:
                return self.send_json(409, {"error": str(exc), "frameworks": exc.frameworks})
            except ValueError as exc:
                return self.send_json(422, {"error": str(exc)})
            except Exception as exc:
                return self.send_json(500, {"error": f"导出失败：{exc}"})
        if manage(self, "GET", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER):
            return
        if self.path == "/api/metrics":
            IMPORTS.prune_expired()
            payload = {
                **METRICS,
                **STORE.content_counts(),
                "workers": IMPORT_WORKERS,
                **IMPORTS.metrics(),
                "retentionDays": get_history_retention_days(),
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
        if self.path == "/api/sources":
            def has_local_copy(source_id: str) -> bool:
                if (CHAPTERS.root / source_id / "manifest.json").is_file():
                    return True
                return source_id == "d2l-zh" and (CHAPTERS.root / "d2l" / "manifest.json").is_file()
            self.send_json(200, [{**s, "imported": has_local_copy(s["id"])} for s in STORE.list_sources()])
            return
        if path_only == "/api/backup":
            params = dict(parse_qsl(query))
            fmt = (params.get("format") or "json").strip().lower()
            if fmt == "zip":
                tmp_path: Path | None = None
                try:
                    tmp_path, filename, _meta = create_backup_zip(STORE, ROOT)
                    self.send_file(tmp_path, "application/zip", filename)
                except Exception as exc:
                    self.send_json(500, {"error": f"打包完整备份失败：{exc}"})
                finally:
                    if tmp_path is not None:
                        tmp_path.unlink(missing_ok=True)
                return
            self.send_json(200, build_backup_payload(STORE))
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
        if self.handle_review("DELETE"):
            return
        if self.handle_import("DELETE"):
            return
        if self.handle_convert("DELETE"):
            return
        if manage(self, "DELETE", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER):
            return
        if self.path == "/api/diagnostics" or self.path.startswith("/api/diagnostics?"):
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            params = dict(parse_qsl(query))
            cleared = STORE.clear_diagnostics(params.get("taskId"))
            self.send_json(200, {"cleared": cleared})
            return
        if self.path.startswith("/api/notes/"):
            STORE.delete_note(unquote(self.path.removeprefix("/api/notes/")))
            self.send_json(204, {})
            return
        self.send_json(404, {"error": "Not found"})

    def do_PUT(self) -> None:
        if self.handle_mcp_admin("PUT"):
            return
        if self.handle_review("PUT"):
            return
        if self.handle_import("PUT"):
            return
        if manage(self, "PUT", STORE, CHAPTERS, IMPORTS, TRASH_CLEANER):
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
    ensure_mcp_config(STORE)
    http = ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("LEARNING_PORT", "8787"))), Handler)
    IMPORTS.recover()
    TRASH_CLEANER.run_once(force=True)
    TRASH_CLEANER.start_background()
    IMPORTS.start_workers()
    SEARCH.ensure_ready_background()
    print(f"Listening on http://127.0.0.1:{http.server_port}", flush=True)
    http.serve_forever()
