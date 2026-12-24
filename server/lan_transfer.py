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
import os
import posixpath
import re
import secrets
import shutil
import socket
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

from .chapters import Chapters
from .exporter import export_source_zip
from .file_import import markdown_wrapper
from .models import FILE_SOURCE_KIND, SourceConfig
from .snapshot_files import identifier, publish
from .task_store import TaskStore

DEFAULT_LAN_PORT = 8788
DEFAULT_TTL_SECONDS = 30 * 60  # 30 minutes
MAX_TTL_SECONDS = 4 * 60 * 60  # 4 hours
MIN_TTL_SECONDS = 60
MAX_ZIP_UPLOAD_BYTES = 512 * 1024 * 1024  # 512 MB
MAX_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GB
MAX_ZIP_ENTRIES = 5000
STREAM_CHUNK_BYTES = 64 * 1024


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
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            val = val[1:-1].replace('\\"', '"')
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

            for order_idx, (toc_title, rel, depth) in enumerate(ordered):
                raw_md = zf.read(safe_entries[rel]).decode("utf-8", errors="replace")
                meta, body = _parse_frontmatter(raw_md)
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
                kind=FILE_SOURCE_KIND,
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
    ) -> None:
        self.store = store
        self.chapters = chapters
        self.root = root
        self.data_dir = data_dir
        self.project_root = project_root or Path(__file__).resolve().parents[1]
        self.cache_dir = cache_dir
        self.local_prefs_path = local_prefs_path
        self._lock = threading.RLock()
        self._enabled = False
        self._pair_code = ""
        self._expires_at = 0.0
        self._ttl_seconds = DEFAULT_TTL_SECONDS
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._port = 0
        self._apk_sha_cache: tuple[str, float, int, str] | None = None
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

    def verify_pair_code(self, provided: str | None) -> bool:
        with self._lock:
            self._check_expired_locked()
            if not self._enabled or not self._pair_code or not provided:
                return False
            return secrets.compare_digest(provided.strip(), self._pair_code)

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
            folder = self.root / sid
            if not folder.is_dir() and sid == "d2l-zh":
                folder = self.root / "d2l"
            est_bytes = _estimate_dir_bytes(folder)
            result.append({
                "id": sid,
                "name": s.get("name") or sid,
                "description": s.get("description") or "",
                "kind": s.get("kind") or "web",
                "pageCount": len(pages),
                "estimatedBytes": est_bytes,
                "imported": (folder / "manifest.json").is_file() or len(pages) > 0,
            })
        return result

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
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Pair-Code, X-Filename")
                self.send_header("Access-Control-Expose-Headers", "Content-Disposition, Content-Length")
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
                with file_path.open("rb") as f:
                    for chunk in iter(lambda: f.read(STREAM_CHUNK_BYTES), b""):
                        self.wfile.write(chunk)

            def _require_auth(self) -> bool:
                code = self.headers.get("X-Pair-Code")
                if not manager.verify_pair_code(code):
                    self._send_json(401, {"error": "配对码无效或局域网快传已关闭"})
                    return False
                return True

            def do_OPTIONS(self) -> None:
                self.send_response(204)
                self._send_cors_headers()
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_GET(self) -> None:
                if not self._require_auth():
                    return
                path = self.path.partition("?")[0]

                if path == "/lan/ping":
                    dict_path = manager._find_dictionary_path()
                    sources = manager.list_sources_payload()
                    self._send_json(200, {
                        "ok": True,
                        "host": socket.gethostname(),
                        "sourceCount": len(sources),
                        "hasDictionary": dict_path is not None,
                        "dictionaryBytes": dict_path.stat().st_size if dict_path is not None else 0,
                        "latestApk": manager._public_apk_info(),
                    })
                    return

                if path == "/lan/sources":
                    self._send_json(200, {"sources": manager.list_sources_payload()})
                    return

                if path.startswith("/lan/sources/") and path.endswith("/zip"):
                    parts = [unquote(p) for p in path.strip("/").split("/")]
                    if len(parts) == 4 and parts[0] == "lan" and parts[1] == "sources" and parts[3] == "zip":
                        source_id = parts[2]
                        tmp_path: Path | None = None
                        try:
                            filename, zip_bytes = export_source_zip(manager.store, manager.chapters, source_id)
                            with tempfile.NamedTemporaryFile(prefix="lan-export-", suffix=".zip", delete=False) as tf:
                                tf.write(zip_bytes)
                                tmp_path = Path(tf.name)
                            self._stream_file(tmp_path, "application/zip", filename)
                        except KeyError as exc:
                            self._send_json(404, {"error": str(exc.args[0] if exc.args else "资料源不存在")})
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
