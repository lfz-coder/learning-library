"""On-demand LAN secure transfer server for desktop <-> Android sync.

Security & lifecycle invariants:
- OFF by default; must be explicitly enabled by a local (127.0.0.1 / ::1) request.
- Enabling spins up a dedicated lightweight HTTP server on 0.0.0.0:<port> (never
  changing the main 8787 server's 127.0.0.1 bind) and generates a cryptographically
  random 6-digit pairing code with automatic expiration.
- Every LAN endpoint (except CORS preflight OPTIONS) requires X-Pair-Code matching
  the active code via constant-time comparison.
- Disabling immediately invalidates the code and shuts down the LAN socket.
- Uploaded ZIPs are streamed to a temporary file, strictly validated against Zip Slip,
  imported as a new non-colliding source on desktop, and the temp file is always deleted.
"""
from __future__ import annotations

import hashlib
import html as html_lib
import json
import mimetypes
import os
import posixpath
import re
import secrets
import shutil
import socket
import stat as stat_mod
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qsl, quote, unquote

from .auto_backup import build_hot_snapshot_temp_zip
from .backup import _select_source_folders
from .chapters import Chapters
from .exporter import build_single_source_meta, export_source_zip_to_path
from .file_import import markdown_wrapper
from .models import UPLOAD_SOURCE_ORIGIN, SourceConfig, normalize_imported_kind
from .snapshot_files import identifier, publish
from .task_store import TaskStore
from .trash import validate_safe_id

DEFAULT_LAN_PORT = 8788
DEFAULT_TTL_SECONDS = 30 * 60  # 30 minutes
MAX_TTL_SECONDS = 4 * 60 * 60  # 4 hours
MIN_TTL_SECONDS = 60
MAX_ZIP_UPLOAD_BYTES = 512 * 1024 * 1024  # 512 MB
MAX_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GB
MAX_ZIP_ENTRIES = 5000
STREAM_CHUNK_BYTES = 64 * 1024
MEDIA_STREAM_CHUNK_BYTES = 256 * 1024

_EXCLUDED_MEDIA_FILENAMES_LOWER = frozenset({".ds_store", "thumbs.db", ".mirror-index.json"})
_EXCLUDED_MEDIA_SUFFIXES = (".tmp", ".part")
_ALLOWED_SOURCE_HTML_EXTS = frozenset({".html", ".htm"})
_DEFAULT_MEDIA_MANIFEST_LIMIT = 2000
_MAX_MEDIA_MANIFEST_LIMIT = 10000
_MEDIA_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
    ".srt": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".svg": "image/svg+xml",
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


def _guess_media_content_type(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in _MEDIA_MIME_TYPES:
        return _MEDIA_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


def _parse_byte_range(range_header: str | None, file_size: int) -> tuple[int, int] | None:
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
    # Validate syntax strictly with ASCII digits BEFORE checking file_size <= 0
    if not start_str:
        if not end_str or not (end_str.isascii() and end_str.isdigit()):
            return None
        suffix = int(end_str)
        if file_size <= 0 or suffix <= 0:
            raise ValueError("unsatisfiable suffix range")
        start = max(0, file_size - suffix)
        return start, file_size - 1
    if not (start_str.isascii() and start_str.isdigit()):
        return None
    if end_str and not (end_str.isascii() and end_str.isdigit()):
        return None
    start = int(start_str)
    if file_size <= 0 or start >= file_size:
        raise ValueError("range start beyond end of file")
    if not end_str:
        end = file_size - 1
    else:
        end = int(end_str)
        if end < start:
            raise ValueError("range end before start")
        end = min(end, file_size - 1)
    return start, end


def _is_excluded_media_name(name: str) -> bool:
    if not name:
        return True
    lower = name.lower()
    if lower in _EXCLUDED_MEDIA_FILENAMES_LOWER:
        return True
    return lower.endswith(_EXCLUDED_MEDIA_SUFFIXES) or lower.startswith(".koma-mirror-")


def _is_private_lan_ip(ip: str) -> bool:
    if not ip or ip.startswith("127.") or ip.startswith("169.254.") or ip == "0.0.0.0":
        return False
    if ip.startswith("192.168.") or ip.startswith("10."):
        return True
    if ip.startswith("172."):
        parts = ip.split(".")
        if len(parts) == 4 and parts[1].isdigit():
            return 16 <= int(parts[1]) <= 31
    return False


def detect_lan_ipv4_addresses() -> list[str]:
    """Return local LAN IPv4 addresses sorted with private RFC1918 addresses first."""
    candidates: list[str] = []

    def add(ip: str) -> None:
        ip = (ip or "").strip()
        if not ip or ip.startswith("127.") or ip.startswith("169.254.") or ip == "0.0.0.0":
            return
        if ip not in candidates:
            candidates.append(ip)

    # Primary trick: UDP connect to a public IP (no packets sent) discovers the default-route LAN IP.
    for probe in ("8.8.8.8", "1.1.1.1", "192.168.1.1"):
        sock = None
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(0.2)
            sock.connect((probe, 80))
            add(sock.getsockname()[0])
            break
        except OSError:
            pass
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    # Secondary: hostname resolution
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add(info[4][0])
    except OSError:
        pass

    candidates.sort(key=lambda ip: (0 if _is_private_lan_ip(ip) else 1, ip))
    return candidates


def _estimate_dir_bytes(path: Path, max_files: int = 2000) -> int:
    if not path.is_dir():
        return 0
    total = 0
    seen = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            seen += 1
            if seen > max_files:
                return total
            try:
                total += (Path(root) / name).stat().st_size
            except OSError:
                pass
    return total


def _sanitize_zip_entry(raw_name: str) -> str | None:
    cleaned = raw_name.replace("\\", "/").strip()
    if not cleaned or cleaned.endswith("/"):
        return None
    if cleaned.startswith("/") or re.match(r"^[A-Za-z]:", cleaned):
        raise ValueError(f"检测到非法绝对路径条目: {raw_name}")
    parts = [p for p in cleaned.split("/") if p]
    if not parts or any(p in ("..", ".") for p in parts):
        raise ValueError(f"检测到 Zip Slip 越界路径条目: {raw_name}")
    return "/".join(parts)


def _is_symlink_info(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0o170000
    return mode == 0o120000


def _slugify(text: str, fallback: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")[:36]
    return cleaned or fallback


def _parse_frontmatter(md_text: str) -> tuple[dict[str, str], str]:
    normalized = md_text.replace("\r\n", "\n").replace("\r", "\n")
    if not normalized.startswith("---\n"):
        return {}, normalized
    end_idx = normalized.find("\n---\n", 4)
    if end_idx < 0:
        return {}, normalized
    header = normalized[4:end_idx]
    meta: dict[str, str] = {}
    for line in header.split("\n"):
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        key = k.strip()
        val = v.strip()
        if val.startswith('"') and val.endswith('"') and len(val) >= 2:
            val = re.sub(r'\\(["\\])', r"\1", val[1:-1])
        elif val.startswith("'") and val.endswith("'") and len(val) >= 2:
            val = val[1:-1]
        if key:
            meta[key] = val
    return meta, normalized[end_idx + 5:].lstrip("\n")


def _parse_readme_toc(readme_md: str) -> tuple[str, str, list[tuple[str, str, int]]]:
    lines = readme_md.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    title = ""
    desc_lines: list[str] = []
    toc: list[tuple[str, str, int]] = []
    in_toc = False
    past_title = False
    for line in lines:
        trimmed = line.strip()
        if not title and re.match(r"^#\s+", trimmed):
            title = re.sub(r"^#\s+", "", trimmed).strip()
            past_title = True
            continue
        if re.match(r"^##\s+目录\s*$", trimmed):
            in_toc = True
            continue
        if in_toc:
            if re.match(r"^##\s+", trimmed):
                in_toc = False
                continue
            m = re.match(r"^(\s*)-\s+\[([^\]]+)\]\(([^)]+)\)", line)
            if m:
                depth = len(m.group(1)) // 2
                item_title = m.group(2).strip()
                raw_rel = unquote(m.group(3).strip())
                try:
                    rel = _sanitize_zip_entry(raw_rel)
                except ValueError:
                    rel = None
                if rel:
                    toc.append((item_title, rel, depth))
            continue
        if past_title and trimmed and not trimmed.startswith(">") and not trimmed.startswith("📝"):
            desc_lines.append(trimmed)
    return title, " ".join(desc_lines).strip(), toc


def _rewrite_markdown_assets(md: str, md_rel: str, source_id: str) -> str:
    cur_dir = posixpath.dirname(md_rel)

    def rewrite_url(raw_url: str) -> str:
        trimmed = raw_url.strip()
        if not trimmed or re.match(r"^(?:https?:|data:|mailto:|#|/content/)", trimmed, re.I):
            return raw_url
        joined = posixpath.normpath(posixpath.join(cur_dir, trimmed) if cur_dir else trimmed)
        if joined.startswith("assets/") and ".." not in joined.split("/"):
            return f"/content/{quote(source_id)}/{joined}"
        return raw_url

    out = re.sub(
        r"(!\[[^\]]*\]\(\s*)(<[^>]*>|[^\s)]+)((?:\s+\"[^\"]*\")?\s*\))",
        lambda m: (
            f"{m.group(1)}<{rewrite_url(m.group(2)[1:-1])}>{m.group(3)}"
            if m.group(2).startswith("<") and m.group(2).endswith(">")
            else f"{m.group(1)}{rewrite_url(m.group(2))}{m.group(3)}"
        ),
        md,
    )
    out = re.sub(
        r"(<(?:img|video|audio|source|track)\b[^>]*?\bsrc\s*=\s*[\"'])([^\"']+)([\"'])",
        lambda m: f"{m.group(1)}{rewrite_url(m.group(2))}{m.group(3)}",
        out,
        flags=re.I,
    )
    return out


def _simple_markdown_to_html(md: str) -> str:
    """Minimal safe HTML fallback for Markdown chapters imported via LAN ZIP.
    Desktop reader uses data-markdown inside personal-markdown wrapper to render rich Markdown.
    """
    blocks: list[str] = []
    for para in re.split(r"\n{2,}", md.strip()):
        p = para.strip()
        if not p:
            continue
        if re.match(r"^<(?:video|audio)\b", p, re.I):
            blocks.append(p)
            continue
        m = re.match(r"^(#{1,6})\s+(.+)$", p)
        if m:
            lvl = len(m.group(1))
            blocks.append(f"<h{lvl}>{html_lib.escape(m.group(2).strip())}</h{lvl}>")
            continue
        blocks.append(f"<p>{html_lib.escape(p).replace(chr(10), '<br/>')}</p>")
    return "\n".join(blocks) or "<p></p>"


def import_offline_zip_to_desktop(
    store: TaskStore,
    chapters: Chapters,
    root: Path,
    zip_path: Path,
    filename: str = "mobile-package.zip",
) -> dict[str, Any]:
    """Validate and import an offline package ZIP into the desktop library without overwriting existing sources."""
    if not zip_path.is_file() or zip_path.stat().st_size == 0:
        raise ValueError("上传的 ZIP 文件为空")
    if not zipfile.is_zipfile(zip_path):
        raise ValueError("上传的文件不是有效的 ZIP 压缩包")

    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise ValueError(f"ZIP 文件条目数过多（超过 {MAX_ZIP_ENTRIES} 项）")

        total_uncompressed = 0
        safe_entries: dict[str, zipfile.ZipInfo] = {}
        for info in infos:
            if _is_symlink_info(info):
                raise ValueError(f"不允许导入包含符号链接的 ZIP 条目: {info.filename}")
            rel = _sanitize_zip_entry(info.filename)
            if rel is None:
                continue
            total_uncompressed += max(0, int(info.file_size))
            if total_uncompressed > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise ValueError("ZIP 解压后体积超过安全上限（1 GB）")
            if rel in safe_entries:
                raise ValueError("ZIP 中存在重复文件")
            safe_entries[rel] = info

        md_paths = sorted(
            rel for rel in safe_entries
            if rel.lower().endswith(".md") and rel not in ("README.md", "NOTES.md")
        )
        if not md_paths and "README.md" not in safe_entries:
            raise ValueError("ZIP 中未找到可导入的 Markdown 章节")

        readme_title = ""
        readme_desc = ""
        toc: list[tuple[str, str, int]] = []
        if "README.md" in safe_entries:
            readme_md = zf.read(safe_entries["README.md"]).decode("utf-8", errors="replace")
            readme_title, readme_desc, toc = _parse_readme_toc(readme_md)

        base_name = readme_title or Path(filename).stem or "局域网同步资料"
        # ZIP container times change on every send. Fingerprint the actual
        # entries and keep receipts independent of the local source lifetime.
        identity = hashlib.sha256()
        for name in sorted(safe_entries):
            part = hashlib.sha256()
            with zf.open(safe_entries[name]) as stream:
                for chunk in iter(lambda: stream.read(STREAM_CHUNK_BYTES), b""):
                    part.update(chunk)
            identity.update(hashlib.sha256(name.encode()).digest() + part.digest())
        receipt = identity.hexdigest()
        with store.lock, store.db() as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS lan_receipts(hash TEXT PRIMARY KEY, source TEXT, summary TEXT)")
            prior = conn.execute("SELECT source,summary FROM lan_receipts WHERE hash=?", (receipt,)).fetchone()
            if prior:
                if not store.get_source(prior[0]):
                    raise ValueError("本地已删除该同步副本，未自动恢复。请手动导入或发送新版本")
                return {**json.loads(prior[1]), "duplicate": True}

        base_id = _slugify(base_name, "lan-import")
        source_id = base_id
        # Never overwrite an existing desktop source; allocate a unique id if needed.
        if store.get_source(source_id) is not None or (root / source_id).exists():
            source_id = f"{base_id}-{secrets.token_hex(3)}"
            base_name += "（快传副本，已保留本地版本）"

        source_dir = (root / source_id).resolve()
        root_resolved = root.resolve()
        if not str(source_dir).startswith(str(root_resolved) + os.sep):
            raise ValueError("目标资料目录越界")

        # Build ordered chapter list from README TOC + any remaining .md files
        ordered: list[tuple[str, str, int]] = []
        seen_rel: set[str] = set()
        for item_title, rel, depth in toc:
            if rel in safe_entries and rel not in seen_rel:
                ordered.append((item_title, rel, depth))
                seen_rel.add(rel)
        for rel in md_paths:
            if rel not in seen_rel:
                stem = Path(rel).stem
                ordered.append((stem, rel, 0))
                seen_rel.add(rel)
        if not ordered and "README.md" in safe_entries:
            ordered.append((base_name, "README.md", 0))

        with tempfile.TemporaryDirectory() as tmp:
            source_dir = Path(tmp).resolve()
            # 1. Stream-extract assets/* safely
            assets_imported = 0
            for rel, info in safe_entries.items():
                if not rel.startswith("assets/"):
                    continue
                dest = (source_dir / rel).resolve()
                if not str(dest).startswith(str(source_dir) + os.sep):
                    raise ValueError(f"资源路径越界: {rel}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src_f, dest.open("wb") as dst_f:
                    shutil.copyfileobj(src_f, dst_f, length=STREAM_CHUNK_BYTES)
                if dest.stat().st_size != info.file_size:
                    raise IOError("快传资源接收不完整")
                assets_imported += 1

            # 2. Materialize chapters
            pages: list[dict[str, Any]] = []
            depth_stack: list[tuple[int, str]] = []
            markdown_bodies: list[tuple[dict[str, Any], str, str]] = []
            incoming_source_kind = ""

            for order_idx, (toc_title, rel, depth) in enumerate(ordered):
                raw_md = zf.read(safe_entries[rel]).decode("utf-8", errors="replace")
                meta, body = _parse_frontmatter(raw_md)
                if not incoming_source_kind and meta.get("source_kind"):
                    cand_kind = meta["source_kind"].strip()
                    if cand_kind and cand_kind.lower() != "file":
                        incoming_source_kind = cand_kind
                # Preserve the sender’s note appendix in the independent copy.
                title = (meta.get("title") or toc_title or Path(rel).stem or f"章节 {order_idx + 1}").strip()
                rewritten_md = _rewrite_markdown_assets(body, rel, source_id)
                rendered_html = _simple_markdown_to_html(rewritten_md)
                wrapped_html = markdown_wrapper(rewritten_md, rendered_html)
                encoded = wrapped_html.encode("utf-8")
                checksum = hashlib.sha256(encoded).hexdigest()

                while depth_stack and depth_stack[-1][0] >= depth:
                    depth_stack.pop()
                parent_id = depth_stack[-1][1] if depth_stack else None

                page_id = identifier(f"lan:{source_id}:{rel}:{order_idx}")
                depth_stack.append((depth, page_id))

                record = {
                    "id": page_id,
                    "source_id": source_id,
                    "parent_id": parent_id,
                    "title": title,
                    "slug": _slugify(title, page_id),
                    "order": order_idx,
                    "page_type": "article",
                    "original_url": f"lan:///{quote(source_id)}/{quote(rel)}",
                    "local_path": f"pages/{page_id}.html",
                    "checksum": checksum,
                }
                publish(source_dir / record["local_path"], encoded)
                pages.append(record)
                markdown_bodies.append((record, rewritten_md, rendered_html))

            # 3. Publish manifest.json and register source in TaskStore
            task_id = f"lan-{secrets.token_hex(4)}"
            manifest = {
                "sourceId": source_id,
                "sourceUrl": f"lan:///{quote(source_id)}",
                "importTaskId": task_id,
                "importAttempt": 1,
                "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "pages": pages,
            }
            publish(source_dir / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))

            source_cfg = SourceConfig(
                id=source_id,
                name=base_name,
                homepage="",
                description=readme_desc or "通过手机局域网快传同步导入",
                kind=normalize_imported_kind(incoming_source_kind, default="notes"),
                sourceOrigin=UPLOAD_SOURCE_ORIGIN,
            )
            from .file_commit import file_commit
            files = [(p, Path(source_id) / p.relative_to(source_dir)) for p in source_dir.rglob("*") if p.is_file()]
            with file_commit(store, root, files):
                if store.get_source(source_id) is not None or (root / source_id).exists():
                    raise ValueError("资料源已存在，请重试")
                store.save_source(source_cfg)

                for record, rewritten_md, rendered_html in markdown_bodies:
                    store.save_page(task_id, source_id, record)
                    body_html = markdown_wrapper(rewritten_md, rendered_html)
                    with store.lock, store.db() as conn:
                        conn.execute(
                            """INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,revision,sort_order)
                               VALUES(?,?,?,?,?,0,1,?)
                               ON CONFLICT(source_id,id) DO UPDATE SET
                                 title=excluded.title,parent_id=excluded.parent_id,body=excluded.body,
                                 deleted=0,revision=chapter_edits.revision+1,sort_order=excluded.sort_order""",
                            (source_id, record["id"], record["title"], record["parent_id"], body_html, record["order"]),
                        )

                summary = {
                    "ok": True,
                    "sourceId": source_id,
                    "sourceName": base_name,
                    "pagesImported": len(pages),
                    "assetsImported": assets_imported,
                }
                with store.db() as conn:
                    conn.execute("INSERT INTO lan_receipts VALUES(?,?,?)",
                                 (receipt, source_id, json.dumps(summary)))
            store._notify_search("rebuild_source", source_id)
            return summary


class LanTransferManager:
    """Manages the optional, on-demand LAN transfer sub-server (off by default)."""

    def __init__(
        self,
        store: TaskStore,
        chapters: Chapters,
        root: Path,
        data_dir: Path,
        project_root: Path | None = None,
        cache_dir: Path | None = None,
        local_prefs_path: Path | None = None,
        on_mutation: Callable[[str], None] | None = None,
    ) -> None:
        self.store = store
        self.chapters = chapters
        self.root = root
        self.data_dir = data_dir
        self.project_root = project_root or Path(__file__).resolve().parents[1]
        self.cache_dir = cache_dir
        self.local_prefs_path = local_prefs_path
        self.on_mutation = on_mutation
        self._lock = threading.RLock()
        self._enabled = False
        self._pair_code = ""
        self._expires_at = 0.0
        self._ttl_seconds = DEFAULT_TTL_SECONDS
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._port = 0
        self._apk_sha_cache: tuple[str, float, int, str] | None = None
        self._media_sha_cache: dict[str, tuple[int, int, str]] = {}
        self._full_manifest_cache: tuple[float, list[dict[str, Any]], int] | None = None
        self._auth_failures: dict[str, list[float]] = {}
        self._auth_lockout_until: dict[str, float] = {}
        self._custom_apk_path: Path | None = self._load_configured_apk_path()

    def _load_configured_apk_path(self) -> Path | None:
        env_apk = os.environ.get("LEARNING_LAN_APK_PATH", "").strip()
        if env_apk:
            return Path(env_apk).expanduser()
        if self.local_prefs_path and self.local_prefs_path.is_file():
            try:
                from .portable import read_local_prefs
                prefs = read_local_prefs(self.local_prefs_path)
                raw = str(prefs.get("lanApkPath") or "").strip()
                if raw:
                    return Path(raw).expanduser()
            except Exception:
                pass
        return None

    def set_apk_path(self, raw_path: str | None) -> dict[str, Any]:
        with self._lock:
            cleaned = str(raw_path or "").strip()
            if not cleaned:
                self._custom_apk_path = None
                self._apk_sha_cache = None
                if self.local_prefs_path is not None:
                    try:
                        from .portable import write_local_prefs
                        write_local_prefs({"lanApkPath": ""}, self.local_prefs_path)
                    except Exception:
                        pass
                return self.status()

            candidate = Path(cleaned).expanduser()
            if not candidate.is_file():
                raise ValueError(f"指定的 APK 文件不存在：{candidate}")
            if candidate.suffix.lower() != ".apk":
                raise ValueError("仅支持指定 .apk 格式的安装包文件")
            resolved = candidate.resolve()
            self._custom_apk_path = resolved
            self._apk_sha_cache = None
            if self.local_prefs_path is not None:
                try:
                    from .portable import write_local_prefs
                    write_local_prefs({"lanApkPath": str(resolved)}, self.local_prefs_path)
                except Exception:
                    pass
            return self.status()

    def _pick_newest_apk_in_dir(self, directory: Path | None) -> Path | None:
        if directory is None or not directory.is_dir():
            return None
        try:
            apks = [p for p in directory.iterdir() if p.is_file() and p.suffix.lower() == ".apk"]
        except OSError:
            return None
        if not apks:
            return None
        preferred = [
            p for p in apks
            if not re.search(r"unsigned|debug", p.name, re.IGNORECASE)
        ] or apks
        preferred.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        return preferred[0]

    def _resolve_apk_candidate(self) -> tuple[Path | None, str]:
        if self._custom_apk_path is not None and self._custom_apk_path.is_file():
            return self._custom_apk_path, "custom"
        if self.cache_dir is not None:
            cached = self._pick_newest_apk_in_dir(self.cache_dir / "apk")
            if cached is not None:
                return cached, "cache"
        data_apk = self._pick_newest_apk_in_dir(self.data_dir / "apk")
        if data_apk is not None:
            return data_apk, "data"
        dev_apk = (
            self.project_root
            / "android"
            / "app"
            / "build"
            / "outputs"
            / "apk"
            / "release"
            / "app-release.apk"
        )
        if dev_apk.is_file():
            return dev_apk, "dev-build"
        return None, ""

    def _find_dictionary_path(self) -> Path | None:
        portable_dict = self.data_dir / "dict" / "ecdict.db"
        if portable_dict.is_file() and portable_dict.stat().st_size >= 4096:
            return portable_dict
        primary = self.data_dir / "ecdict.db"
        if primary.is_file() and primary.stat().st_size >= 4096:
            return primary
        fallback = self.project_root / "data" / "ecdict.db"
        if fallback.is_file() and fallback.stat().st_size >= 4096:
            return fallback
        return None

    def _find_latest_apk_info(self) -> dict[str, Any]:
        apk_path, apk_source = self._resolve_apk_candidate()
        if apk_path is None or not apk_path.is_file():
            return {"available": False}
        apk_dir = apk_path.parent
        stat = apk_path.stat()
        version_code = 0
        version_name = ""
        for meta_candidate in (apk_dir / "output-metadata.json", apk_path.with_suffix(".meta.json")):
            if meta_candidate.is_file():
                try:
                    meta = json.loads(meta_candidate.read_text(encoding="utf-8"))
                    elements = meta.get("elements") or []
                    if elements and isinstance(elements[0], dict):
                        version_code = int(elements[0].get("versionCode") or 0)
                        version_name = str(elements[0].get("versionName") or "")
                    elif isinstance(meta, dict):
                        version_code = int(meta.get("versionCode") or 0)
                        version_name = str(meta.get("versionName") or "")
                    if version_name or version_code > 0:
                        break
                except Exception:
                    pass
        if not version_name:
            m_file = re.search(r"v?(\d+\.\d+\.\d+)", apk_path.name)
            if m_file:
                version_name = m_file.group(1)
        if not version_name or version_code <= 0:
            gradle = self.project_root / "android" / "app" / "build.gradle"
            if gradle.is_file():
                text = gradle.read_text(encoding="utf-8", errors="replace")
                m_code = re.search(r"androidVersionCode'\)\s*\?:\s*(\d+)", text)
                m_name = re.search(r"androidVersionName'\)\s*\?:\s*'([^']+)'", text)
                if m_code and version_code <= 0:
                    version_code = int(m_code.group(1))
                if m_name and not version_name:
                    version_name = m_name.group(1)

        sha256 = ""
        apk_key = str(apk_path)
        if (
            self._apk_sha_cache
            and self._apk_sha_cache[0] == apk_key
            and self._apk_sha_cache[1] == stat.st_mtime
            and self._apk_sha_cache[2] == stat.st_size
        ):
            sha256 = self._apk_sha_cache[3]
        else:
            h = hashlib.sha256()
            try:
                with apk_path.open("rb") as f:
                    for chunk in iter(lambda: f.read(STREAM_CHUNK_BYTES), b""):
                        h.update(chunk)
                sha256 = h.hexdigest()
                self._apk_sha_cache = (apk_key, stat.st_mtime, stat.st_size, sha256)
            except OSError:
                sha256 = ""

        return {
            "available": True,
            "filename": apk_path.name,
            "sizeBytes": stat.st_size,
            "versionName": version_name or "0.0.0",
            "versionCode": version_code,
            "sha256": sha256,
            "updatedAt": int(stat.st_mtime),
            "source": apk_source,
            "path": apk_key,
        }

    def _public_apk_info(self) -> dict[str, Any]:
        info = self._find_latest_apk_info()
        info.pop("path", None)
        return info

    def _check_expired_locked(self) -> None:
        if self._enabled and self._expires_at > 0 and time.time() >= self._expires_at:
            self._stop_server_locked()

    def _generate_code(self) -> str:
        return f"{secrets.randbelow(1_000_000):06d}"

    _AUTH_MAX_FAILURES = 10
    _AUTH_FAILURE_WINDOW_SECONDS = 60.0
    _AUTH_LOCKOUT_SECONDS = 30.0
    _FULL_MANIFEST_CACHE_TTL_SECONDS = 20.0

    def verify_pair_code_with_status(self, provided: str | None, client_ip: str = "") -> tuple[bool, bool]:
        """Verify pair code with per-client rate-limit protection against brute-force guessing.
        Returns `(ok, rate_limited)`.
        """
        key = (client_ip or "global").strip() or "global"
        now = time.monotonic()
        with self._lock:
            self._check_expired_locked()
            if not self._enabled or not self._pair_code:
                return False, False
            lockout_until = self._auth_lockout_until.get(key, 0.0)
            if now < lockout_until:
                return False, True
            if provided and secrets.compare_digest(provided.strip(), self._pair_code):
                self._auth_failures.pop(key, None)
                self._auth_lockout_until.pop(key, None)
                return True, False
            # Record failed attempt within sliding window
            recent = [t for t in self._auth_failures.get(key, []) if now - t <= self._AUTH_FAILURE_WINDOW_SECONDS]
            recent.append(now)
            if len(recent) >= self._AUTH_MAX_FAILURES:
                self._auth_failures[key] = []
                self._auth_lockout_until[key] = now + self._AUTH_LOCKOUT_SECONDS
                return False, True
            self._auth_failures[key] = recent
            return False, False

    def verify_pair_code(self, provided: str | None, client_ip: str = "") -> bool:
        ok, _rate_limited = self.verify_pair_code_with_status(provided, client_ip=client_ip)
        return ok

    def invalidate_manifest_cache(self) -> None:
        with self._lock:
            self._full_manifest_cache = None

    def status(self) -> dict[str, Any]:
        with self._lock:
            self._check_expired_locked()
            dict_path = self._find_dictionary_path()
            ips = detect_lan_ipv4_addresses() if self._enabled else []
            urls = [f"http://{ip}:{self._port}" for ip in ips] if self._enabled and self._port else []
            if self._enabled and self._port and not urls:
                urls = [f"http://127.0.0.1:{self._port}"]
            apk_cache_dir = str(self.cache_dir / "apk") if self.cache_dir is not None else ""
            return {
                "enabled": self._enabled,
                "pairCode": self._pair_code if self._enabled else "",
                "port": self._port if self._enabled else 0,
                "lanIp": ips[0] if ips else ("127.0.0.1" if self._enabled else ""),
                "urls": urls,
                "primaryUrl": urls[0] if urls else "",
                "expiresAt": int(self._expires_at) if self._enabled else 0,
                "ttlSeconds": self._ttl_seconds,
                "hasDictionary": dict_path is not None,
                "dictionaryBytes": dict_path.stat().st_size if dict_path is not None else 0,
                "latestApk": self._public_apk_info(),
                "configuredApkPath": str(self._custom_apk_path) if self._custom_apk_path else "",
                "apkCacheDir": apk_cache_dir,
            }

    def enable(self, ttl_seconds: int | None = None, port: int | None = None) -> dict[str, Any]:
        with self._lock:
            self._check_expired_locked()
            ttl = DEFAULT_TTL_SECONDS if ttl_seconds is None else int(ttl_seconds)
            ttl = max(MIN_TTL_SECONDS, min(MAX_TTL_SECONDS, ttl))
            self._ttl_seconds = ttl

            if self._enabled and self._server is not None:
                self._expires_at = time.time() + ttl
                return self.status()

            desired_port = (
                int(port)
                if port is not None
                else int(os.environ.get("LEARNING_LAN_PORT", str(DEFAULT_LAN_PORT)))
            )
            handler_cls = self._build_handler_class()
            server: ThreadingHTTPServer | None = None
            try:
                server = _LanHTTPServer(("0.0.0.0", desired_port), handler_cls)
            except OSError:
                if desired_port != 0:
                    server = _LanHTTPServer(("0.0.0.0", 0), handler_cls)
                else:
                    raise

            self._server = server
            self._port = int(server.server_port)
            self._pair_code = self._generate_code()
            self._expires_at = time.time() + ttl
            self._enabled = True
            self._auth_failures.clear()
            self._auth_lockout_until.clear()
            self._full_manifest_cache = None

            t = threading.Thread(
                target=server.serve_forever,
                kwargs={"poll_interval": 0.2},
                name=f"lan-transfer-{self._port}",
                daemon=True,
            )
            self._thread = t
            t.start()
            return self.status()

    def refresh_code(self, ttl_seconds: int | None = None) -> dict[str, Any]:
        with self._lock:
            self._check_expired_locked()
            if not self._enabled:
                return self.enable(ttl_seconds=ttl_seconds)
            if ttl_seconds is not None:
                self._ttl_seconds = max(MIN_TTL_SECONDS, min(MAX_TTL_SECONDS, int(ttl_seconds)))
            new_code = self._generate_code()
            while new_code == self._pair_code:
                new_code = self._generate_code()
            self._pair_code = new_code
            self._expires_at = time.time() + self._ttl_seconds
            self._auth_failures.clear()
            self._auth_lockout_until.clear()
            return self.status()

    def _stop_server_locked(self) -> None:
        server = self._server
        thread = self._thread
        self._enabled = False
        self._pair_code = ""
        self._expires_at = 0.0
        self._port = 0
        self._server = None
        self._thread = None
        self._auth_failures.clear()
        self._auth_lockout_until.clear()
        self._full_manifest_cache = None
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
            try:
                server.server_close()
            except Exception:
                pass
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2.0)

    def disable(self) -> dict[str, Any]:
        with self._lock:
            self._stop_server_locked()
            return self.status()

    def list_sources_payload(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for s in self.store.list_sources():
            if s.get("archived"):
                continue
            sid = s["id"]
            try:
                pages = self.chapters.list(sid).get("pages", [])
            except Exception:
                pages = []
            try:
                folder_name = self._resolve_folder_for_source_id(sid)
            except (KeyError, ValueError):
                folder_name = sid
            folder = self.root / folder_name
            est_bytes = _estimate_dir_bytes(folder)
            result.append({
                "id": sid,
                "name": s.get("name") or sid,
                "description": s.get("description") or "",
                "kind": s.get("kind") or "website",
                "pageCount": len(pages),
                "estimatedBytes": est_bytes,
                "imported": (folder / "manifest.json").is_file() or len(pages) > 0,
            })
        return result

    def _all_sources_map(self) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        try:
            with self.store.lock, self.store.db() as conn:
                rows = conn.execute("SELECT id, payload FROM sources ORDER BY created_at").fetchall()
                for r in rows:
                    sid = str(r["id"] or "")
                    if not sid:
                        continue
                    try:
                        payload = json.loads(r["payload"]) if r["payload"] else {}
                    except Exception:
                        payload = {}
                    out[sid] = payload if isinstance(payload, dict) else {}
                return out
        except Exception:
            for s in self.store.list_sources():
                sid = str(s.get("id") or "")
                if sid:
                    out[sid] = s
            return out

    def _all_source_ids(self) -> list[str]:
        return list(self._all_sources_map().keys())

    def _source_folder_hints(self, sources_map: dict[str, dict[str, Any]] | None = None) -> dict[str, str]:
        smap = sources_map if sources_map is not None else self._all_sources_map()
        hints: dict[str, str] = {}
        for sid, payload in smap.items():
            raw = str(payload.get("folder") or "").strip()
            if raw and "/" not in raw and "\\" not in raw and raw not in (".", ".."):
                hints[sid] = raw
        return hints

    def _allowed_source_folders(self) -> list[str]:
        smap = self._all_sources_map()
        return _select_source_folders(
            self.root.resolve(),
            list(smap.keys()),
            source_folder_hints=self._source_folder_hints(smap),
        )

    def _resolve_folder_for_source_id(
        self,
        source_id: str,
        *,
        sources_map: dict[str, dict[str, Any]] | None = None,
    ) -> str:
        sid = validate_safe_id(source_id, "资料源 ID")
        smap = sources_map if sources_map is not None else self._all_sources_map()
        if sid not in smap and self.store.get_source(sid) is None:
            raise KeyError("资料源不存在")
        root_resolved = self.root.resolve()
        if (root_resolved / sid).is_dir():
            return sid
        payload = smap.get(sid) or self.store.get_source(sid) or {}
        hint = str(payload.get("folder") or "").strip()
        if hint and "/" not in hint and "\\" not in hint and hint not in (".", ".."):
            if (root_resolved / hint).is_dir():
                return hint
        if sid == "d2l-zh" and (root_resolved / "d2l").is_dir():
            return "d2l"
        return sid

    def _load_db_media_hints(self, source_id: str | None = None) -> dict[str, tuple[int, str, str]]:
        """Read known (size, sha256, content_type) hints keyed by logical relPath (`<source_id>/...` or `_media/...`)."""
        hints: dict[str, tuple[int, str, str]] = {}
        try:
            with self.store.lock, self.store.db() as conn:
                if source_id:
                    rows = conn.execute(
                        "SELECT source_id, local_path, size, checksum, content_type FROM imported_assets WHERE source_id=?",
                        (source_id,),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT source_id, local_path, size, checksum, content_type FROM imported_assets"
                    ).fetchall()
                for r in rows:
                    sid = str(r["source_id"] or "")
                    lp = str(r["local_path"] or "").replace("\\", "/").lstrip("/")
                    if not sid or not lp:
                        continue
                    rel = lp if lp.startswith(f"{sid}/") else f"{sid}/{lp}"
                    hints[rel] = (
                        int(r["size"] or 0),
                        str(r["checksum"] or "").strip().lower(),
                        str(r["content_type"] or "").strip(),
                    )
                if not source_id:
                    mrows = conn.execute(
                        "SELECT local_path, size, checksum, content_type FROM media"
                    ).fetchall()
                    for r in mrows:
                        lp = str(r["local_path"] or "").replace("\\", "/").lstrip("/")
                        if lp:
                            hints[lp] = (
                                int(r["size"] or 0),
                                str(r["checksum"] or "").strip().lower(),
                                str(r["content_type"] or "").strip(),
                            )
                # Also reuse SHA-256 checksums recorded for imported HTML pages
                if source_id:
                    prows = conn.execute(
                        "SELECT source_id, local_path, checksum FROM imported_pages WHERE source_id=?",
                        (source_id,),
                    ).fetchall()
                else:
                    prows = conn.execute(
                        "SELECT source_id, local_path, checksum FROM imported_pages"
                    ).fetchall()
                for r in prows:
                    sid = str(r["source_id"] or "")
                    lp = str(r["local_path"] or "").replace("\\", "/").lstrip("/")
                    chk = str(r["checksum"] or "").strip().lower()
                    if not sid or not lp or len(chk) != 64:
                        continue
                    rel = lp if lp.startswith(f"{sid}/") else f"{sid}/{lp}"
                    if rel not in hints:
                        # size=-1 signals page checksum is available but disk size isn't stored in imported_pages
                        hints[rel] = (-1, chk, "text/html; charset=utf-8")
        except Exception:
            pass
        return hints

    def _compute_or_get_media_sha256(
        self,
        rel_path: str,
        file_path: Path,
        st: os.stat_result,
        hint: tuple[int, str, str] | None,
    ) -> str:
        size = int(st.st_size)
        mtime_ns = int(st.st_mtime_ns)
        if hint is not None:
            hint_size, hint_sha, _ = hint
            if hint_size == size and len(hint_sha) == 64 and all(c in "0123456789abcdef" for c in hint_sha):
                return hint_sha
        with self._lock:
            cached = self._media_sha_cache.get(rel_path)
            if cached is not None and cached[0] == size and cached[1] == mtime_ns:
                return cached[2]
        hasher = hashlib.sha256()
        with file_path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(MEDIA_STREAM_CHUNK_BYTES), b""):
                hasher.update(chunk)
        digest = hasher.hexdigest()
        with self._lock:
            self._media_sha_cache[rel_path] = (size, mtime_ns, digest)
        return digest

    def list_media_manifest(
        self,
        source_id: str | None = None,
        *,
        offset: int | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """Return a read-only manifest of cold content/media files available for delta sync.

        - Reports logical `relPath` (`<source_id>/...` or `_media/...`) so historical folders like
          `d2l` for `sourceId="d2l-zh"` map seamlessly to Android's `<sourceId>/...` layout.
        - Strictly enforces single-layer `.html`/`.htm` whitelist under `<source>/source/` and
          excludes `versions/`, symlinks, and temp/system files.
        - Supports optional `offset`/`limit` pagination for large libraries (18,000+ files).
        """
        files: list[dict[str, Any]] | None = None
        total_bytes = 0
        if not source_id:
            with self._lock:
                cached_full = self._full_manifest_cache
                if cached_full is not None and (time.monotonic() - cached_full[0]) < self._FULL_MANIFEST_CACHE_TTL_SECONDS:
                    files = cached_full[1]
                    total_bytes = cached_full[2]

        if files is None:
            root_resolved = self.root.resolve()
            smap = self._all_sources_map()
            hints = self._load_db_media_hints(source_id=source_id)
            # (base_dir, logical_prefix, is_source_root)
            scan_roots: list[tuple[Path, str, bool]] = []

            if source_id:
                sid = validate_safe_id(source_id, "资料源 ID")
                folder = self._resolve_folder_for_source_id(sid, sources_map=smap)
                folder_dir = root_resolved / folder
                if folder_dir.is_dir() and not folder_dir.is_symlink():
                    scan_roots.append((folder_dir, sid, True))
            else:
                media_dir = root_resolved / "_media"
                if media_dir.is_dir() and not media_dir.is_symlink():
                    scan_roots.append((media_dir, "_media", False))
                seen_dirs: set[Path] = set()
                for sid in smap:
                    try:
                        folder = self._resolve_folder_for_source_id(sid, sources_map=smap)
                    except (KeyError, ValueError):
                        continue
                    folder_dir = root_resolved / folder
                    if folder_dir.is_dir() and not folder_dir.is_symlink():
                        resolved_dir = folder_dir.resolve()
                        if resolved_dir not in seen_dirs:
                            seen_dirs.add(resolved_dir)
                            scan_roots.append((folder_dir, sid, True))

            files = []
            seen: set[str] = set()
            total_bytes = 0

            for base_dir, logical_prefix, is_source_root in scan_roots:
                for walk_root, dirs, filenames in os.walk(base_dir, followlinks=False):
                    walk_path = Path(walk_root)
                    rel_dir = walk_path.relative_to(base_dir)
                    in_source_subdir = is_source_root and len(rel_dir.parts) >= 1 and rel_dir.parts[0].lower() == "source"
                    kept_dirs: list[str] = []
                    for d in sorted(dirs):
                        if is_source_root and not rel_dir.parts and d.lower() == "versions":
                            continue
                        # Never descend into nested directories under `source/` (single-layer HTML only)
                        if in_source_subdir:
                            continue
                        if (walk_path / d).is_symlink():
                            continue
                        kept_dirs.append(d)
                    dirs[:] = kept_dirs

                    seen_source_lower: set[str] = set()
                    for name in sorted(filenames):
                        if _is_excluded_media_name(name):
                            continue
                        fp = walk_path / name
                        if in_source_subdir:
                            if len(rel_dir.parts) != 1 or name.startswith(".") or fp.suffix.lower() not in _ALLOWED_SOURCE_HTML_EXTS:
                                continue
                            low_name = name.lower()
                            if low_name in seen_source_lower:
                                continue
                            seen_source_lower.add(low_name)
                        try:
                            st = fp.lstat()
                        except OSError:
                            continue
                        if stat_mod.S_ISLNK(st.st_mode) or not stat_mod.S_ISREG(st.st_mode):
                            continue
                        sub_posix = fp.relative_to(base_dir).as_posix()
                        rel_posix = f"{logical_prefix}/{sub_posix}"
                        if rel_posix in seen:
                            continue
                        seen.add(rel_posix)
                        hint = hints.get(rel_posix)
                        sha256 = self._compute_or_get_media_sha256(rel_posix, fp, st, hint)
                        ct = (hint[2] if hint and hint[2] else "") or _guess_media_content_type(fp)
                        size = int(st.st_size)
                        total_bytes += size
                        files.append({
                            "relPath": rel_posix,
                            "size": size,
                            "sha256": sha256,
                            "contentType": ct,
                        })

            files.sort(key=lambda item: item["relPath"])
            if not source_id:
                with self._lock:
                    self._full_manifest_cache = (time.monotonic(), files, total_bytes)
        total_files = len(files)

        paginated = offset is not None or limit is not None
        if paginated:
            eff_offset = max(0, int(offset or 0))
            eff_limit = max(1, min(_MAX_MEDIA_MANIFEST_LIMIT, int(limit or _DEFAULT_MEDIA_MANIFEST_LIMIT)))
            page_files = files[eff_offset:eff_offset + eff_limit]
            has_more = (eff_offset + len(page_files)) < total_files
            return {
                "sourceId": source_id or None,
                "totalFiles": total_files,
                "totalBytes": total_bytes,
                "offset": eff_offset,
                "limit": eff_limit,
                "hasMore": has_more,
                "files": page_files,
            }

        return {
            "sourceId": source_id or None,
            "totalFiles": total_files,
            "totalBytes": total_bytes,
            "offset": 0,
            "limit": None,
            "hasMore": False,
            "files": files,
        }

    def resolve_media_file(self, raw_rel_path: str) -> Path:
        """Strictly validate and resolve a content-relative path for `/lan/media-file`.

        Only allows regular, non-symlink files inside `_media/` or a valid source folder
        (excluding top-level `versions/`, `.DS_Store`, `Thumbs.db`, `*.tmp`, `*.part`, and
        requiring single-layer `.html`/`.htm` inside `source/`).
        Supports logical `<sourceId>/...` mapping to physical legacy folders (e.g., `d2l-zh` -> `d2l`).
        Raises PermissionError on traversal/symlink/disallowed access and FileNotFoundError if missing.
        """
        if not isinstance(raw_rel_path, str):
            raise ValueError("缺少媒体文件路径参数 path")
        cleaned = raw_rel_path.strip()
        if not cleaned:
            raise ValueError("缺少媒体文件路径参数 path")
        if (
            "\x00" in cleaned
            or any(ord(ch) < 32 for ch in cleaned)
            or "\\" in cleaned
            or cleaned.startswith("/")
            or cleaned.endswith("/")
            or "//" in cleaned
            or re.match(r"^[A-Za-z]:", cleaned)
        ):
            raise PermissionError("检测到非法媒体路径")

        # Defense-in-depth against double-encoded URL traversal (%252e%252e, %255c, %2500, etc.)
        decoded_again = unquote(cleaned)
        if decoded_again != cleaned:
            if (
                "\x00" in decoded_again
                or any(ord(ch) < 32 for ch in decoded_again)
                or "\\" in decoded_again
                or decoded_again.startswith("/")
                or re.match(r"^[A-Za-z]:", decoded_again)
                or any(p in (".", "..") for p in decoded_again.split("/"))
            ):
                raise PermissionError("检测到多重编码路径穿越")

        parts = cleaned.split("/")
        if len(parts) < 2 or any(not p or p in (".", "..") for p in parts):
            raise PermissionError("检测到路径穿越或无效媒体路径")

        top = parts[0]
        physical_top = top
        if top != "_media":
            smap = self._all_sources_map()
            allowed_folders = set(
                _select_source_folders(
                    self.root.resolve(),
                    list(smap.keys()),
                    source_folder_hints=self._source_folder_hints(smap),
                )
            )
            if top in smap:
                physical_top = self._resolve_folder_for_source_id(top, sources_map=smap)
            elif top not in allowed_folders:
                raise PermissionError("不允许访问未授权目录")
            if parts[1].lower() == "versions":
                raise PermissionError("不允许访问历史版本归档目录")
            if parts[1].lower() == "source":
                if len(parts) != 3 or parts[2].startswith(".") or Path(parts[2]).suffix.lower() not in _ALLOWED_SOURCE_HTML_EXTS:
                    raise PermissionError("不允许访问非合规 source 文件")

        if _is_excluded_media_name(parts[-1]):
            raise PermissionError("不允许访问该系统或临时文件")

        root_resolved = self.root.resolve()
        physical_parts = [physical_top, *parts[1:]]
        cur = root_resolved
        for part in physical_parts:
            cur = cur / part
            if cur.is_symlink():
                raise PermissionError("禁止访问符号链接媒体路径")

        try:
            resolved = cur.resolve()
        except OSError as exc:
            raise FileNotFoundError("媒体文件不存在") from exc

        if not resolved.is_relative_to(root_resolved):
            raise PermissionError("媒体路径越界")
        if not resolved.exists() or not resolved.is_file():
            raise FileNotFoundError("媒体文件不存在")
        return resolved

    def _build_handler_class(self):
        manager = self

        class LanHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args: Any) -> None:
                return

            def _send_cors_headers(self) -> None:
                origin = self.headers.get("Origin")
                self.send_header("Access-Control-Allow-Origin", origin if origin else "*")
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Pair-Code, X-Filename, Range")
                self.send_header("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range, Accept-Ranges")
                self.send_header("Connection", "close")

            def _send_json(self, code: int, payload: Any) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(raw)

            def _stream_file(self, file_path: Path, content_type: str, download_name: str) -> None:
                size = file_path.stat().st_size
                encoded = quote(download_name)
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.send_header(
                    "Content-Disposition",
                    f"attachment; filename=\"download\"; filename*=UTF-8''{encoded}",
                )
                self.end_headers()
                try:
                    with file_path.open("rb") as f:
                        for chunk in iter(lambda: f.read(STREAM_CHUNK_BYTES), b""):
                            self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    return

            def _require_auth(self, *, head_only: bool = False) -> bool:
                code = self.headers.get("X-Pair-Code")
                client_ip = str(self.client_address[0]) if self.client_address else ""
                ok, rate_limited = manager.verify_pair_code_with_status(code, client_ip=client_ip)
                if not ok:
                    status_code = 429 if rate_limited else 401
                    if head_only:
                        self.send_response(status_code)
                        self._send_cors_headers()
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    else:
                        msg = "配对码连续验证失败次数过多，请稍后再试" if rate_limited else "配对码无效或局域网快传已关闭"
                        self._send_json(status_code, {"error": msg})
                    return False
                return True

            def do_OPTIONS(self) -> None:
                self.send_response(204)
                self._send_cors_headers()
                self.send_header("Content-Length", "0")
                self.end_headers()

            def _stream_media_file(self, file_path: Path, *, head_only: bool = False) -> None:
                file_size = file_path.stat().st_size
                content_type = _guess_media_content_type(file_path)
                range_header = self.headers.get("Range")
                try:
                    byte_range = _parse_byte_range(range_header, file_size)
                except ValueError:
                    self.send_response(416)
                    self._send_cors_headers()
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                if byte_range is not None:
                    start, end = byte_range
                    length = end - start + 1
                    self.send_response(206)
                    self._send_cors_headers()
                    self.send_header("Content-Type", content_type)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                    self.send_header("Content-Length", str(length))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    if head_only:
                        return
                    remaining = length
                    try:
                        with file_path.open("rb") as fh:
                            fh.seek(start)
                            while remaining > 0:
                                chunk = fh.read(min(MEDIA_STREAM_CHUNK_BYTES, remaining))
                                if not chunk:
                                    break
                                self.wfile.write(chunk)
                                remaining -= len(chunk)
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        pass
                    return

                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", content_type)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(file_size))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if head_only:
                    return
                try:
                    with file_path.open("rb") as fh:
                        for chunk in iter(lambda: fh.read(MEDIA_STREAM_CHUNK_BYTES), b""):
                            self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass

            def do_HEAD(self) -> None:
                if not self._require_auth(head_only=True):
                    return
                path, _, query = self.path.partition("?")
                if path == "/lan/media-file":
                    params = dict(parse_qsl(query))
                    raw_rel = params.get("path") or ""
                    try:
                        target = manager.resolve_media_file(raw_rel)
                        self._stream_media_file(target, head_only=True)
                    except PermissionError:
                        self.send_response(403)
                        self._send_cors_headers()
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except FileNotFoundError:
                        self.send_response(404)
                        self._send_cors_headers()
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except ValueError:
                        self.send_response(400)
                        self._send_cors_headers()
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    return
                self.send_response(404)
                self._send_cors_headers()
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_GET(self) -> None:
                if not self._require_auth():
                    return
                path, _, query = self.path.partition("?")

                if path == "/lan/hot-snapshot":
                    tmp_path: Path | None = None
                    try:
                        tmp_path, filename, _manifest = build_hot_snapshot_temp_zip(
                            manager.store,
                            trigger="lan-sync",
                            tier="manual",
                        )
                        self._stream_file(tmp_path, "application/zip", filename)
                    except Exception as exc:
                        self._send_json(500, {"error": f"生成热快照失败：{exc}"})
                    finally:
                        if tmp_path is not None:
                            tmp_path.unlink(missing_ok=True)
                    return

                if path == "/lan/media-manifest":
                    params = dict(parse_qsl(query))
                    source_id = (params.get("sourceId") or "").strip() or None
                    raw_offset = (params.get("offset") or "").strip()
                    raw_limit = (params.get("limit") or "").strip()
                    try:
                        offset_val: int | None = None
                        limit_val: int | None = None
                        if raw_offset:
                            offset_val = int(raw_offset)
                            if offset_val < 0:
                                raise ValueError("offset 必须为非负整数")
                        if raw_limit:
                            limit_val = int(raw_limit)
                            if limit_val <= 0:
                                raise ValueError("limit 必须为正整数")
                        self._send_json(
                            200,
                            manager.list_media_manifest(
                                source_id=source_id,
                                offset=offset_val,
                                limit=limit_val,
                            ),
                        )
                    except KeyError as exc:
                        self._send_json(404, {"error": str(exc.args[0] if exc.args else "资料源不存在")})
                    except ValueError as exc:
                        self._send_json(400, {"error": str(exc)})
                    except Exception as exc:
                        self._send_json(500, {"error": f"读取媒体清单失败：{exc}"})
                    return

                if path == "/lan/media-file":
                    params = dict(parse_qsl(query))
                    raw_rel = params.get("path") or ""
                    try:
                        target = manager.resolve_media_file(raw_rel)
                        self._stream_media_file(target, head_only=False)
                    except PermissionError as exc:
                        self._send_json(403, {"error": str(exc)})
                    except FileNotFoundError as exc:
                        self._send_json(404, {"error": str(exc)})
                    except ValueError as exc:
                        self._send_json(400, {"error": str(exc)})
                    except OSError as exc:
                        self._send_json(500, {"error": f"读取媒体文件失败：{exc}"})
                    return

                if path == "/lan/ping":
                    dict_path = manager._find_dictionary_path()
                    sources = manager.list_sources_payload()
                    capabilities = {
                        "supportsHotSnapshot": True,
                        "supportsMediaManifestPagination": True,
                        "supportsSingleSourceMeta": True,
                    }
                    self._send_json(200, {
                        "ok": True,
                        "host": socket.gethostname(),
                        "sourceCount": len(sources),
                        "hasDictionary": dict_path is not None,
                        "dictionaryBytes": dict_path.stat().st_size if dict_path is not None else 0,
                        "latestApk": manager._public_apk_info(),
                        "capabilities": capabilities,
                        **capabilities,
                    })
                    return

                if path == "/lan/sources":
                    self._send_json(200, {"sources": manager.list_sources_payload()})
                    return

                if path.startswith("/lan/sources/") and path.endswith("/meta"):
                    parts = [unquote(p) for p in path.strip("/").split("/")]
                    if len(parts) == 4 and parts[0] == "lan" and parts[1] == "sources" and parts[3] == "meta":
                        source_id = parts[2]
                        params = dict(parse_qsl(query))
                        raw_inc_hist = (params.get("includeHistory") or "1").strip().lower()
                        include_history = raw_inc_hist not in ("0", "false", "no")
                        try:
                            sid = validate_safe_id(source_id, "资料源 ID")
                            meta = build_single_source_meta(
                                manager.store,
                                manager.chapters,
                                sid,
                                include_history=include_history,
                            )
                            folder_name = manager._resolve_folder_for_source_id(sid)
                            meta["estimatedBytes"] = _estimate_dir_bytes(manager.root / folder_name)
                            self._send_json(200, meta)
                        except KeyError as exc:
                            self._send_json(404, {"error": str(exc.args[0] if exc.args else "资料源不存在")})
                        except ValueError as exc:
                            self._send_json(400, {"error": str(exc)})
                        except Exception as exc:
                            self._send_json(500, {"error": f"读取资料元数据失败：{exc}"})
                        return

                if path.startswith("/lan/sources/") and path.endswith("/zip"):
                    parts = [unquote(p) for p in path.strip("/").split("/")]
                    if len(parts) == 4 and parts[0] == "lan" and parts[1] == "sources" and parts[3] == "zip":
                        source_id = parts[2]
                        tmp_path: Path | None = None
                        try:
                            sid = validate_safe_id(source_id, "资料源 ID")
                            fd, tmp_name = tempfile.mkstemp(prefix="lan-export-", suffix=".zip")
                            os.close(fd)
                            tmp_path = Path(tmp_name)
                            filename = export_source_zip_to_path(
                                manager.store,
                                manager.chapters,
                                sid,
                                tmp_path,
                                include_source_meta=True,
                            )
                            self._stream_file(tmp_path, "application/zip", filename)
                        except KeyError as exc:
                            self._send_json(404, {"error": str(exc.args[0] if exc.args else "资料源不存在")})
                        except ValueError as exc:
                            self._send_json(400, {"error": str(exc)})
                        except Exception as exc:
                            self._send_json(500, {"error": f"导出资料包失败：{exc}"})
                        finally:
                            if tmp_path is not None:
                                tmp_path.unlink(missing_ok=True)
                        return

                if path == "/lan/dictionary/ecdict.db":
                    dict_path = manager._find_dictionary_path()
                    if dict_path is None:
                        self._send_json(404, {"error": "桌面端尚未配置离线词典 ecdict.db"})
                        return
                    try:
                        self._stream_file(dict_path, "application/octet-stream", "ecdict.db")
                    except OSError as exc:
                        self._send_json(500, {"error": f"读取词典失败：{exc}"})
                    return

                if path == "/lan/apk/latest":
                    self._send_json(200, manager._public_apk_info())
                    return

                if path == "/lan/apk/download":
                    apk_info = manager._find_latest_apk_info()
                    if not apk_info.get("available"):
                        self._send_json(404, {"error": "桌面端尚未构建发布版 APK"})
                        return
                    apk_path = Path(apk_info["path"])
                    try:
                        self._stream_file(
                            apk_path,
                            "application/vnd.android.package-archive",
                            apk_info.get("filename") or "app-release.apk",
                        )
                    except OSError as exc:
                        self._send_json(500, {"error": f"读取 APK 失败：{exc}"})
                    return

                self._send_json(404, {"error": "Not found"})

            def do_POST(self) -> None:
                if not self._require_auth():
                    return
                path = self.path.partition("?")[0]
                if path != "/lan/import-zip":
                    self._send_json(404, {"error": "Not found"})
                    return

                raw_len = self.headers.get("Content-Length")
                try:
                    content_len = int(raw_len or "0")
                except ValueError:
                    self._send_json(400, {"error": "无效的 Content-Length"})
                    return
                if content_len <= 0:
                    self._send_json(400, {"error": "上传内容为空"})
                    return
                if content_len > MAX_ZIP_UPLOAD_BYTES:
                    self._send_json(413, {"error": "上传文件超过 512 MB 上限"})
                    return

                raw_fname = self.headers.get("X-Filename") or "mobile-package.zip"
                filename = unquote(raw_fname).strip() or "mobile-package.zip"
                tmp_path: Path | None = None
                try:
                    with tempfile.NamedTemporaryFile(prefix="lan-upload-", suffix=".zip", delete=False) as tf:
                        tmp_path = Path(tf.name)
                        remaining = content_len
                        while remaining > 0:
                            chunk = self.rfile.read(min(STREAM_CHUNK_BYTES, remaining))
                            if not chunk:
                                break
                            tf.write(chunk)
                            remaining -= len(chunk)
                    if remaining > 0:
                        self._send_json(400, {"error": "上传连接意外中断"})
                        return
                    summary = import_offline_zip_to_desktop(
                        manager.store,
                        manager.chapters,
                        manager.root,
                        tmp_path,
                        filename=filename,
                    )
                    if not summary.get("duplicate"):
                        manager.invalidate_manifest_cache()
                        if manager.on_mutation is not None:
                            try:
                                manager.on_mutation("lan_import_zip")
                            except Exception:
                                pass
                    self._send_json(200, summary)
                except ValueError as exc:
                    self._send_json(400, {"error": str(exc)})
                except Exception as exc:
                    self._send_json(500, {"error": f"导入资料包失败：{exc}"})
                finally:
                    if tmp_path is not None:
                        tmp_path.unlink(missing_ok=True)

        return LanHandler


class _LanHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
