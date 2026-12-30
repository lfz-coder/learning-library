"""Convert an uploaded document into a reader snapshot using cross-platform engines.

The crawler handles websites; this module handles a single uploaded file. It
uses pure-Python / PyMuPDF converters (``server.doc_converter``), rewrites
inline and side-car images into the source's ``assets/`` folder and publishes
the same layout the crawler writes (``manifest.json``, ``pages/<pageId>.html``)
so the existing catalog, chapters and import polling APIs keep working unchanged.

Three ingest paths share that publisher:

* ``docx``/``pdf``/``epub`` -> ``html`` via ``DocumentConverter``;
* anything -> ``md`` keeps the Markdown as the chapter body source, publishes
  the rendered HTML snapshot and stores a ``personal-markdown`` wrapper row;
* ``html``/``htm`` -> ``html`` is parsed directly.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
from html import escape as escape_html
import json
import logging
import mimetypes
import queue
import re
import shutil
import tempfile
import threading
import time
import uuid
from dataclasses import replace
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, unquote, unquote_to_bytes, urlsplit

from bs4 import BeautifulSoup

from .article_assets import asset_attributes, rewrite_attributes
from .convert_formats import (
    MAX_UPLOAD_BYTES,
    SOURCES,
    extension_of,
    ingest_targets_for,
    is_source_ext,
)
from .doc_converter import (
    CONVERT_TIMEOUT,
    ChapterSpec,
    ConversionError,
    ConvertedDocument,
    DocumentConverter,
    convert_docx_chapters,
    convert_epub_chapters,
    markdown_to_html,
    split_markdown_chapters,
    strip_yaml_frontmatter,
    txt_to_html,
    txt_to_markdown,
)
from .document_analysis import analyse_layout
from .models import (
    UPLOAD_SOURCE_ORIGIN,
    ImportProgress,
    SourceConfig,
    infer_kind_for_filename,
    is_upload_source,
)
from .pdf_import import PdfImportError, PdfMarkdownResult, convert_pdf_to_markdown
from .snapshot_files import identifier, publish
from .task_store import TaskStore, utc_now
from .text_encoding import decode_text_bytes, detect_rich_html_hint, read_text_file

# Backward-compatible aliases kept for callers/tests importing FileeError / FileeConverter.
FileeError = ConversionError
FileeConverter = DocumentConverter

_DATA_URL = re.compile(r"^data:(?P<mime>[^,;]*)(?P<parameters>[^,]*),(?P<payload>.*)$", re.S)
_MIME_EXTENSIONS = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/gif": ".gif",
    "image/webp": ".webp", "image/svg+xml": ".svg", "image/bmp": ".bmp",
    "image/tiff": ".tif", "image/x-emf": ".emf", "image/x-wmf": ".wmf",
}
# Tags a reader snapshot must never contain; src/lib/catalog.ts drops them anyway.
_REMOVED_TAGS = "script, style, link, meta, base, title"
# Markdown extensions kept as-is when targeting Markdown.
_MARKDOWN_EXTENSIONS = ("md", "markdown")
# Extensions parsed directly when targeting HTML.
_HTML_EXTENSIONS = ("html", "htm")
_MD_IMAGE = re.compile(r"(?P<prefix>!\[[^\]]*\]\(\s*)(?P<dest><[^>]*>|[^\s)]+)"
                       r"(?P<suffix>(?:\s+\"[^\"]*\")?\s*\))")
_MD_HTML_SRC = re.compile(r"(?P<prefix><img[^>]*?\ssrc\s*=\s*[\"'])(?P<dest>[^\"']+)(?P<suffix>[\"'])")
_WIN_ILLEGAL_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WIN_RESERVED_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)


def _truncate_utf8_bytes(text: str, max_bytes: int) -> str:
    if max_bytes <= 0:
        return ""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    out: list[str] = []
    used = 0
    for ch in text:
        clen = len(ch.encode("utf-8"))
        if used + clen > max_bytes:
            break
        out.append(ch)
        used += clen
    return "".join(out)


def _safe_filename(name: str, *, max_length: int = 120, max_bytes: int = 180) -> str:
    """Sanitize an uploaded filename for safe staging and ``source/`` storage across Windows/POSIX.

    Enforces both a character cap and a UTF-8 byte cap (default 180 bytes, safely below
    POSIX ``NAME_MAX`` 255 bytes even for 3-4 byte CJK/emoji characters), and cleans
    trailing spaces/illegal characters from both stem and extension.
    """
    raw = Path(str(name or "").replace("\\", "/")).name
    cleaned = _WIN_ILLEGAL_CHARS.sub("_", raw).strip(" .")
    if not cleaned:
        cleaned = "file"
    parsed = Path(cleaned)
    raw_ext = parsed.suffix if parsed.suffix else ""
    ext = ""
    if raw_ext:
        ext_body = re.sub(r"[^A-Za-z0-9._-]", "_", raw_ext[1:]).strip(" .")
        ext_body = _truncate_utf8_bytes(ext_body, 19).strip(" .")
        ext = f".{ext_body}" if ext_body else ""
    stem = (parsed.stem if raw_ext else cleaned).strip(" .") or "file"
    first_part = stem.split(".", 1)[0].upper()
    if first_part in _WIN_RESERVED_NAMES or stem.upper() in _WIN_RESERVED_NAMES:
        stem = f"_{stem}"
    max_stem_chars = max(1, max_length - len(ext))
    max_stem_bytes = max(1, max_bytes - len(ext.encode("utf-8")))
    if len(stem) > max_stem_chars:
        stem = stem[:max_stem_chars]
    stem = _truncate_utf8_bytes(stem, max_stem_bytes).rstrip(" .") or "file"
    # Re-check Windows reserved name after truncation
    if stem.split(".", 1)[0].upper() in _WIN_RESERVED_NAMES or stem.upper() in _WIN_RESERVED_NAMES:
        stem = _truncate_utf8_bytes(f"_{stem}", max_stem_bytes).rstrip(" .") or "_file"
    return f"{stem}{ext}"


def _norm_chapter_title(title: str) -> str:
    return re.sub(r"\s+", " ", (title or "").strip()).lower()


def _match_replaced_page_ids(
    old_pages: list[tuple[str, str]],
    new_titles: list[str],
) -> list[str | None]:
    """Map new chapters to existing ``page_id``s by exact title first, then positional fallback."""
    if not old_pages or not new_titles:
        return [None] * len(new_titles)
    if len(old_pages) == 1 and len(new_titles) == 1:
        return [old_pages[0][0]]
    result: list[str | None] = [None] * len(new_titles)
    used_old_indices: set[int] = set()
    # Pass 1: exact normalized title match
    for new_idx, new_title in enumerate(new_titles):
        nt = _norm_chapter_title(new_title)
        if not nt:
            continue
        for old_idx, (old_id, old_title) in enumerate(old_pages):
            if old_idx in used_old_indices:
                continue
            if _norm_chapter_title(old_title) == nt:
                result[new_idx] = old_id
                used_old_indices.add(old_idx)
                break
    # Pass 2: positional fallback for remaining chapters
    for new_idx in range(len(new_titles)):
        if result[new_idx] is not None:
            continue
        if new_idx < len(old_pages) and new_idx not in used_old_indices:
            result[new_idx] = old_pages[new_idx][0]
            used_old_indices.add(new_idx)
    # Pass 3: pair any still-unmatched new slots with earliest unused old page IDs
    unused_old = [old_id for idx, (old_id, _) in enumerate(old_pages) if idx not in used_old_indices]
    unused_iter = iter(unused_old)
    for new_idx in range(len(new_titles)):
        if result[new_idx] is None:
            nxt = next(unused_iter, None)
            if nxt is None:
                break
            result[new_idx] = nxt
    return result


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


class AssetCollector:
    """Content-addressed copies of inline images and files shipped beside the HTML."""

    def __init__(self, folder: Path, store: TaskStore, task_id: str, source_id: str, filename: str,
                 resources: dict[str, bytes], *, staging: Path | None = None,
                 asset_url_prefix: str = "../", output_folder: Path | None = None):
        self.folder = folder
        self.output_folder = output_folder if output_folder is not None else folder
        self.store = store
        self.task_id = task_id
        self.source_id = source_id
        self.filename = filename
        self.resources = resources
        self.staging = Path(staging).resolve() if staging is not None else None
        self.asset_url_prefix = asset_url_prefix
        self._records: dict[str, dict[str, Any]] = {}
        self._staged_paths: dict[str, Path] = {}
        self._refs: list[str] = []
        self._reported_missing: set[str] = set()

    def _report_missing_once(self, value: str, message: str) -> None:
        key = (value or "").strip()[:200]
        if key in self._reported_missing:
            return
        self._reported_missing.add(key)
        self.store.add_diagnostic(self.task_id, "warning", "file_asset_missing", message, {"src": key})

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
                self._report_missing_once(value, f"本地图片缺失，已跳过：{value[:200]}")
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
                self._report_missing_once(value, f"本地图片缺失，已跳过：{value[:200]}")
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
            out_path = self.output_folder / relative
            publish(out_path, data)
            self._staged_paths[relative] = out_path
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
    """Write one or more converted chapters into ``<root>/<sourceId>/``."""

    def __init__(self, root: Path, store: TaskStore):
        self.root = root
        self.store = store

    def _prepare_source_preservation(
        self,
        stage_folder: Path,
        resources: dict[str, bytes],
        filename: str,
        default_page_id: str,
        layout: dict[str, Any],
    ) -> tuple[dict[str, Any], bytes | None, dict[str, Path]]:
        layout_source_name = next((key.split("/", 1)[1] for key in resources if key.startswith("__layout_source__/")), None)
        layout_source = resources.pop(f"__layout_source__/{layout_source_name}", None) if layout_source_name else None
        original_html_name = next((key.split("/", 1)[1] for key in resources if key.startswith("__original_html__/")), None)
        original_html_bytes = resources.pop(f"__original_html__/{original_html_name}", None) if original_html_name else None

        staged_rels: dict[str, Path] = {}
        saved_source_rel: str | None = None
        if layout_source is not None and layout_source_name:
            safe_source_name = _safe_filename(layout_source_name)
            source_rel = f"source/{safe_source_name}"
            out_path = stage_folder / source_rel
            publish(out_path, layout_source)
            staged_rels[source_rel] = out_path
            saved_source_rel = source_rel
            layout = {**layout, "layout_track": "preserved_source", "layout_source": source_rel}
        if original_html_bytes is not None:
            orig_ext = Path(original_html_name or filename).suffix.lower()
            if orig_ext not in (".html", ".htm"):
                orig_ext = ".html"
            if saved_source_rel and Path(saved_source_rel).suffix.lower() in (".html", ".htm"):
                orig_rel = saved_source_rel
            else:
                orig_rel = f"source/{default_page_id}{orig_ext}"
                out_path = stage_folder / orig_rel
                publish(out_path, original_html_bytes)
                staged_rels[orig_rel] = out_path
            orig_decoded = decode_text_bytes(original_html_bytes, is_html=True)
            layout = {
                **layout,
                "original_html": orig_rel,
                "has_original_html": True,
                "prefer_original_html": detect_rich_html_hint(orig_decoded),
            }
        return layout, original_html_bytes, staged_rels

    @staticmethod
    def _record_replace_history_if_needed(
        conn,
        source_id: str,
        page_id: str,
        *,
        new_body: str | None,
        now: str,
    ) -> None:
        existing = conn.execute(
            "SELECT title, body, revision FROM chapter_edits WHERE source_id=? AND id=?",
            (source_id, page_id),
        ).fetchone()
        if not existing:
            return
        old_body = existing["body"]
        if not isinstance(old_body, str) or not old_body.strip():
            return
        if new_body is not None and old_body == new_body:
            return
        conn.execute(
            """INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
               VALUES(?,?,?,?,?,?,?,?)""",
            (
                source_id,
                page_id,
                existing["title"] or "未命名章节",
                old_body,
                "replace_file",
                int(existing["revision"] or 1),
                len(old_body),
                now,
            ),
        )

    def publish(self, *, task_id: str, source: SourceConfig, filename: str, html: bytes | str,
                resources: dict[str, bytes] | None = None, attempt: int = 0,
                title: str | None = None, markdown: str | None = None,
                staging: Path | None = None, metadata: dict[str, Any] | None = None,
                preserve_page_id: str | None = None,
                on_db_commit: Callable[[Any, list[dict[str, Any]], set[str]], None] | None = None) -> dict[str, Any]:
        from .file_commit import file_commit
        from .portable import short_version_hash

        folder = self.root / source.id
        document = decode_text_bytes(html, is_html=True) if isinstance(html, bytes) else html
        resources = dict(resources or {})
        original_url = f"file:///{quote(filename)}"
        page_id = preserve_page_id or identifier(original_url)
        stem = Path(filename).stem or "document"
        layout = dict(metadata or analyse_layout(document, "html"))

        with tempfile.TemporaryDirectory(prefix="ll-doc-pub-") as pub_stage_dir:
            stage_folder = Path(pub_stage_dir).resolve()
            layout, original_html_bytes, staged_rels = self._prepare_source_preservation(
                stage_folder, resources, filename, page_id, layout,
            )

            soup = BeautifulSoup(document, "html.parser")
            for tag in soup.select(_REMOVED_TAGS):
                tag.decompose()
            body = soup.body if soup.body is not None else soup
            assets = AssetCollector(
                folder, self.store, task_id, source.id, filename, resources,
                staging=staging, output_folder=stage_folder,
            )
            rewrite_attributes(list(asset_attributes(body)), assets.localize)
            self._drop_unusable_images(
                body, folder, task_id,
                reported_missing=assets._reported_missing,
                extra_folders=(stage_folder,),
            )
            fragment = body.decode_contents().strip()
            if not fragment:
                if original_html_bytes is not None:
                    fragment = '<p class="rich-html-placeholder">该 HTML 页面主要包含自定义样式或交互脚本，请切换到「原版视图」查看完整效果。</p>'
                else:
                    raise ValueError("转换结果没有正文内容")
            encoded = fragment.encode("utf-8")
            checksum = hashlib.sha256(encoded).hexdigest()
            record = {
                "id": page_id, "source_id": source.id, "parent_id": None,
                "title": title or stem, "slug": stem, "order": 0, "page_type": "article",
                "original_url": original_url, "local_path": f"pages/{page_id}.html", "checksum": checksum,
                **layout,
            }
            version_path = f"versions/{page_id}/{short_version_hash(checksum)}.html"
            publish(stage_folder / version_path, encoded)
            publish(stage_folder / record["local_path"], encoded)
            staged_rels[version_path] = stage_folder / version_path
            staged_rels[record["local_path"]] = stage_folder / record["local_path"]
            body_markdown = assets.rewrite_markdown(markdown) if markdown is not None else None
            staged_rels.update(assets._staged_paths)

            manifest = {
                "sourceId": source.id, "sourceUrl": source.homepage, "importTaskId": task_id,
                "importAttempt": attempt, "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "pages": [record],
                "layout_preservation": {"track": layout.get("layout_track", "semantic"),
                                        "source": layout.get("layout_source")},
            }
            manifest_stage = stage_folder / "manifest.json"
            publish(manifest_stage, json.dumps(manifest, ensure_ascii=False, indent=2).encode())
            staged_rels["manifest.json"] = manifest_stage

            staged_files = [(path, f"{source.id}/{rel}") for rel, path in staged_rels.items()]
            md_page_ids = {page_id} if body_markdown is not None else set()
            with file_commit(self.store, self.root, staged_files):
                refs = assets.commit()
                self.store.save_page(task_id, source.id, record, version_path=version_path, asset_refs=refs)
                if body_markdown is not None:
                    self._save_markdown_body(source.id, record, body_markdown, fragment, record_history=bool(on_db_commit))
                if on_db_commit is not None:
                    with self.store.db() as conn:
                        on_db_commit(conn, [record], md_page_ids)

        self.store._notify_search("sync_chapter", source.id, record["id"])
        return record

    def publish_many(
        self,
        *,
        task_id: str,
        source: SourceConfig,
        filename: str,
        chapters: list[ChapterSpec],
        resources: dict[str, bytes] | None = None,
        attempt: int = 0,
        staging: Path | None = None,
        metadata: dict[str, Any] | None = None,
        preserve_page_ids: list[str | None] | None = None,
        on_db_commit: Callable[[Any, list[dict[str, Any]], set[str]], None] | None = None,
    ) -> list[dict[str, Any]]:
        """Atomically publish a multi-chapter document via ``file_commit`` with single-transaction DB writes."""
        if not chapters:
            raise ValueError("转换结果没有可发布的章节")
        if len(chapters) == 1:
            ch0 = chapters[0]
            preserve_pid = preserve_page_ids[0] if preserve_page_ids else None
            rec = self.publish(
                task_id=task_id,
                source=source,
                filename=filename,
                html=ch0.html,
                resources=resources,
                attempt=attempt,
                title=ch0.title,
                markdown=ch0.markdown,
                staging=staging,
                metadata=metadata,
                preserve_page_id=preserve_pid,
                on_db_commit=on_db_commit,
            )
            return [rec]

        from .file_commit import file_commit
        from .portable import short_version_hash

        folder = self.root / source.id
        resources = dict(resources or {})
        base_url = f"file:///{quote(filename)}"
        layout = dict(metadata or {"layout_track": "semantic"})
        first_hint = chapters[0].id_hint or "0"
        first_pid = (preserve_page_ids[0] if preserve_page_ids and preserve_page_ids[0] else None) or identifier(f"{base_url}#ch-0-{first_hint}")

        with tempfile.TemporaryDirectory(prefix="ll-doc-pubmany-") as pub_stage_dir:
            stage_folder = Path(pub_stage_dir).resolve()
            layout, _, staged_rels = self._prepare_source_preservation(
                stage_folder, resources, filename, first_pid, layout,
            )
            assets = AssetCollector(
                folder, self.store, task_id, source.id, filename, resources,
                staging=staging, output_folder=stage_folder,
            )

            records: list[dict[str, Any]] = []
            pending_saves: list[tuple[dict[str, Any], str, list[str], str | None, str]] = []
            seen_ids: set[str] = set()
            stem = Path(filename).stem or "document"

            for idx, ch in enumerate(chapters):
                raw_html = decode_text_bytes(ch.html, is_html=True) if isinstance(ch.html, bytes) else str(ch.html or "")
                soup = BeautifulSoup(raw_html, "html.parser")
                for tag in soup.select(_REMOVED_TAGS):
                    tag.decompose()
                body = soup.body if soup.body is not None else soup
                refs_before = len(assets._refs)
                rewrite_attributes(list(asset_attributes(body)), assets.localize)
                self._drop_unusable_images(
                    body, folder, task_id,
                    reported_missing=assets._reported_missing,
                    extra_folders=(stage_folder,),
                )
                fragment = body.decode_contents().strip()
                if not fragment:
                    continue

                encoded = fragment.encode("utf-8")
                checksum = hashlib.sha256(encoded).hexdigest()
                ch_url = f"{base_url}#ch-{idx}-{quote(ch.id_hint or str(idx))}"
                candidate_pid = preserve_page_ids[idx] if (preserve_page_ids and idx < len(preserve_page_ids)) else None
                page_id = candidate_pid if (candidate_pid and candidate_pid not in seen_ids) else identifier(ch_url)
                if page_id in seen_ids:
                    page_id = identifier(f"{ch_url}-{len(seen_ids)}")
                seen_ids.add(page_id)

                record: dict[str, Any] = {
                    "id": page_id,
                    "source_id": source.id,
                    "parent_id": ch.parent_id,
                    "title": (ch.title or f"{stem} ({idx + 1})").strip()[:120],
                    "slug": ch.slug or f"{stem}-{idx + 1}",
                    "order": idx,
                    "page_type": "article",
                    "original_url": ch_url,
                    "local_path": f"pages/{page_id}.html",
                    "checksum": checksum,
                    "layout_track": layout.get("layout_track", "semantic"),
                }
                if layout.get("layout_source") and idx == 0:
                    record["layout_source"] = layout["layout_source"]
                version_path = f"versions/{page_id}/{short_version_hash(checksum)}.html"
                publish(stage_folder / version_path, encoded)
                publish(stage_folder / record["local_path"], encoded)
                staged_rels[version_path] = stage_folder / version_path
                staged_rels[record["local_path"]] = stage_folder / record["local_path"]
                body_markdown = assets.rewrite_markdown(ch.markdown) if ch.markdown is not None else None
                ch_refs = list(assets._refs[refs_before:])
                records.append(record)
                pending_saves.append((record, version_path, ch_refs, body_markdown, fragment))

            if not records:
                raise ValueError("转换结果没有正文内容")

            staged_rels.update(assets._staged_paths)
            manifest = {
                "sourceId": source.id,
                "sourceUrl": source.homepage,
                "importTaskId": task_id,
                "importAttempt": attempt,
                "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "pages": records,
                "layout_preservation": {
                    "track": layout.get("layout_track", "semantic"),
                    "source": layout.get("layout_source"),
                },
            }
            manifest_stage = stage_folder / "manifest.json"
            publish(manifest_stage, json.dumps(manifest, ensure_ascii=False, indent=2).encode())
            staged_rels["manifest.json"] = manifest_stage

            staged_files = [(path, f"{source.id}/{rel}") for rel, path in staged_rels.items()]
            md_page_ids = {rec["id"] for rec, _, _, bmd, _ in pending_saves if bmd is not None}

            with file_commit(self.store, self.root, staged_files):
                all_refs = assets.commit()
                for idx, (record, version_path, ch_refs, body_markdown, fragment) in enumerate(pending_saves):
                    self.store.save_page(
                        task_id,
                        source.id,
                        record,
                        version_path=version_path,
                        asset_refs=ch_refs if ch_refs else (all_refs if idx == 0 else []),
                    )
                    if body_markdown is not None:
                        self._save_markdown_body(source.id, record, body_markdown, fragment, record_history=bool(on_db_commit))
                if on_db_commit is not None:
                    with self.store.db() as conn:
                        on_db_commit(conn, records, md_page_ids)

        self.store._notify_search("rebuild_source", source.id)
        return records

    def _drop_unusable_images(self, body, folder: Path, task_id: str,
                              *, reported_missing: set[str] | None = None,
                              extra_folders: tuple[Path, ...] = ()) -> None:
        """Filee emits an empty src for images it could not read; a broken image helps nobody."""
        seen = reported_missing if reported_missing is not None else set()
        check_folders = (*extra_folders, folder)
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
                if any((fld / "pages" / src).is_file() or (fld / relative).is_file() for fld in check_folders):
                    continue
            key = src[:200]
            if key not in seen:
                seen.add(key)
                self.store.add_diagnostic(task_id, "warning", "file_asset_missing",
                                          f"本地图片缺失，已跳过：{key}" if key else "图片没有可用的本地来源，已忽略",
                                          {"src": key})
            node.attrs.pop("src", None)

    def _save_markdown_body(self, source_id: str, record: dict[str, Any], markdown: str,
                            fragment: str, *, record_history: bool = False) -> None:
        """Keep the original Markdown editable; the reader still renders the snapshot."""
        body = markdown_wrapper(markdown, fragment)
        with self.store.lock, self.store.db() as conn:
            if record_history:
                self._record_replace_history_if_needed(
                    conn, source_id, record["id"], new_body=body, now=utc_now(),
                )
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

    def __init__(self, store: TaskStore, root: Path, imports, *,
                 uploads_dir: Path | None = None, converter_class=DocumentConverter):
        self.store = store
        self.root = root
        self.imports = imports
        self.publisher = DocumentPublisher(root, store)
        self.converter_class = converter_class
        self.uploads = Path(uploads_dir) if uploads_dir is not None else (store.path.parent / "uploads")
        self._work: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._active_sources: set[str] = set()
        self._worker: threading.Thread | None = None
        try:
            self.cleanup_stale_uploads()
        except Exception:
            logging.debug("Startup stale upload cleanup skipped", exc_info=True)

    def cleanup_stale_uploads(self, *, max_age_seconds: float = 24 * 3600.0) -> int:
        """Remove orphaned temporary upload/staging entries older than ``max_age_seconds``."""
        if not self.uploads.is_dir():
            return 0
        cutoff = time.time() - max(0.0, float(max_age_seconds))
        removed = 0
        for entry in list(self.uploads.iterdir()):
            try:
                if entry.is_symlink():
                    continue
                mtime = entry.stat().st_mtime
                if mtime > cutoff:
                    continue
                if entry.is_dir():
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    entry.unlink(missing_ok=True)
                removed += 1
            except OSError:
                continue
        return removed

    def _acquire_source_lock(self, source_id: str) -> None:
        from .import_queue import ImportConflict

        with self._lock:
            if source_id in self._active_sources:
                raise ImportConflict("该资料源正在导入或替换中，请等待完成后再试")
            if hasattr(self.imports, "acquire_source"):
                self.imports.acquire_source(source_id)
            self._active_sources.add(source_id)

    def _release_source_lock(self, source_id: str) -> None:
        with self._lock:
            self._active_sources.discard(source_id)
            if hasattr(self.imports, "release_source"):
                self.imports.release_source(source_id)

    def _validate_replace_source(self, raw_replace: Any) -> dict[str, Any] | None:
        if raw_replace is None:
            return None
        if not isinstance(raw_replace, str):
            raise ValueError("replaceSourceId 应为文本")
        replace_id = raw_replace.strip()
        if not replace_id:
            return None
        existing = self.store.get_source(replace_id)
        if not existing or self.store.is_archived(replace_id):
            raise LookupError("要替换的资料源不存在或已移入回收站")
        if not is_upload_source(existing):
            raise ValueError("仅本地文件导入的资料源支持重新上传替换")
        return existing

    def submit(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("请求体必须是 JSON 对象")
        filename = self._filename(payload.get("filename"))
        ext = extension_of(filename)
        target = self._target(payload.get("target"), ext)
        raw_replace = payload.get("replaceSourceId") if "replaceSourceId" in payload else payload.get("replace_source_id")
        existing_replace = self._validate_replace_source(raw_replace)
        replace_source_id = str(existing_replace["id"]) if existing_replace is not None else None
        data = self._decode(payload.get("data"))
        if not data:
            raise ValueError("文件内容为空")
        if len(data) > MAX_UPLOAD_BYTES:
            raise ValueError(f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限")
        staged = self._stage(filename, data)

        # Single-source offline ZIP is validated & committed atomically up-front so
        # Zip Slip / symlink / Zip Bomb errors return HTTP 400 immediately without ghost sources.
        if ext == "zip":
            from .backup import import_single_source_zip

            locked_sid: str | None = None
            try:
                if replace_source_id:
                    self._acquire_source_lock(replace_source_id)
                    locked_sid = replace_source_id
                summary_zip = import_single_source_zip(
                    self.store,
                    self.root,
                    staged,
                    filename=filename,
                    preserve_source_id=False,
                    replace_source_id=replace_source_id,
                    on_mutation=getattr(self.imports, "on_mutation", None),
                )
            finally:
                if locked_sid is not None:
                    self._release_source_lock(locked_sid)
                self._discard(staged)
            imported_sid = str(summary_zip["sourceId"])
            stored_src = self.store.get_source(imported_sid) or {
                "id": imported_sid,
                "name": str(summary_zip.get("sourceName") or Path(filename).stem),
                "homepage": "",
                "kind": "docs",
                "sourceOrigin": UPLOAD_SOURCE_ORIGIN,
            }
            now = utc_now()
            task = ImportProgress(
                f"task-{uuid.uuid4()}",
                imported_sid,
                status="succeeded",
                progress=100,
                message="离线资料包导入完成",
                started_at=now,
                finished_at=now,
                source=stored_src,
                is_replace=bool(replace_source_id),
            )
            return self.imports.track(task)

        locked_source_id: str | None = None
        try:
            if existing_replace is not None:
                source = SourceConfig.from_dict({**existing_replace, "sourceOrigin": UPLOAD_SOURCE_ORIGIN})
                self._acquire_source_lock(source.id)
                locked_source_id = source.id
                task = ImportProgress(
                    f"task-{uuid.uuid4()}",
                    source.id,
                    status="queued",
                    message="等待重新上传并替换文件",
                    source=source.as_dict(),
                    is_replace=True,
                )
                summary = self.imports.track(task)
            else:
                source = SourceConfig(
                    f"source-{uuid.uuid4()}",
                    self._name(payload.get("name"), filename),
                    "",
                    description=f"上传文件导入：{filename}",
                    kind=infer_kind_for_filename(filename),
                    sourceOrigin=UPLOAD_SOURCE_ORIGIN,
                )
                self._acquire_source_lock(source.id)
                locked_source_id = source.id
                task = ImportProgress(f"task-{uuid.uuid4()}", source.id, status="queued",
                                      message="等待转换文件", source=source.as_dict())
                self.store.save_source(source)
                summary = self.imports.track(task)
        except Exception:
            if locked_source_id is not None:
                self._release_source_lock(locked_source_id)
            self._discard(staged)
            raise
        self._ensure_worker()
        self._work.put((task, filename, staged, target, replace_source_id))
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
        if ext == "zip":
            raise ValueError("离线资料包 ZIP 请通过资料源导入或备份恢复入口导入")
        if payload.get("target") is not None:
            target = self._target(payload.get("target"), ext)
        else:
            target = "md" if ext in ("md", "markdown", "txt", "docx", "pdf") else "html"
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
            if ext == "drawio":
                from .asset_upload import save_diagram_pair
                from .mcp_server import build_drawio_figure_html

                xml_text = read_text_file(staged, is_html=False)
                chapter_title = (
                    explicit_title.strip()
                    if isinstance(explicit_title, str) and explicit_title.strip()
                    else (Path(filename).stem.strip() or "draw.io 架构图")
                )
                saved = save_diagram_pair(
                    self.store,
                    self.root,
                    source_id,
                    xml=xml_text,
                    title=chapter_title,
                )
                fig_html = build_drawio_figure_html(
                    diagram_id=saved["diagramId"],
                    title=saved["title"],
                    src=saved["drawioUrl"],
                    svg=saved["svgUrl"],
                    pages=saved["pages"],
                    page_svgs=saved["pageSvgs"],
                    page_names=saved["pageNames"],
                    page_ids=saved["pageIds"],
                    needs_render=saved["needsClientRender"],
                )
                chapter_body = f"<main><h1>{escape_html(chapter_title)}</h1>{fig_html}</main>"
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
                    "format": "html",
                    "assetCount": 2,
                }

            raw_md_fm_title: str | None = None
            if ext in _MARKDOWN_EXTENSIONS:
                raw_md_fm_title = strip_yaml_frontmatter(read_text_file(staged, is_html=False))[0].get("title") or None
            document, markdown, md_staging, warnings = self._convert_chapter_document(filename, staged, ext, target, source_id=source_id)
            raw_html = decode_text_bytes(document.html, is_html=True) if isinstance(document.html, bytes) else str(document.html)
            soup = BeautifulSoup(raw_html, "html.parser")
            chapter_title = self._extract_chapter_title(
                explicit_title or raw_md_fm_title,
                filename,
                markdown=markdown,
                soup=soup,
            )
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
            self.publisher._drop_unusable_images(body, folder, import_id, reported_missing=assets._reported_missing)
            fragment = body.decode_contents().strip()
            if not fragment:
                if ext in _HTML_EXTENSIONS:
                    fragment = '<p class="rich-html-placeholder">该 HTML 页面主要包含自定义样式或交互脚本，请切换到「原版视图」查看完整效果。</p>'
                else:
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
            if ext in _HTML_EXTENSIONS:
                publish(folder / "source" / f"{created['id']}.html", data)
            resp: dict[str, Any] = {
                "pageId": created["id"],
                "id": created["id"],
                "sourceId": source_id,
                "title": chapter_title,
                "parentId": parent_id,
                "format": "md" if body_markdown is not None else "html",
                "assetCount": len(refs),
            }
            if warnings:
                resp["warnings"] = warnings
            return resp
        finally:
            if md_staging is not None:
                shutil.rmtree(md_staging, ignore_errors=True)
            self._discard(staged)

    def _materialize_drawio_in_markdown(self, source_id: str, markdown: str) -> tuple[str, str]:
        """Materialize ```drawio fences to :::drawio directives (for stored Markdown)
        and expand :::drawio directives to raw <figure class="rich-drawio"> HTML (for HTML rendering).
        """
        if not markdown or "drawio" not in markdown.lower():
            return markdown, markdown
        from .asset_upload import save_diagram_pair
        from .mcp_server import (
            _parse_drawio_directive_attrs,
            _render_drawio_directive,
            build_drawio_markdown_snippet,
        )

        normalized = markdown.replace("\r\n", "\n").replace("\r", "\n")
        raw_lines = normalized.split("\n")
        open_fence_re = re.compile(r"^[ \t]*(```|~~~)[ \t]*drawio(?:[ \t]+(.*))?$", re.IGNORECASE)
        close_fence_re = re.compile(r"^[ \t]*(```|~~~)[ \t]*$")

        stored_lines: list[str] = []
        li = 0
        while li < len(raw_lines):
            m = open_fence_re.match(raw_lines[li])
            if m:
                meta_tail = (m.group(2) or "").strip()
                body_lines: list[str] = []
                li += 1
                while li < len(raw_lines) and not close_fence_re.match(raw_lines[li]):
                    body_lines.append(raw_lines[li])
                    li += 1
                if li < len(raw_lines) and close_fence_re.match(raw_lines[li]):
                    li += 1
                raw_xml = "\n".join(body_lines).strip()
                fence_attrs = _parse_drawio_directive_attrs(meta_tail)
                title_hint = fence_attrs.get("title") or (meta_tail if meta_tail and "=" not in meta_tail else "") or "draw.io 架构图"
                diagram_id_hint = fence_attrs.get("id") or fence_attrs.get("diagramId") or None
                saved = save_diagram_pair(
                    self.store,
                    self.root,
                    source_id,
                    xml=raw_xml,
                    title=title_hint,
                    diagram_id=diagram_id_hint,
                )
                stored_lines.append(build_drawio_markdown_snippet(saved))
                continue
            stored_lines.append(raw_lines[li])
            li += 1

        stored_md = "\n".join(stored_lines)

        # Expand :::drawio{...}::: into raw <figure class="rich-drawio"> HTML for mistune/pandoc stage
        drawio_single_re = re.compile(r"^[ \t]*:::drawio\{([^}]*)\}:::[ \t]*$")
        drawio_open_re = re.compile(r"^[ \t]*:::drawio\{([^}]*)\}[ \t]*$")
        drawio_close_re = re.compile(r"^[ \t]*:::[ \t]*$")
        render_lines: list[str] = []
        s_lines = stored_md.split("\n")
        si = 0
        while si < len(s_lines):
            sm = drawio_single_re.match(s_lines[si])
            if sm:
                render_lines.append(_render_drawio_directive(sm.group(1), []))
                si += 1
                continue
            om = drawio_open_re.match(s_lines[si])
            if om:
                attr_str = om.group(1)
                inner: list[str] = []
                si += 1
                while si < len(s_lines) and not drawio_close_re.match(s_lines[si]):
                    inner.append(s_lines[si])
                    si += 1
                if si < len(s_lines) and drawio_close_re.match(s_lines[si]):
                    si += 1
                render_lines.append(_render_drawio_directive(attr_str, inner))
                continue
            render_lines.append(s_lines[si])
            si += 1

        return stored_md, "\n".join(render_lines)

    def _convert_chapter_document(self, filename: str, staged: Path, ext: str, target: str,
                                  *, source_id: str | None = None
                                  ) -> tuple[ConvertedDocument, str | None, Path | None, list[str]]:
        if ext in _HTML_EXTENSIONS and target == "html":
            return ConvertedDocument(staged.read_bytes(), {}, {}), None, None, []
        if ext == "txt":
            raw_text = read_text_file(staged, is_html=False)
            if not raw_text.strip():
                raise ValueError("转换结果没有正文内容")
            if target == "md":
                md_text = txt_to_markdown(raw_text)
                rendered, staging = self._render_markdown_stage(filename, md_text, {})
                return rendered, md_text, staging, []
            html_out = txt_to_html(raw_text).encode("utf-8")
            return ConvertedDocument(html_out, {}, {}), None, None, []
        if target == "md":
            warnings: list[str] = []
            if ext in _MARKDOWN_EXTENSIONS:
                raw_md = read_text_file(staged, is_html=False)
                fm_meta, markdown = strip_yaml_frontmatter(raw_md)
                resources: dict[str, bytes] = {}
                if fm_meta.get("title") and not re.match(r"^\s*#\s+", markdown):
                    # Preserve frontmatter title for chapter title extraction via metadata
                    pass
            else:
                pdf_result = self._try_convert_pdf_markdown(staged, warnings_out=warnings) if ext == "pdf" else None
                if pdf_result is not None:
                    markdown, resources = pdf_result.markdown, pdf_result.resources
                else:
                    converted = self.converter_class().convert(staged, "md")
                    markdown = decode_text_bytes(converted.html, is_html=False)
                    resources = converted.resources
            if not markdown.strip():
                raise ValueError("转换结果没有正文内容")
            render_md = markdown
            if source_id and ext in _MARKDOWN_EXTENSIONS:
                markdown, render_md = self._materialize_drawio_in_markdown(source_id, markdown)
            rendered, staging = self._render_markdown_stage(filename, render_md, resources)
            return rendered, markdown, staging, warnings
        if ext == "pdf":
            warnings = []
            pdf_result = self._try_convert_pdf_markdown(staged, warnings_out=warnings)
            if pdf_result is not None:
                rendered, staging = self._render_markdown_stage(filename, pdf_result.markdown, pdf_result.resources)
                return rendered, None, staging, warnings
        return self.converter_class().convert(staged, target), None, None, []

    def _try_convert_pdf_markdown(
        self,
        staged: Path,
        *,
        on_progress: Callable[[float], None] | None = None,
        task_id: str | None = None,
        warnings_out: list[str] | None = None,
    ) -> PdfMarkdownResult | None:
        try:
            result = convert_pdf_to_markdown(staged, on_progress=on_progress)
        except PdfImportError as exc:
            logging.warning("PyMuPDF PDF 转换失败：%s", exc)
            raise ConversionError(f"PDF 转换失败：{exc}") from exc
        warnings = result.metadata.get("warnings") if isinstance(result.metadata, dict) else None
        if isinstance(warnings, list):
            for warning in warnings:
                if isinstance(warning, str) and warning.strip():
                    cleaned_warn = warning.strip()
                    if warnings_out is not None:
                        warnings_out.append(cleaned_warn)
                    if task_id:
                        self.store.add_diagnostic(
                            task_id,
                            "warning",
                            "pdf_scanned_truncated",
                            cleaned_warn,
                            {
                                "pageCount": result.metadata.get("page_count"),
                                "renderedPages": result.metadata.get("rendered_pages"),
                            },
                        )
        if not result.markdown.strip():
            raise ConversionError("PDF 文档没有可提取的正文内容")
        return result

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
            safe_stem = Path(_safe_filename(filename)).stem or "document"
            source = staging / f"{safe_stem}.md"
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
            from .doc_converter import _update_markdown_fence_state

            fence_char: str | None = None
            fence_len = 0
            non_empty_lines = 0
            seen_body_chars = 0
            early_h2: str | None = None
            for raw_line in markdown.replace("\r\n", "\n").splitlines():
                fence_char, fence_len, toggled = _update_markdown_fence_state(raw_line, fence_char, fence_len)
                if fence_char is not None or toggled:
                    continue
                line = raw_line.strip()
                if not line:
                    continue
                non_empty_lines += 1
                if non_empty_lines > 25 or seen_body_chars > 600:
                    break
                h1_match = re.match(r"^ {0,3}#\s+(.+?)(?:\s+#+)?[ \t]*$", raw_line)
                if h1_match:
                    cleaned = re.sub(r"[`*_~]+", "", h1_match.group(1)).strip()
                    if cleaned:
                        return cleaned[:120]
                if early_h2 is None and non_empty_lines <= 6 and seen_body_chars <= 120:
                    h2_match = re.match(r"^ {0,3}##\s+(.+?)(?:\s+#+)?[ \t]*$", raw_line)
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
        target = folder / _safe_filename(filename)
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
            item = self._work.get()
            if len(item) == 5:
                task, filename, staged, target, replace_source_id = item
            else:
                task, filename, staged, target = item
                replace_source_id = None
            try:
                self._convert(task, filename, staged, target, replace_source_id=replace_source_id)
            except Exception as exc:  # A failed conversion must still finish the task.
                logging.exception("File import %s failed", task.task_id)
                try:
                    self._fail(task, str(exc) or type(exc).__name__, is_replace=bool(replace_source_id))
                except Exception:
                    logging.exception("Could not record the failed file import %s", task.task_id)
            finally:
                self._release_source_lock(task.source_id)
                self._discard(staged)
                self._work.task_done()

    def _existing_source_page_state(self, source_id: str) -> tuple[list[tuple[str, str]], set[str], set[str]]:
        """Capture existing ``(page_id, title)`` pairs, page relative paths, and ``source/`` files before replacement."""
        folder = self.root / source_id
        old_pages: list[tuple[str, str]] = []
        old_page_files: set[str] = set()
        old_source_files: set[str] = set()
        manifest_path = folder / "manifest.json"
        if manifest_path.is_file():
            try:
                m_data = json.loads(manifest_path.read_text(encoding="utf-8"))
                for p in m_data.get("pages") or []:
                    if isinstance(p, dict) and p.get("id"):
                        old_pages.append((str(p["id"]), str(p.get("title") or "")))
                        lp = p.get("local_path") or p.get("localPath")
                        if isinstance(lp, str) and lp:
                            old_page_files.add(lp)
            except (OSError, ValueError):
                pass
        if not old_pages:
            with self.store.db() as conn:
                for row in conn.execute(
                    "SELECT id, title, local_path FROM imported_pages WHERE source_id=? ORDER BY catalog_order IS NULL, catalog_order, rowid",
                    (source_id,),
                ):
                    old_pages.append((str(row["id"]), str(row["title"] or "")))
                    if row["local_path"]:
                        old_page_files.add(str(row["local_path"]))
        src_dir = folder / "source"
        if src_dir.is_dir():
            for fp in src_dir.iterdir():
                if fp.is_file():
                    old_source_files.add(f"source/{fp.name}")
        return old_pages, old_page_files, old_source_files

    def _cleanup_replaced_source_db(
        self,
        conn,
        source_id: str,
        filename: str,
        old_page_ids: list[str],
        new_records: list[dict[str, Any]],
        markdown_page_ids: set[str],
    ) -> None:
        """Atomically clean stale ``imported_pages`` / ``chapter_edits`` inside the commit transaction.

        Saves ``origin='replace_file'`` snapshots into ``chapter_edit_history`` before removing any
        user-modified ``chapter_edits`` row, and decides per chapter whether to clear overrides.
        Never touches ``notes``, ``reading_states``, ``review_schedules``, ``vocabulary``,
        or the source's ``group_id`` / ``pinned`` / ``created_at`` metadata.
        """
        new_ids = {str(r["id"]) for r in new_records}
        now = utc_now()
        stale_ids = [pid for pid in old_page_ids if pid not in new_ids]
        for pid in stale_ids:
            DocumentPublisher._record_replace_history_if_needed(conn, source_id, pid, new_body=None, now=now)
            conn.execute("DELETE FROM imported_pages WHERE source_id=? AND id=?", (source_id, pid))
            conn.execute("DELETE FROM chapter_edits WHERE source_id=? AND id=?", (source_id, pid))
        # Per-chapter decision: if a replaced chapter has no new Markdown body, clear stale chapter_edits
        # (after archiving a replace_file history snapshot) so the fresh HTML snapshot renders immediately.
        for pid in new_ids:
            if pid in old_page_ids and pid not in markdown_page_ids:
                DocumentPublisher._record_replace_history_if_needed(conn, source_id, pid, new_body=None, now=now)
                conn.execute("DELETE FROM chapter_edits WHERE source_id=? AND id=?", (source_id, pid))
        row = conn.execute("SELECT payload FROM sources WHERE id=?", (source_id,)).fetchone()
        if row:
            try:
                payload_dict = json.loads(row["payload"])
                if isinstance(payload_dict, dict):
                    payload_dict["description"] = f"上传文件导入：{filename}"
                    payload_dict["sourceOrigin"] = UPLOAD_SOURCE_ORIGIN
                    payload_dict["updatedAt"] = now
                    conn.execute(
                        "UPDATE sources SET payload=?, updated_at=? WHERE id=?",
                        (json.dumps(payload_dict, ensure_ascii=False), now, source_id),
                    )
            except (ValueError, TypeError):
                pass

    def _cleanup_replaced_source_files(
        self,
        source_id: str,
        old_page_files: set[str],
        old_source_files: set[str],
        new_records: list[dict[str, Any]],
    ) -> None:
        new_page_files = {str(r.get("local_path") or "") for r in new_records if r.get("local_path")}
        new_source_files = {
            str(r[k]) for r in new_records for k in ("layout_source", "original_html") if isinstance(r.get(k), str) and r.get(k)
        }
        folder = self.root / source_id
        for rel in old_page_files - new_page_files:
            try:
                cand = (folder / rel).resolve()
                if cand.is_relative_to(folder.resolve()) and cand.is_file():
                    cand.unlink(missing_ok=True)
            except OSError:
                pass
        for rel in old_source_files - new_source_files:
            try:
                cand = (folder / rel).resolve()
                if cand.is_relative_to(folder.resolve()) and cand.is_file():
                    cand.unlink(missing_ok=True)
            except OSError:
                pass
        self.store._notify_search("rebuild_source", source_id)

    def _convert(
        self,
        task: ImportProgress,
        filename: str,
        staged: Path,
        target: str,
        *,
        replace_source_id: str | None = None,
    ) -> None:
        is_replace = bool(replace_source_id)
        self._update(task, status="running", message="正在转换文件…", progress=10)
        staging: Path | None = None
        try:
            document, markdown, staging = self._document(task, filename, staged, target)
        except FileeError as exc:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)
            self._fail(task, str(exc), code="filee_failed", is_replace=is_replace)
            return
        except Exception as exc:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)
            self._fail(task, str(exc) or type(exc).__name__, is_replace=is_replace)
            return
        try:
            safe_name = _safe_filename(filename)
            # Complex imports retain the uploaded source for layout-preserving export.
            if document.metadata.get("layout_complexity") == "complex":
                document.resources[f"__layout_source__/{safe_name}"] = staged.read_bytes()
                document = replace(
                    document,
                    metadata={**document.metadata, "layout_track": "preserved_source",
                              "layout_source_name": safe_name},
                )
            # Always retain original HTML upload for safe sandbox dual-view rendering.
            if extension_of(filename) in _HTML_EXTENSIONS:
                document.resources[f"__original_html__/{safe_name}"] = staged.read_bytes()
            self._update(task, message="正在写入内容…", progress=60)
            source = SourceConfig.from_dict(task.source)
            old_pages: list[tuple[str, str]] = []
            old_page_ids: list[str] = []
            old_page_files: set[str] = set()
            old_source_files: set[str] = set()
            if is_replace:
                old_pages, old_page_files, old_source_files = self._existing_source_page_state(source.id)
                old_page_ids = [pid for pid, _ in old_pages]

            on_db_commit = (
                (lambda conn, new_recs, md_ids: self._cleanup_replaced_source_db(
                    conn, source.id, filename, old_page_ids, new_recs, md_ids,
                ))
                if is_replace
                else None
            )

            chapters = document.chapters
            if chapters and len(chapters) >= 2:
                preserve_ids = (
                    _match_replaced_page_ids(old_pages, [ch.title for ch in chapters])
                    if is_replace
                    else None
                )
                published_records = self.publisher.publish_many(
                    task_id=task.task_id,
                    source=source,
                    filename=filename,
                    chapters=chapters,
                    resources=document.resources,
                    attempt=task.attempt,
                    staging=staging,
                    metadata=document.metadata,
                    preserve_page_ids=preserve_ids,
                    on_db_commit=on_db_commit,
                )
            else:
                default_title = (
                    (chapters[0].title if chapters else None)
                    or str(document.metadata.get("frontmatter_title") or "").strip()
                    or Path(filename).stem
                )
                preserve_pid = (
                    _match_replaced_page_ids(old_pages, [default_title])[0]
                    if is_replace
                    else None
                )
                rec = self.publisher.publish(
                    task_id=task.task_id,
                    source=source,
                    filename=filename,
                    html=document.html,
                    resources=document.resources,
                    attempt=task.attempt,
                    title=default_title,
                    markdown=markdown,
                    staging=staging,
                    metadata=document.metadata,
                    preserve_page_id=preserve_pid,
                    on_db_commit=on_db_commit,
                )
                published_records = [rec]

            if is_replace:
                self._cleanup_replaced_source_files(
                    source.id,
                    old_page_files,
                    old_source_files,
                    published_records,
                )
            self._update(task, message="正在写入内容…", progress=95)
        finally:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)
        self._update(task, status="succeeded", message="导入完成", progress=100)

    def _document(self, task: ImportProgress, filename: str, staged: Path, target: str
                  ) -> tuple[ConvertedDocument, str | None, Path | None]:
        ext = extension_of(filename)
        if ext == "drawio":
            from .asset_upload import save_diagram_pair
            from .mcp_server import build_drawio_figure_html

            xml_text = read_text_file(staged, is_html=False)
            title = Path(filename).stem.strip() or "draw.io 架构图"
            saved = save_diagram_pair(
                self.store,
                self.root,
                task.source_id,
                xml=xml_text,
                title=title,
            )
            fig_html = build_drawio_figure_html(
                diagram_id=saved["diagramId"],
                title=saved["title"],
                src=saved["drawioUrl"],
                svg=saved["svgUrl"],
                pages=saved["pages"],
                page_svgs=saved["pageSvgs"],
                page_names=saved["pageNames"],
                page_ids=saved["pageIds"],
                needs_render=saved["needsClientRender"],
            )
            html_bytes = f"<html><body><main><h1>{escape_html(title)}</h1>{fig_html}</main></body></html>".encode("utf-8")
            return ConvertedDocument(html_bytes, {}, {}), None, None
        if ext == "txt":
            raw_text = read_text_file(staged, is_html=False)
            if not raw_text.strip():
                raise ValueError("TXT 文件没有可提取的正文内容")
            if target == "md":
                md_text = txt_to_markdown(raw_text)
                html_bytes = txt_to_html(raw_text).encode("utf-8")
                return ConvertedDocument(html_bytes, {}, analyse_layout(raw_text, "txt")), md_text, None
            html_bytes = txt_to_html(raw_text).encode("utf-8")
            return ConvertedDocument(html_bytes, {}, analyse_layout(raw_text, "txt")), None, None
        if ext in _HTML_EXTENSIONS and target == "html":
            # html -> html has no engine, so the upload is parsed directly with encoding detection.
            raw_bytes = staged.read_bytes()
            decoded_text = decode_text_bytes(raw_bytes, is_html=True)
            return ConvertedDocument(decoded_text.encode("utf-8"), {}, analyse_layout(decoded_text, ext)), None, None
        if target == "md":
            return self._markdown_document(task, filename, staged, ext)
        if ext == "pdf":
            pdf_result = self._try_convert_pdf_markdown(
                staged, on_progress=self._reporter(task), task_id=task.task_id
            )
            if pdf_result is not None:
                return self._build_pdf_converted_document(
                    filename, staged, pdf_result, keep_markdown=False, task=task,
                )
        if ext == "epub" and self.converter_class is DocumentConverter:
            report = self._reporter(task)
            report(0.2)
            chapters, resources = convert_epub_chapters(staged, "html")
            report(0.8)
            combined_html = "\n".join(
                ch.html if isinstance(ch.html, str) else ch.html.decode("utf-8", "replace")
                for ch in chapters
            ).encode("utf-8")
            report(1.0)
            return (
                ConvertedDocument(
                    combined_html,
                    resources,
                    analyse_layout(staged, ext),
                    chapters=chapters if len(chapters) >= 2 else None,
                ),
                None,
                None,
            )
        if ext == "docx" and self.converter_class is DocumentConverter:
            report = self._reporter(task)
            report(0.2)
            chapters, resources = convert_docx_chapters(staged, "html")
            report(0.8)
            combined_html = "\n".join(
                ch.html if isinstance(ch.html, str) else ch.html.decode("utf-8", "replace")
                for ch in chapters
            ).encode("utf-8")
            report(1.0)
            return (
                ConvertedDocument(
                    combined_html,
                    resources,
                    analyse_layout(staged, ext),
                    chapters=chapters if len(chapters) >= 2 else None,
                ),
                None,
                None,
            )
        if ext in _MARKDOWN_EXTENSIONS and self.converter_class is DocumentConverter:
            return self._build_markdown_converted_document(
                task, filename, staged, keep_markdown=False,
            )
        document = self.converter_class().convert_with_progress(
            staged, target, on_progress=self._reporter(task))
        return document, None, None

    def _build_pdf_converted_document(
        self,
        filename: str,
        staged: Path,
        pdf_result: PdfMarkdownResult,
        *,
        keep_markdown: bool,
        task: ImportProgress,
    ) -> tuple[ConvertedDocument, str | None, Path | None]:
        meta = {**analyse_layout(staged, "pdf"), **pdf_result.metadata}
        if pdf_result.chapters and len(pdf_result.chapters) >= 2:
            chapter_specs: list[ChapterSpec] = []
            for idx, (ch_title, ch_md) in enumerate(pdf_result.chapters):
                ch_html = markdown_to_html(ch_md)
                chapter_specs.append(
                    ChapterSpec(
                        title=ch_title,
                        html=ch_html,
                        markdown=ch_md if keep_markdown else None,
                        order=idx,
                        id_hint=f"pdf-{idx}",
                    )
                )
            combined_html = markdown_to_html(pdf_result.markdown).encode("utf-8")
            return (
                ConvertedDocument(
                    combined_html,
                    dict(pdf_result.resources),
                    meta,
                    chapters=chapter_specs,
                ),
                pdf_result.markdown if keep_markdown else None,
                None,
            )
        rendered, staging = self._render_markdown_stage(
            filename, pdf_result.markdown, pdf_result.resources, staged=staged, ext="pdf", task=task,
        )
        rendered = replace(rendered, metadata={**rendered.metadata, **pdf_result.metadata})
        return rendered, (pdf_result.markdown if keep_markdown else None), staging

    def _build_markdown_converted_document(
        self,
        task: ImportProgress,
        filename: str,
        staged: Path,
        *,
        keep_markdown: bool,
    ) -> tuple[ConvertedDocument, str | None, Path | None]:
        raw_md = read_text_file(staged, is_html=False)
        fm_meta, body_md = strip_yaml_frontmatter(raw_md)
        if not body_md.strip():
            raise ValueError("转换结果没有正文内容")
        doc_title, chapters = split_markdown_chapters(raw_md, Path(filename).stem or "document")
        meta = analyse_layout(staged, extension_of(filename))
        if fm_meta.get("title"):
            meta = {**meta, "frontmatter_title": fm_meta["title"]}

        if len(chapters) >= 2:
            built_chapters: list[ChapterSpec] = []
            for idx, ch in enumerate(chapters):
                stored_ch_md, render_ch_md = self._materialize_drawio_in_markdown(task.source_id, ch.markdown or "")
                ch_html = markdown_to_html(render_ch_md)
                built_chapters.append(
                    ChapterSpec(
                        title=ch.title,
                        html=ch_html,
                        markdown=stored_ch_md if keep_markdown else None,
                        order=idx,
                        id_hint=ch.id_hint or f"md-{idx}",
                    )
                )
            combined_html = "\n".join(str(c.html) for c in built_chapters).encode("utf-8")
            return (
                ConvertedDocument(combined_html, {}, meta, chapters=built_chapters),
                body_md if keep_markdown else None,
                None,
            )

        stored_md, render_md = self._materialize_drawio_in_markdown(task.source_id, body_md)
        rendered, staging = self._render_markdown_stage(
            filename, render_md, {}, staged=staged, ext=extension_of(filename), task=task,
        )
        if fm_meta.get("title"):
            rendered = replace(rendered, metadata={**rendered.metadata, "frontmatter_title": fm_meta["title"]})
        return rendered, (stored_md if keep_markdown else None), staging

    def _markdown_document(self, task: ImportProgress, filename: str, staged: Path, ext: str
                           ) -> tuple[ConvertedDocument, str | None, Path | None]:
        if ext in _MARKDOWN_EXTENSIONS:
            if self.converter_class is DocumentConverter:
                return self._build_markdown_converted_document(task, filename, staged, keep_markdown=True)
            raw_md = read_text_file(staged, is_html=False)
            fm_meta, markdown = strip_yaml_frontmatter(raw_md)
            stored_md, render_md = self._materialize_drawio_in_markdown(task.source_id, markdown)
            rendered, staging = self._render_markdown_stage(
                filename, render_md, {}, staged=staged, ext=ext, task=task,
            )
            if fm_meta.get("title"):
                rendered = replace(rendered, metadata={**rendered.metadata, "frontmatter_title": fm_meta["title"]})
            return rendered, stored_md, staging
        if ext == "pdf":
            pdf_result = self._try_convert_pdf_markdown(
                staged, on_progress=self._reporter(task), task_id=task.task_id
            )
            if pdf_result is not None:
                return self._build_pdf_converted_document(
                    filename, staged, pdf_result, keep_markdown=True, task=task,
                )
        if ext == "epub" and self.converter_class is DocumentConverter:
            report = self._reporter(task)
            report(0.2)
            chapters, resources = convert_epub_chapters(staged, "md")
            report(0.8)
            if len(chapters) >= 2:
                report(1.0)
                combined_html = "\n".join(str(ch.html) for ch in chapters).encode("utf-8")
                return (
                    ConvertedDocument(combined_html, resources, analyse_layout(staged, ext), chapters=chapters),
                    None,
                    None,
                )
            only = chapters[0]
            rendered, staging = self._render_markdown_stage(
                filename, only.markdown or "", resources, staged=staged, ext=ext, task=task,
            )
            return rendered, only.markdown or "", staging
        if ext == "docx" and self.converter_class is DocumentConverter:
            report = self._reporter(task)
            report(0.2)
            chapters, resources = convert_docx_chapters(staged, "md")
            report(0.8)
            if len(chapters) >= 2:
                report(1.0)
                combined_html = "\n".join(str(ch.html) for ch in chapters).encode("utf-8")
                return (
                    ConvertedDocument(combined_html, resources, analyse_layout(staged, ext), chapters=chapters),
                    None,
                    None,
                )
            only = chapters[0]
            rendered, staging = self._render_markdown_stage(
                filename, only.markdown or "", resources, staged=staged, ext=ext, task=task,
            )
            return rendered, only.markdown or "", staging

        converted = self.converter_class().convert_with_progress(
            staged, "md", on_progress=self._reporter(task))
        markdown = decode_text_bytes(converted.html, is_html=False)
        resources = converted.resources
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

    def _fail(self, task: ImportProgress, error: str, *, code: str = "file_import_failed",
              is_replace: bool = False) -> None:
        self.store.add_diagnostic(task.task_id, "error", code, error, {"sourceId": task.source_id})
        task.error = error
        self._update(task, status="failed", message="文件导入失败")
        if is_replace:
            # Never remove or alter the existing source when an in-place replacement fails.
            return
        # Roll back empty ghost file source and partial directory so failed imports leave no 0-chapter source.
        try:
            removed = self.store.delete_empty_file_source(task.source_id, root=self.root)
            if removed:
                folder = self.root / task.source_id
                if folder.exists() and not (folder / "manifest.json").is_file():
                    shutil.rmtree(folder, ignore_errors=True)
        except Exception:
            logging.debug("Failed to roll back empty file source %s", task.source_id, exc_info=True)
