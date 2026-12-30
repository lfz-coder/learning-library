"""SQLite FTS5 full-text search index for chapters, annotations (notes), and chapter study notes."""
from __future__ import annotations

import html as html_lib
import json
import logging
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable

from .subtitles import format_display_timestamp, load_chapter_subtitle_cues
from .task_store import TaskStore, utc_now

logger = logging.getLogger(__name__)

SEARCH_INDEX_VERSION = "v1"
VALID_DOC_TYPES = ("chapter", "note", "page_note")
_VALID_DOC_TYPE_SET = frozenset(VALID_DOC_TYPES)

# CJK Unified Ideographs + Extension A + Compatibility Ideographs
_CJK_CHAR_RE = re.compile(r"([\u3400-\u9fff\uf900-\ufaff])")
_CJK_RUN_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]+")
_QUERY_TOKEN_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9+#_\u00c0-\u024f\u0400-\u04ff]+")
_ASCII_FALLBACK_RE = re.compile(r"[A-Za-z0-9+#_]{3,}")
_WS_RE = re.compile(r"\s+")

# Fast HTML / Markdown cleaning patterns
_PERSONAL_MD_RE = re.compile(
    r"""<div\b[^>]*\bclass\s*=\s*(?:"[^"]*\bpersonal-markdown\b[^"]*"|'[^']*\bpersonal-markdown\b[^']*')[^>]*\bdata-markdown\s*=\s*(?:"([^"]*)"|'([^']*)')""",
    re.IGNORECASE | re.DOTALL,
)
_PERSONAL_MD_ALT_RE = re.compile(
    r"""<div\b[^>]*\bdata-markdown\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*\bclass\s*=\s*(?:"[^"]*\bpersonal-markdown\b[^"]*"|'[^']*\bpersonal-markdown\b[^']*')""",
    re.IGNORECASE | re.DOTALL,
)
_BASE64_URI_RE = re.compile(r"data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]+", re.IGNORECASE)
_SCRIPT_STYLE_RE = re.compile(r"<(script|style|noscript)\b[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
_KATEX_MATHML_RE = re.compile(
    r"""<span\b[^>]*\bclass\s*=\s*(?:"[^"]*\bkatex-mathml\b[^"]*"|'[^']*\bkatex-mathml\b[^']*')[^>]*>(.*?)</span>""",
    re.IGNORECASE | re.DOTALL,
)
_ANNOTATION_TEX_RE = re.compile(
    r"""<annotation\b[^>]*encoding\s*=\s*(?:"application/x-tex"|'application/x-tex')[^>]*>(.*?)</annotation>""",
    re.IGNORECASE | re.DOTALL,
)
_DATA_TEX_ATTR_RE = re.compile(r"""\bdata-tex\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
_SVG_BLOCK_RE = re.compile(r"<svg\b[^>]*>.*?</svg>", re.IGNORECASE | re.DOTALL)
_SVG_TEXT_RE = re.compile(r"<(?:text|tspan)\b[^>]*>(.*?)</(?:text|tspan)>", re.IGNORECASE | re.DOTALL)
_HTML_BLOCK_TAG_RE = re.compile(
    r"</?(?:p|div|section|article|header|footer|aside|main|nav|blockquote|pre|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|hr|br|figure|figcaption|details|summary)\b[^>]*>",
    re.IGNORECASE,
)
_HTML_ANY_TAG_RE = re.compile(r"<[^>]+>")

# Markdown cleaning
_MD_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_MD_TABLE_SEP_RE = re.compile(r"^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$", re.MULTILINE)
_MD_DECOR_RE = re.compile(r"(?:^|\n)[ \t]*(?:#{1,6}\s+|>\s*(?:\[![a-zA-Z0-9_-]+\]\s*)?)", re.MULTILINE)


def tokenize_for_fts(text: str) -> str:
    """Segment CJK characters individually while preserving ASCII/symbol identifiers (+, #, _)."""
    if not text:
        return ""
    spaced = _CJK_CHAR_RE.sub(r" \1 ", text)
    return _WS_RE.sub(" ", spaced).strip()


def extract_query_terms(query: str) -> list[str]:
    """Extract normalized search terms (CJK runs and ASCII/Unicode word runs)."""
    if not query:
        return []
    return _QUERY_TOKEN_RE.findall(query.strip())


def build_fts_query(query: str) -> str:
    """Build a syntax-safe SQLite FTS5 MATCH expression from arbitrary user input.

    - Multi-term queries default to implicit AND.
    - Continuous CJK runs become exact space-separated phrases (e.g. ``"矩 阵"``).
    - English/symbol terms become quoted prefix matches (e.g. ``"C++"*``, ``"PyTorch"*``).
    - Mixed CJK+English terms (e.g. ``PyTorch矩阵``) split into ``"PyTorch"* "矩 阵"``.
    - FTS5 reserved keywords (AND/OR/NOT/NEAR) and special characters are always safely quoted.
    """
    tokens = extract_query_terms(query)
    if not tokens:
        return ""
    clauses: list[str] = []
    for tok in tokens:
        if _CJK_RUN_RE.fullmatch(tok):
            phrase = " ".join(tok)
            clauses.append(f'"{phrase}"')
        else:
            escaped = tok.replace('"', '""')
            clauses.append(f'"{escaped}"*')
    return " ".join(clauses)


def _clean_markdown_text(markdown: str) -> str:
    text = _BASE64_URI_RE.sub(" ", markdown)
    text = _MD_IMAGE_RE.sub(lambda m: f" {m.group(1).strip()} " if m.group(1).strip() else " ", text)
    text = _MD_LINK_RE.sub(r" \1 ", text)
    text = _MD_TABLE_SEP_RE.sub(" ", text)
    text = _MD_DECOR_RE.sub("\n", text)
    text = text.replace("```", " ").replace("~~~", " ")
    text = re.sub(r"[|*_`~]+", " ", text)
    return _WS_RE.sub(" ", text).strip()


def _replace_katex_mathml(match: re.Match[str]) -> str:
    inner = match.group(1)
    ann = _ANNOTATION_TEX_RE.search(inner)
    if ann:
        tex = html_lib.unescape(ann.group(1)).strip()
        return f" {tex} " if tex else " "
    return " "


def _replace_svg_block(match: re.Match[str]) -> str:
    svg_html = match.group(0)
    texts = [
        _HTML_ANY_TAG_RE.sub(" ", html_lib.unescape(t)).strip()
        for t in _SVG_TEXT_RE.findall(svg_html)
    ]
    joined = " ".join(t for t in texts if t)
    return f" {joined} " if joined else " "


def extract_searchable_text(raw_html: str) -> str:
    """Fast plain-text extraction from chapter HTML or personal-markdown wrapper."""
    if not raw_html:
        return ""
    md_match = _PERSONAL_MD_RE.search(raw_html) or _PERSONAL_MD_ALT_RE.search(raw_html)
    if md_match:
        raw_md = md_match.group(1) if md_match.group(1) is not None else md_match.group(2)
        decoded_md = html_lib.unescape(raw_md or "")
        if decoded_md.strip():
            return _clean_markdown_text(decoded_md)

    text = _BASE64_URI_RE.sub(" ", raw_html)
    text = _SCRIPT_STYLE_RE.sub(" ", text)

    # Preserve data-tex attributes if present alongside visual math rendering
    tex_extras: list[str] = []
    if "data-tex" in text:
        for m in _DATA_TEX_ATTR_RE.finditer(text):
            val = html_lib.unescape((m.group(1) if m.group(1) is not None else m.group(2)) or "").strip()
            if val:
                tex_extras.append(val)

    text = _KATEX_MATHML_RE.sub(_replace_katex_mathml, text)
    text = _SVG_BLOCK_RE.sub(_replace_svg_block, text)
    text = _HTML_BLOCK_TAG_RE.sub(" ", text)
    text = _HTML_ANY_TAG_RE.sub("", text)
    text = html_lib.unescape(text)
    if tex_extras:
        extra_str = " ".join(tex_extras)
        if extra_str not in text:
            text = f"{text} {extra_str}"
    return _WS_RE.sub(" ", text).strip()


def _merge_ranges(ranges: list[tuple[int, int]]) -> list[list[int]]:
    if not ranges:
        return []
    ranges.sort(key=lambda r: (r[0], r[1]))
    merged: list[list[int]] = [[ranges[0][0], ranges[0][1]]]
    for start, end in ranges[1:]:
        if start <= merged[-1][1]:
            if end > merged[-1][1]:
                merged[-1][1] = end
        else:
            merged.append([start, end])
    return merged


def build_snippet(body: str, query: str, window: int = 140) -> dict[str, Any]:
    """Extract a clean ~140-char snippet from original body with merged highlight ranges."""
    clean_body = _WS_RE.sub(" ", body or "").strip()
    if not clean_body:
        return {"snippet": "", "highlights": []}

    terms = extract_query_terms(query)
    # Deduplicate terms preserving order, longest first for matching priority
    unique_terms: list[str] = []
    seen_lower: set[str] = set()
    for term in sorted(terms, key=len, reverse=True):
        low = term.lower()
        if low and low not in seen_lower:
            seen_lower.add(low)
            unique_terms.append(term)

    lower_body = clean_body.lower()
    first_pos: int | None = None
    for term in unique_terms:
        idx = lower_body.find(term.lower())
        if idx >= 0 and (first_pos is None or idx < first_pos):
            first_pos = idx

    if first_pos is None:
        if len(clean_body) <= window:
            return {"snippet": clean_body, "highlights": []}
        return {"snippet": clean_body[:window].rstrip() + "…", "highlights": []}

    lead = min(40, window // 3)
    start = max(0, first_pos - lead)
    end = min(len(clean_body), start + window)
    if end - start < window and start > 0:
        start = max(0, end - window)

    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(clean_body) else ""
    slice_text = clean_body[start:end]
    snippet = f"{prefix}{slice_text}{suffix}"

    offset = len(prefix)
    lower_slice = slice_text.lower()
    raw_ranges: list[tuple[int, int]] = []
    for term in unique_terms:
        needle = term.lower()
        nlen = len(needle)
        pos = 0
        while True:
            found = lower_slice.find(needle, pos)
            if found < 0:
                break
            raw_ranges.append((offset + found, offset + found + nlen))
            pos = found + max(1, nlen)

    return {"snippet": snippet, "highlights": _merge_ranges(raw_ranges)}


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SearchIndex:
    """FTS5-backed full-text search index over chapters, annotations, and chapter study notes."""

    def __init__(self, store: TaskStore, chapters: Any, root: Path):
        self.store = store
        self.chapters = chapters
        self.root = root
        self._build_lock = threading.Lock()
        self._building = False
        self._rebuild_pending = False
        self._build_thread: threading.Thread | None = None
        self.ensure_schema()

    def ensure_schema(self) -> None:
        with self.store.lock, self.store.db() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS search_docs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    doc_key TEXT UNIQUE NOT NULL,
                    doc_type TEXT NOT NULL,
                    source_id TEXT NOT NULL,
                    source_name TEXT NOT NULL DEFAULT '',
                    group_id TEXT NOT NULL DEFAULT '',
                    page_id TEXT NOT NULL,
                    parent_id TEXT NOT NULL DEFAULT '',
                    item_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL DEFAULT '',
                    body TEXT NOT NULL DEFAULT '',
                    meta_json TEXT NOT NULL DEFAULT '{}',
                    updated_at TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_search_docs_source ON search_docs(source_id);
                CREATE INDEX IF NOT EXISTS idx_search_docs_page ON search_docs(source_id, page_id);
                CREATE INDEX IF NOT EXISTS idx_search_docs_type ON search_docs(doc_type);
                CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
                    title,
                    body,
                    content='',
                    contentless_delete=1,
                    tokenize="unicode61 tokenchars '+#_'"
                );
                """
            )

    def is_ready(self) -> bool:
        return self.store.get_meta("search_index_version") == SEARCH_INDEX_VERSION

    def status(self) -> dict[str, Any]:
        with self.store.db() as conn:
            doc_count = int(conn.execute("SELECT COUNT(*) FROM search_docs").fetchone()[0])
        meta = self.store.get_meta_many(("search_index_version", "search_index_updated_at"))
        ready = meta.get("search_index_version") == SEARCH_INDEX_VERSION
        return {
            "ready": ready,
            "building": self._building,
            "docCount": doc_count,
            "indexedAt": meta.get("search_index_updated_at") or None,
        }

    def ensure_ready_background(self) -> bool:
        """Start a non-blocking daemon rebuild if index version is missing or outdated.

        Returns True if a background build was started or queued, False if already ready.
        """
        if self.is_ready():
            return False
        with self._build_lock:
            if self.is_ready():
                return False
            if self._building:
                self._rebuild_pending = True
                return True
            self._building = True
            self._rebuild_pending = False

            def _worker() -> None:
                while True:
                    try:
                        self.rebuild_all()
                    except Exception:
                        logger.exception("Background search index rebuild failed")
                    with self._build_lock:
                        if self._rebuild_pending:
                            self._rebuild_pending = False
                            continue
                        self._building = False
                        break

            t = threading.Thread(target=_worker, name="search-index-builder", daemon=True)
            self._build_thread = t
            t.start()
            return True

    def ensure_ready_sync(self) -> None:
        if not self.is_ready():
            self.rebuild_all()

    # ------------------------------------------------------------------
    # Low-level upsert / delete helpers (caller holds store.lock + conn)
    # ------------------------------------------------------------------

    @staticmethod
    def _upsert_doc_in_conn(
        conn: sqlite3.Connection,
        *,
        doc_key: str,
        doc_type: str,
        source_id: str,
        source_name: str,
        group_id: str,
        page_id: str,
        parent_id: str,
        item_id: str,
        title: str,
        body: str,
        meta: dict[str, Any],
        updated_at: str,
    ) -> None:
        meta_json = json.dumps(meta, ensure_ascii=False)
        existing = conn.execute("SELECT id FROM search_docs WHERE doc_key=?", (doc_key,)).fetchone()
        if existing:
            rowid = int(existing["id"])
            conn.execute("DELETE FROM search_fts WHERE rowid=?", (rowid,))
            conn.execute(
                """UPDATE search_docs
                   SET doc_type=?, source_id=?, source_name=?, group_id=?, page_id=?,
                       parent_id=?, item_id=?, title=?, body=?, meta_json=?, updated_at=?
                   WHERE id=?""",
                (
                    doc_type, source_id, source_name, group_id, page_id,
                    parent_id, item_id, title, body, meta_json, updated_at, rowid,
                ),
            )
        else:
            cur = conn.execute(
                """INSERT INTO search_docs(
                       doc_key, doc_type, source_id, source_name, group_id, page_id,
                       parent_id, item_id, title, body, meta_json, updated_at
                   ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    doc_key, doc_type, source_id, source_name, group_id, page_id,
                    parent_id, item_id, title, body, meta_json, updated_at,
                ),
            )
            rowid = int(cur.lastrowid)

        fts_title = tokenize_for_fts(title)
        fts_body = tokenize_for_fts(body)
        conn.execute(
            "INSERT INTO search_fts(rowid, title, body) VALUES(?, ?, ?)",
            (rowid, fts_title, fts_body),
        )

    @staticmethod
    def _delete_by_where_in_conn(conn: sqlite3.Connection, where_sql: str, params: tuple[Any, ...]) -> int:
        rows = conn.execute(f"SELECT id FROM search_docs WHERE {where_sql}", params).fetchall()
        if not rows:
            return 0
        ids = [int(r["id"]) for r in rows]
        for idx in range(0, len(ids), 400):
            batch = ids[idx:idx + 400]
            placeholders = ",".join("?" * len(batch))
            conn.execute(f"DELETE FROM search_fts WHERE rowid IN ({placeholders})", batch)
            conn.execute(f"DELETE FROM search_docs WHERE id IN ({placeholders})", batch)
        return len(ids)

    # ------------------------------------------------------------------
    # Content readers (strictly honoring chapter_edits > imported files)
    # ------------------------------------------------------------------

    def _read_chapter_raw_html(
        self,
        conn: sqlite3.Connection,
        source_id: str,
        page: dict[str, Any],
    ) -> str:
        row = conn.execute(
            "SELECT body FROM chapter_edits WHERE source_id=? AND id=? AND deleted=0",
            (source_id, page["id"]),
        ).fetchone()
        if row and row["body"] is not None:
            return str(row["body"])

        local_path = page.get("localPath")
        if local_path:
            folder = page.get("snapshotFolder") or source_id
            candidate = self.root / folder / local_path
            if candidate.is_file():
                try:
                    return candidate.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    return ""
        return ""

    def _active_source_meta(self, conn: sqlite3.Connection, source_id: str) -> tuple[str, str] | None:
        row = conn.execute(
            "SELECT payload, archived, group_id FROM sources WHERE id=?",
            (source_id,),
        ).fetchone()
        if not row or row["archived"]:
            return None
        try:
            payload = json.loads(row["payload"])
        except ValueError:
            payload = {}
        name = str(payload.get("name") or source_id)
        group_id = str(row["group_id"] or "")
        return name, group_id

    def _build_chapter_record(
        self,
        conn: sqlite3.Connection,
        source_id: str,
        source_name: str,
        group_id: str,
        page: dict[str, Any],
    ) -> dict[str, Any]:
        raw_html = self._read_chapter_raw_html(conn, source_id, page)
        body_text = extract_searchable_text(raw_html)
        folder = str(page.get("snapshotFolder") or source_id)
        subtitle_cues = load_chapter_subtitle_cues(self.root, folder, raw_html)
        meta: dict[str, Any] = {
            "edited": bool(page.get("edited")),
            "pageType": str(page.get("pageType") or "article"),
        }
        if subtitle_cues:
            sub_text = " ".join(c["text"] for c in subtitle_cues if c.get("text"))
            if sub_text:
                body_text = f"{body_text}\n{sub_text}" if body_text else sub_text
            meta["subtitleCues"] = [
                [round(float(c["start"]), 2), str(c["text"])]
                for c in subtitle_cues
                if c.get("text")
            ]
        return {
            "doc_key": f"chapter:{source_id}:{page['id']}",
            "doc_type": "chapter",
            "source_id": source_id,
            "source_name": source_name,
            "group_id": group_id,
            "page_id": page["id"],
            "parent_id": str(page.get("parentId") or ""),
            "item_id": "",
            "title": str(page.get("title") or ""),
            "body": body_text,
            "meta": meta,
            "updated_at": utc_now(),
        }

    def _build_note_record(
        self,
        source_id: str,
        source_name: str,
        group_id: str,
        note_row: dict[str, Any],
        page_title_override: str | None = None,
        parent_id: str = "",
    ) -> dict[str, Any]:
        page_id = str(note_row["page_id"])
        note_id = str(note_row["id"])
        tags = note_row.get("tags") or []
        if isinstance(tags, str):
            try:
                tags = json.loads(tags)
            except ValueError:
                tags = []
        quote = str(note_row.get("quote") or "").strip()
        content = str(note_row.get("content") or "").strip()
        tags_str = " ".join(str(t) for t in tags if t)
        body_parts = [p for p in (quote, content, tags_str) if p]
        page_title = page_title_override or str(note_row.get("page_title") or "")
        return {
            "doc_key": f"note:{source_id}:{page_id}:{note_id}",
            "doc_type": "note",
            "source_id": source_id,
            "source_name": source_name,
            "group_id": group_id,
            "page_id": page_id,
            "parent_id": parent_id,
            "item_id": note_id,
            "title": page_title,
            "body": " ".join(body_parts),
            "meta": {
                "noteId": note_id,
                "color": str(note_row.get("color") or "amber"),
                "style": str(note_row.get("style") or "highlight"),
                "tags": list(tags),
                "cloze": bool(note_row.get("cloze")),
                "hasContent": bool(content),
                "quote": quote[:240],
            },
            "updated_at": str(note_row.get("updated_at") or utc_now()),
        }

    def _build_page_note_record(
        self,
        source_id: str,
        source_name: str,
        group_id: str,
        page_id: str,
        page_title: str,
        parent_id: str,
        note_text: str,
    ) -> dict[str, Any]:
        cleaned = _clean_markdown_text(note_text)
        return {
            "doc_key": f"page_note:{source_id}:{page_id}",
            "doc_type": "page_note",
            "source_id": source_id,
            "source_name": source_name,
            "group_id": group_id,
            "page_id": page_id,
            "parent_id": parent_id,
            "item_id": "",
            "title": page_title,
            "body": cleaned,
            "meta": {},
            "updated_at": utc_now(),
        }

    # ------------------------------------------------------------------
    # Full rebuild & incremental sync methods
    # ------------------------------------------------------------------

    def rebuild_all(self, batch_size: int = 50) -> dict[str, Any]:
        """Rebuild the entire search index across all active sources in chunked commits."""
        t0 = time.monotonic()
        with self.store.lock, self.store.db() as conn:
            conn.execute("DELETE FROM search_fts")
            conn.execute("DELETE FROM search_docs")
            source_rows = conn.execute(
                "SELECT id, payload, group_id FROM sources WHERE archived=0 ORDER BY created_at"
            ).fetchall()

        total_docs = 0
        pending_batch: list[dict[str, Any]] = []

        def _flush_batch() -> None:
            nonlocal total_docs
            if not pending_batch:
                return
            with self.store.lock, self.store.db() as conn:
                for rec in pending_batch:
                    self._upsert_doc_in_conn(conn, **rec)
            total_docs += len(pending_batch)
            pending_batch.clear()

        for srow in source_rows:
            source_id = str(srow["id"])
            try:
                payload = json.loads(srow["payload"])
            except ValueError:
                payload = {}
            source_name = str(payload.get("name") or source_id)
            group_id = str(srow["group_id"] or "")

            with self.store.db() as conn:
                pages = self.chapters.catalog(source_id, conn)
                visible_pages: dict[str, dict[str, Any]] = {}
                for pid, page in pages.items():
                    if page.get("deleted"):
                        continue
                    visible_pages[pid] = page
                    pending_batch.append(
                        self._build_chapter_record(conn, source_id, source_name, group_id, page)
                    )
                    if len(pending_batch) >= batch_size:
                        _flush_batch()

                # Notes for visible pages
                note_rows = conn.execute(
                    "SELECT * FROM notes WHERE source_id=?",
                    (source_id,),
                ).fetchall()
                for nrow in note_rows:
                    pid = str(nrow["page_id"])
                    if pid not in visible_pages:
                        continue
                    page = visible_pages[pid]
                    parsed_note = self.store._note_row(nrow)
                    pending_batch.append(
                        self._build_note_record(
                            source_id,
                            source_name,
                            group_id,
                            parsed_note,
                            page_title_override=str(page.get("title") or parsed_note.get("page_title") or ""),
                            parent_id=str(page.get("parentId") or ""),
                        )
                    )
                    if len(pending_batch) >= batch_size:
                        _flush_batch()

                # Page study notes (reading_states.note)
                state_rows = conn.execute(
                    "SELECT page_id, note FROM reading_states WHERE source_id=? AND note != ''",
                    (source_id,),
                ).fetchall()
                for st_row in state_rows:
                    pid = str(st_row["page_id"])
                    note_text = str(st_row["note"] or "").strip()
                    if not note_text or pid not in visible_pages:
                        continue
                    page = visible_pages[pid]
                    pending_batch.append(
                        self._build_page_note_record(
                            source_id,
                            source_name,
                            group_id,
                            pid,
                            str(page.get("title") or ""),
                            str(page.get("parentId") or ""),
                            note_text,
                        )
                    )
                    if len(pending_batch) >= batch_size:
                        _flush_batch()

        _flush_batch()

        now = utc_now()
        self.store.set_meta_many(
            {
                "search_index_version": SEARCH_INDEX_VERSION,
                "search_index_updated_at": now,
            }
        )
        elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
        return {"docCount": total_docs, "elapsedMs": elapsed_ms, "indexedAt": now}

    def rebuild_source(self, source_id: str) -> None:
        """Incrementally rebuild all index entries for a single source."""
        with self.store.lock, self.store.db() as conn:
            self._delete_by_where_in_conn(conn, "source_id=?", (source_id,))
            meta = self._active_source_meta(conn, source_id)
            if meta is None:
                return
            source_name, group_id = meta
            pages = self.chapters.catalog(source_id, conn)
            visible_pages = {pid: p for pid, p in pages.items() if not p.get("deleted")}
            for page in visible_pages.values():
                rec = self._build_chapter_record(conn, source_id, source_name, group_id, page)
                self._upsert_doc_in_conn(conn, **rec)
            for nrow in conn.execute("SELECT * FROM notes WHERE source_id=?", (source_id,)):
                pid = str(nrow["page_id"])
                if pid not in visible_pages:
                    continue
                page = visible_pages[pid]
                parsed = self.store._note_row(nrow)
                rec = self._build_note_record(
                    source_id,
                    source_name,
                    group_id,
                    parsed,
                    page_title_override=str(page.get("title") or parsed.get("page_title") or ""),
                    parent_id=str(page.get("parentId") or ""),
                )
                self._upsert_doc_in_conn(conn, **rec)
            for st_row in conn.execute(
                "SELECT page_id, note FROM reading_states WHERE source_id=? AND note != ''",
                (source_id,),
            ):
                pid = str(st_row["page_id"])
                note_text = str(st_row["note"] or "").strip()
                if not note_text or pid not in visible_pages:
                    continue
                page = visible_pages[pid]
                rec = self._build_page_note_record(
                    source_id,
                    source_name,
                    group_id,
                    pid,
                    str(page.get("title") or ""),
                    str(page.get("parentId") or ""),
                    note_text,
                )
                self._upsert_doc_in_conn(conn, **rec)

    def delete_source(self, source_id: str) -> None:
        with self.store.lock, self.store.db() as conn:
            self._delete_by_where_in_conn(conn, "source_id=?", (source_id,))

    def sync_source_metadata(self, source_id: str) -> None:
        """Update source_name and group_id across all indexed docs of a source."""
        with self.store.lock, self.store.db() as conn:
            meta = self._active_source_meta(conn, source_id)
            if meta is None:
                self._delete_by_where_in_conn(conn, "source_id=?", (source_id,))
                return
            source_name, group_id = meta
            conn.execute(
                "UPDATE search_docs SET source_name=?, group_id=? WHERE source_id=?",
                (source_name, group_id, source_id),
            )

    def clear_group(self, group_id: str) -> None:
        with self.store.lock, self.store.db() as conn:
            conn.execute("UPDATE search_docs SET group_id='' WHERE group_id=?", (group_id,))

    def sync_chapter(self, source_id: str, page_id: str, *, include_children_docs: bool = False) -> None:
        """Upsert or remove a chapter (and optionally restore/refresh its notes & page_note)."""
        with self.store.lock, self.store.db() as conn:
            meta = self._active_source_meta(conn, source_id)
            if meta is None:
                self._delete_by_where_in_conn(conn, "source_id=?", (source_id,))
                return
            source_name, group_id = meta
            pages = self.chapters.catalog(source_id, conn)
            page = pages.get(page_id)
            if not page or page.get("deleted"):
                self._delete_by_where_in_conn(conn, "source_id=? AND page_id=?", (source_id, page_id))
                return
            rec = self._build_chapter_record(conn, source_id, source_name, group_id, page)
            self._upsert_doc_in_conn(conn, **rec)
            # Keep child docs (note / page_note) parent_id consistent with the chapter.
            conn.execute(
                "UPDATE search_docs SET parent_id=? WHERE source_id=? AND page_id=?",
                (str(page.get("parentId") or ""), source_id, page_id),
            )
            if include_children_docs:
                # Re-index notes and page_note for this chapter (e.g. after restore)
                for nrow in conn.execute(
                    "SELECT * FROM notes WHERE source_id=? AND page_id=?",
                    (source_id, page_id),
                ):
                    parsed = self.store._note_row(nrow)
                    nrec = self._build_note_record(
                        source_id,
                        source_name,
                        group_id,
                        parsed,
                        page_title_override=str(page.get("title") or parsed.get("page_title") or ""),
                        parent_id=str(page.get("parentId") or ""),
                    )
                    self._upsert_doc_in_conn(conn, **nrec)
                st_row = conn.execute(
                    "SELECT note FROM reading_states WHERE source_id=? AND page_id=?",
                    (source_id, page_id),
                ).fetchone()
                if st_row and str(st_row["note"] or "").strip():
                    prec = self._build_page_note_record(
                        source_id,
                        source_name,
                        group_id,
                        page_id,
                        str(page.get("title") or ""),
                        str(page.get("parentId") or ""),
                        str(st_row["note"]),
                    )
                    self._upsert_doc_in_conn(conn, **prec)

    def sync_chapter_parent(self, source_id: str, page_id: str, parent_id: str) -> None:
        """Update parent_id across chapter, note, and page_note docs for a moved chapter."""
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                "UPDATE search_docs SET parent_id=? WHERE source_id=? AND page_id=?",
                (str(parent_id or ""), source_id, page_id),
            )

    def delete_chapter(self, source_id: str, page_id: str) -> None:
        """Remove chapter, its annotations, and its page_note from the search index."""
        with self.store.lock, self.store.db() as conn:
            self._delete_by_where_in_conn(conn, "source_id=? AND page_id=?", (source_id, page_id))

    def sync_note(self, note_id: str) -> None:
        with self.store.lock, self.store.db() as conn:
            nrow = conn.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
            if not nrow:
                self._delete_by_where_in_conn(conn, "doc_type='note' AND item_id=?", (note_id,))
                return
            parsed = self.store._note_row(nrow)
            source_id = str(parsed["source_id"])
            page_id = str(parsed["page_id"])
            meta = self._active_source_meta(conn, source_id)
            if meta is None:
                self._delete_by_where_in_conn(conn, "doc_type='note' AND item_id=?", (note_id,))
                return
            source_name, group_id = meta
            pages = self.chapters.catalog(source_id, conn)
            page = pages.get(page_id)
            if page and page.get("deleted"):
                self._delete_by_where_in_conn(conn, "doc_type='note' AND item_id=?", (note_id,))
                return
            page_title = str(page.get("title") or parsed.get("page_title") or "") if page else str(parsed.get("page_title") or "")
            parent_id = str(page.get("parentId") or "") if page else ""
            rec = self._build_note_record(
                source_id,
                source_name,
                group_id,
                parsed,
                page_title_override=page_title,
                parent_id=parent_id,
            )
            self._upsert_doc_in_conn(conn, **rec)

    def delete_note(self, note_id: str) -> None:
        with self.store.lock, self.store.db() as conn:
            self._delete_by_where_in_conn(conn, "doc_type='note' AND item_id=?", (note_id,))

    def sync_page_note(self, source_id: str, page_id: str) -> None:
        with self.store.lock, self.store.db() as conn:
            doc_key = f"page_note:{source_id}:{page_id}"
            meta = self._active_source_meta(conn, source_id)
            if meta is None:
                self._delete_by_where_in_conn(conn, "doc_key=?", (doc_key,))
                return
            source_name, group_id = meta
            pages = self.chapters.catalog(source_id, conn)
            page = pages.get(page_id)
            if page and page.get("deleted"):
                self._delete_by_where_in_conn(conn, "doc_key=?", (doc_key,))
                return
            row = conn.execute(
                "SELECT note FROM reading_states WHERE source_id=? AND page_id=?",
                (source_id, page_id),
            ).fetchone()
            note_text = str(row["note"] or "").strip() if row else ""
            if not note_text:
                self._delete_by_where_in_conn(conn, "doc_key=?", (doc_key,))
                return
            page_title = str(page.get("title") or "") if page else ""
            parent_id = str(page.get("parentId") or "") if page else ""
            rec = self._build_page_note_record(
                source_id,
                source_name,
                group_id,
                page_id,
                page_title,
                parent_id,
                note_text,
            )
            self._upsert_doc_in_conn(conn, **rec)

    # ------------------------------------------------------------------
    # Query execution
    # ------------------------------------------------------------------

    @staticmethod
    def _normalize_types(types: Iterable[str] | str | None) -> list[str]:
        if types is None:
            return list(VALID_DOC_TYPES)
        if isinstance(types, str):
            raw = [t.strip() for t in types.split(",") if t.strip()]
        else:
            raw = [str(t).strip() for t in types if str(t).strip()]
        if not raw:
            return list(VALID_DOC_TYPES)
        result: list[str] = []
        for t in raw:
            if t not in _VALID_DOC_TYPE_SET:
                raise ValueError(f"不支持的检索类型：{t}")
            if t not in result:
                result.append(t)
        return result

    @staticmethod
    def _matches_note_meta_filters(
        doc_type: str,
        meta: dict[str, Any],
        *,
        cloze_only: bool,
        tag: str | None,
        color: str | None,
    ) -> bool:
        if not cloze_only and not tag and not color:
            return True
        if doc_type != "note":
            return False
        if cloze_only and not meta.get("cloze"):
            return False
        if color and meta.get("color") != color:
            return False
        if tag and tag not in (meta.get("tags") or []):
            return False
        return True

    @staticmethod
    def _compute_matched_in(title: str, body: str, terms: list[str]) -> str:
        low_title = (title or "").lower()
        low_body = (body or "").lower()
        title_hit = any(t.lower() in low_title for t in terms)
        body_hit = any(t.lower() in low_body for t in terms)
        if title_hit and body_hit:
            return "title+body"
        if title_hit:
            return "title"
        return "body"

    def search(
        self,
        query: str,
        *,
        types: Iterable[str] | str | None = None,
        source_id: str | None = None,
        group_id: str | None = None,
        cloze_only: bool = False,
        tag: str | None = None,
        color: str | None = None,
        limit: int = 30,
    ) -> dict[str, Any]:
        cleaned_query = (query or "").strip()
        selected_types = self._normalize_types(types)
        limit = max(1, min(100, int(limit or 30)))
        clean_source = (source_id or "").strip() or None
        clean_group = (group_id or "").strip() or None
        clean_tag = (tag or "").strip() or None
        clean_color = (color or "").strip() or None

        empty_counts = {"all": 0, "chapter": 0, "note": 0, "page_note": 0}
        if not cleaned_query:
            return {
                "query": cleaned_query,
                "total": 0,
                "indexing": self._building,
                "counts": empty_counts,
                "items": [],
            }

        fts_query = build_fts_query(cleaned_query)
        terms = extract_query_terms(cleaned_query)

        where_parts: list[str] = []
        where_params: list[Any] = []
        if clean_source:
            where_parts.append("d.source_id = ?")
            where_params.append(clean_source)
        if clean_group is not None:
            if clean_group == "ungrouped":
                where_parts.append("d.group_id = ''")
            else:
                where_parts.append("d.group_id = ?")
                where_params.append(clean_group)
        where_sql = (" AND " + " AND ".join(where_parts)) if where_parts else ""

        rows: list[tuple[sqlite3.Row, float]] = []
        with self.store.db() as conn:
            if fts_query:
                try:
                    fts_rows = conn.execute(
                        f"""SELECT d.*, bm25(search_fts, 5.0, 1.0) AS rank_score
                            FROM search_fts
                            JOIN search_docs d ON d.id = search_fts.rowid
                            WHERE search_fts MATCH ?{where_sql}
                            ORDER BY rank_score ASC, d.updated_at DESC
                            LIMIT 500""",
                        (fts_query, *where_params),
                    ).fetchall()
                    rows = [(r, float(r["rank_score"])) for r in fts_rows]
                except sqlite3.OperationalError as exc:
                    logger.warning("FTS5 query failed for %r (%r): %s", cleaned_query, fts_query, exc)
                    rows = []

            # ASCII substring LIKE fallback when FTS5 yields 0 hits and query has >=3-char ASCII segments
            if not rows:
                ascii_segs = _ASCII_FALLBACK_RE.findall(cleaned_query)
                if ascii_segs:
                    like_clauses: list[str] = []
                    like_params: list[Any] = []
                    for seg in ascii_segs:
                        pat = f"%{_escape_like(seg.lower())}%"
                        like_clauses.append("(LOWER(d.title) LIKE ? ESCAPE '\\' OR LOWER(d.body) LIKE ? ESCAPE '\\')")
                        like_params.extend([pat, pat])
                    like_sql = " AND ".join(like_clauses)
                    fallback_rows = conn.execute(
                        f"""SELECT d.*
                            FROM search_docs d
                            WHERE {like_sql}{where_sql}
                            ORDER BY d.updated_at DESC
                            LIMIT 300""",
                        (*like_params, *where_params),
                    ).fetchall()
                    for r in fallback_rows:
                        # Score title hits higher than body-only hits
                        low_t = str(r["title"] or "").lower()
                        title_hit = any(s.lower() in low_t for s in ascii_segs)
                        rows.append((r, -2.0 if title_hit else -0.5))

        counts = {"all": 0, "chapter": 0, "note": 0, "page_note": 0}
        selected_type_set = set(selected_types)
        filtered_items: list[dict[str, Any]] = []
        total_for_selected = 0

        for row, raw_score in rows:
            doc_type = str(row["doc_type"])
            try:
                meta = json.loads(row["meta_json"]) if row["meta_json"] else {}
            except ValueError:
                meta = {}
            if not self._matches_note_meta_filters(
                doc_type,
                meta,
                cloze_only=cloze_only,
                tag=clean_tag,
                color=clean_color,
            ):
                continue

            if doc_type in counts:
                counts[doc_type] += 1
            counts["all"] += 1

            if doc_type not in selected_type_set:
                continue

            total_for_selected += 1
            if len(filtered_items) >= limit:
                continue

            title = str(row["title"] or "")
            body = str(row["body"] or "")
            subtitle_cues = meta.pop("subtitleCues", None) if isinstance(meta, dict) else None
            video_timestamp: float | None = None
            video_timestamp_text: str | None = None
            snip_source = body

            if doc_type == "chapter" and isinstance(subtitle_cues, list) and subtitle_cues and terms:
                lower_terms = [t.lower() for t in terms if t]
                best_idx = -1
                best_hits = 0
                for idx_c, cue in enumerate(subtitle_cues):
                    if not isinstance(cue, list) or len(cue) < 2:
                        continue
                    cue_low = str(cue[1]).lower()
                    hit_count = sum(1 for t in lower_terms if t in cue_low)
                    if hit_count > best_hits:
                        best_hits = hit_count
                        best_idx = idx_c
                        if hit_count == len(lower_terms):
                            break
                if best_idx >= 0:
                    matched_cue = subtitle_cues[best_idx]
                    try:
                        video_timestamp = round(float(matched_cue[0]), 2)
                        video_timestamp_text = format_display_timestamp(video_timestamp)
                    except (TypeError, ValueError):
                        video_timestamp = None
                        video_timestamp_text = None
                    # Build context snippet from matched cue and immediate neighbors
                    neighbors = [
                        str(subtitle_cues[j][1])
                        for j in range(max(0, best_idx - 1), min(len(subtitle_cues), best_idx + 2))
                        if isinstance(subtitle_cues[j], list) and len(subtitle_cues[j]) >= 2
                    ]
                    if neighbors:
                        snip_source = " ".join(neighbors)

            snip = build_snippet(snip_source, cleaned_query)
            matched_in = self._compute_matched_in(title, body, terms)
            hit_payload: dict[str, Any] = {
                "docType": doc_type,
                "sourceId": str(row["source_id"]),
                "sourceName": str(row["source_name"] or row["source_id"]),
                "groupId": str(row["group_id"] or "") or None,
                "pageId": str(row["page_id"]),
                "parentId": str(row["parent_id"] or "") or None,
                "itemId": str(row["item_id"] or "") or None,
                "title": title,
                "snippet": snip["snippet"],
                "highlights": snip["highlights"],
                "score": round(-raw_score, 4),
                "matchedIn": matched_in,
                "meta": meta,
            }
            if video_timestamp is not None:
                hit_payload["videoTimestamp"] = video_timestamp
                hit_payload["videoTimestampText"] = video_timestamp_text
            filtered_items.append(hit_payload)

        return {
            "query": cleaned_query,
            "total": total_for_selected,
            "indexing": self._building,
            "counts": counts,
            "items": filtered_items,
        }
