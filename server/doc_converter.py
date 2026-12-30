"""Cross-platform pure-Python + static Pandoc document converter (replaces macOS-only Filee).

Ingest / import engines:
- PDF  -> Markdown / HTML: PyMuPDF + pymupdf4llm (via ``server.pdf_import``)
- DOCX -> HTML / Markdown: ``python-docx`` (+ lightweight OOXML fallback)
- EPUB -> HTML / Markdown: ``ebooklib`` (+ zipfile XHTML fallback)
- MD   -> HTML: ``mistune`` (GFM tables/strikethrough/task lists)
- HTML -> Markdown: ``server.exporter.html_to_markdown``

Export engines (DOCX / EPUB / HTML / TXT / PDF / MD):
- Prefer bundled or PATH static ``pandoc`` (via ``server.runtime_tools.resolve_pandoc``)
  for DOCX / EPUB / HTML / TXT / MD exports when available.
- Automatic pure-Python fallback (``python-docx``, ``ebooklib``, ``mistune``, ``pymupdf.Story``)
  so every export target works offline across Windows / macOS / Linux even without pandoc.
"""
from __future__ import annotations

import base64
import html as html_lib
import importlib.util
import io
import logging
import mimetypes
import posixpath
import re
import shutil
import subprocess
import tempfile
import uuid
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote, urlsplit

from bs4 import BeautifulSoup

from .document_analysis import analyse_layout
from .pdf_import import PdfImportError, convert_pdf_to_markdown
from .runtime_tools import resolve_pandoc
from .text_encoding import read_text_file

CONVERT_TIMEOUT = 240.0

_DOCX_NS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
}
_W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_R_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_A_NS = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
_V_NS = "{urn:schemas-microsoft-com:vml}"
_O_NS = "{urn:schemas-microsoft-com:office:office}"
_MC_NS = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"
_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

_HEADING_STYLE_RE = re.compile(r"^(?:(?:heading|标题)\s*(\d)|([1-6]))$", re.IGNORECASE)
_FENCED_OR_INLINE_CODE_RE = re.compile(
    r"(^ {0,3}(`{3,})[^\n`]*\n[\s\S]*?^ {0,3}\2[ \t]*$|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?^ {0,3}\3[ \t]*$"
    r"|``[^`\n]+?``|`[^`\n]+?`)",
    re.MULTILINE,
)
_MATH_OPERATOR_RE = re.compile(r"[\\_^=+*/<>{}()]")
_SUPPORTED_MC_PREFIXES = frozenset({"w", "a", "r", "wp", "pic", "wps", "wpg", "v", "o"})
_SAFE_DOCX_HREF_RE = re.compile(r"^(?:https?://|mailto:|#)", re.IGNORECASE)
_CJK_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")
_TXT_HEADING_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百千万零两\d]+[章节回卷篇部](?:[：:\s].*)?"
    r"|Chapter\s+\d+(?:[：:\s.-].*)?|Section\s+\d+(?:[：:\s.-].*)?)$",
    re.IGNORECASE,
)
_EXPORT_CSS = (
    "body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',"
    "'Microsoft YaHei',sans-serif;line-height:1.7;color:#1f2937;max-width:820px;"
    "margin:24px auto;padding:0 20px;}"
    "h1,h2,h3,h4{color:#111827;line-height:1.35;margin-top:1.4em;}"
    "pre{background:#f3f4f6;padding:12px 14px;border-radius:6px;overflow-x:auto;}"
    "code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.92em;}"
    "blockquote{border-left:3px solid #9ca3af;margin:1em 0;padding:0.2em 1em;color:#4b5563;}"
    "table{border-collapse:collapse;width:100%;margin:1em 0;}"
    "th,td{border:1px solid #d1d5db;padding:6px 10px;text-align:left;}"
    "th{background:#f9fafb;}"
    "img{max-width:100%;height:auto;}"
)


class ConversionError(RuntimeError):
    """A document conversion failure whose message can be shown to the user."""


@dataclass
class ChapterSpec:
    """One logical chapter produced by a multi-chapter document converter."""

    title: str
    html: str | bytes = ""
    markdown: str | None = None
    order: int = 0
    parent_id: str | None = None
    slug: str = ""
    id_hint: str = ""


@dataclass(frozen=True)
class ConvertedDocument:
    """The converted document payload plus side-car resources and layout metadata."""

    html: bytes
    resources: dict[str, bytes] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)
    chapters: list[ChapterSpec] | None = None


def _has_module(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def available_engines() -> dict[str, bool]:
    """Report availability of cross-platform conversion engines."""
    return {
        "pymupdf": _has_module("pymupdf") or _has_module("fitz"),
        "pymupdf4llm": _has_module("pymupdf4llm"),
        "docx": _has_module("docx"),
        "epub": _has_module("ebooklib"),
        "mistune": _has_module("mistune"),
        "pandoc": resolve_pandoc() is not None,
    }


def _emit_progress(on_progress: Callable[[float], None] | None, fraction: float) -> None:
    if on_progress is None:
        return
    try:
        on_progress(max(0.0, min(1.0, float(fraction))))
    except Exception:
        logging.debug("Conversion progress callback failed", exc_info=True)


def strip_yaml_frontmatter(markdown_text: str) -> tuple[dict[str, str], str]:
    """Safely strip leading YAML frontmatter (`--- ... ---`) and extract simple key-value metadata."""
    text = (markdown_text or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    if not text.startswith("---\n"):
        return {}, text
    # Closing delimiter must appear on its own line (`---` or `...`).
    match = re.search(r"\n(?:---|\.\.\.)[ \t]*(?:\n|$)", text[4:])
    if not match:
        return {}, text
    header = text[4 : 4 + match.start()]
    lines = header.split("\n")
    meta: dict[str, str] = {}
    has_yaml_kv = False
    for raw_line in lines:
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- "):
            continue
        if raw_line.startswith((" ", "\t")):
            continue
        kv = re.match(r"^([A-Za-z_][A-Za-z0-9_.-]*)\s*:\s*(.*)$", stripped)
        if not kv:
            # Does not look like YAML frontmatter (e.g. a horizontal rule separating prose).
            return {}, text
        has_yaml_kv = True
        key = kv.group(1).strip().lower()
        val = kv.group(2).strip()
        if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
            val = val[1:-1].replace('\\"', '"').replace("\\'", "'")
        meta[key] = val
    if not has_yaml_kv:
        return {}, text
    body = text[4 + match.end() :].lstrip("\n")
    return meta, body


def _looks_like_currency_span(inner: str) -> bool:
    """Return True if `$...$` looks like ordinary currency prose (e.g. `$10 和 $20`) rather than math."""
    stripped = inner.strip()
    if not stripped:
        return True
    # Starts with a numeric price amount without math operators/LaTeX commands
    if re.match(r"^\d+(?:[.,]\d+)?(?:\s|$|[^\w\\^_])", stripped):
        if not _MATH_OPERATOR_RE.search(stripped):
            return True
        if _CJK_RE.search(stripped) and not re.search(r"[\\_^=]", stripped):
            return True
    return False


def _is_escaped(text: str, pos: int) -> bool:
    """Return True iff the character at ``pos`` is preceded by an odd number of backslashes."""
    backslashes = 0
    idx = pos - 1
    while idx >= 0 and text[idx] == "\\":
        backslashes += 1
        idx -= 1
    return (backslashes % 2) == 1


def _protect_markdown_math(markdown_text: str) -> tuple[str, list[tuple[str, str]]]:
    """Replace inline/block LaTeX math outside code spans with collision-free nonce tokens.

    Uses a single-pass left-to-right scanner so adjacent inline formulas like
    ``$a_1$$b_2$ ... $c_1$$d_2$`` are tokenized independently without ever being
    misinterpreted as a spanning ``$$...$$`` block, and handles ``\\\\$`` properly.
    """
    nonce = uuid.uuid4().hex[:12]
    tokens: list[tuple[str, str]] = []

    def _stash(raw_math: str) -> str:
        idx = len(tokens)
        placeholder = f"LLMATH{nonce}X{idx}XEND"
        tokens.append((placeholder, raw_math))
        return placeholder

    def _protect_segment(segment: str) -> str:
        out: list[str] = []
        n = len(segment)
        i = 0
        while i < n:
            if segment[i] != "$" or _is_escaped(segment, i):
                out.append(segment[i])
                i += 1
                continue

            # 1. Display math $$...$$
            if i + 1 < n and segment[i + 1] == "$":
                j = i + 2
                close_pos = -1
                while j + 1 < n:
                    if segment[j] == "$" and segment[j + 1] == "$" and not _is_escaped(segment, j):
                        close_pos = j
                        break
                    j += 1
                if close_pos > i + 2 and segment[i + 2 : close_pos].strip():
                    out.append(_stash(segment[i : close_pos + 2]))
                    i = close_pos + 2
                    continue
                out.append("$$")
                i += 2
                continue

            # 2. Inline math $...$ (single line, non-whitespace boundaries, currency guard)
            if i + 1 < n and not segment[i + 1].isspace():
                j = i + 1
                close_pos = -1
                while j < n and segment[j] != "\n":
                    if segment[j] == "$" and not _is_escaped(segment, j):
                        prev_ch = segment[j - 1]
                        next_ch = segment[j + 1] if (j + 1) < n else ""
                        if not prev_ch.isspace() and not next_ch.isdigit():
                            close_pos = j
                            break
                    j += 1
                if close_pos > i + 1:
                    inner = segment[i + 1 : close_pos]
                    if not _looks_like_currency_span(inner):
                        out.append(_stash(segment[i : close_pos + 1]))
                        i = close_pos + 1
                        continue

            out.append("$")
            i += 1
        return "".join(out)

    # Walk code spans/fences with finditer so capturing groups in the pattern don't skew split chunks.
    pieces: list[str] = []
    cursor = 0
    for match in _FENCED_OR_INLINE_CODE_RE.finditer(markdown_text):
        if match.start() > cursor:
            pieces.append(_protect_segment(markdown_text[cursor : match.start()]))
        pieces.append(match.group(0))
        cursor = match.end()
    if cursor < len(markdown_text):
        pieces.append(_protect_segment(markdown_text[cursor:]))
    return "".join(pieces), tokens


def _restore_markdown_math(html_text: str, tokens: list[tuple[str, str]]) -> str:
    if not tokens:
        return html_text
    out = html_text
    for placeholder, raw_math in reversed(tokens):
        escaped = html_lib.escape(raw_math, quote=False)
        out = out.replace(placeholder, escaped)
    return out


def _update_markdown_fence_state(
    line: str,
    fence_char: str | None,
    fence_len: int,
) -> tuple[str | None, int, bool]:
    """CommonMark fenced code block state transition (<= 3 leading spaces, matching char & length)."""
    if fence_char is None:
        m = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if m:
            delim = m.group(1)
            info = m.group(2)
            ch = delim[0]
            # CommonMark: backtick info string cannot contain backticks (also avoids inline ```code```).
            if ch == "`" and "`" in info:
                return None, 0, False
            # Also ignore single-line tilde inline wrapper like ~~~code~~~.
            if ch == "~" and re.search(rf"{re.escape(ch)}{{{len(delim)},}}[ \t]*$", info):
                return None, 0, False
            return ch, len(delim), True
        return None, 0, False
    close_re = rf"^ {{0,3}}{re.escape(fence_char)}{{{fence_len},}}[ \t]*$"
    if re.match(close_re, line):
        return None, 0, True
    return fence_char, fence_len, False


def split_markdown_chapters(markdown_text: str, default_title: str) -> tuple[str, list[ChapterSpec]]:
    """Split Markdown into chapters when it has >= 2 H1 headings (outside CommonMark fenced/indented code)."""
    fm_meta, body = strip_yaml_frontmatter(markdown_text)
    fm_title = (fm_meta.get("title") or "").strip()
    lines = body.split("\n")

    preamble_lines: list[str] = []
    h1_sections: list[tuple[str, list[str]]] = []
    fence_char: str | None = None
    fence_len = 0
    current_title: str | None = None
    current_lines: list[str] = []

    for line in lines:
        fence_char, fence_len, toggled = _update_markdown_fence_state(line, fence_char, fence_len)
        if fence_char is None and not toggled:
            # CommonMark ATX heading: at most 3 leading spaces (4+ spaces is an indented code block).
            h1 = re.match(r"^ {0,3}#\s+(.+?)(?:\s+#+)?[ \t]*$", line)
            if h1:
                if current_title is not None:
                    h1_sections.append((current_title, current_lines))
                clean_heading = re.sub(r"[`*_~]+", "", h1.group(1)).strip() or default_title
                current_title = clean_heading[:120]
                current_lines = [line]
                continue
        if current_title is None:
            preamble_lines.append(line)
        else:
            current_lines.append(line)

    if current_title is not None:
        h1_sections.append((current_title, current_lines))

    doc_title = fm_title or (h1_sections[0][0] if h1_sections else default_title) or default_title
    if len(h1_sections) < 2:
        return doc_title, [ChapterSpec(title=doc_title, markdown=body, order=0, id_hint="ch-0")]

    chapters: list[ChapterSpec] = []
    preamble_text = "\n".join(preamble_lines).strip()
    if preamble_text:
        chapters.append(
            ChapterSpec(
                title=f"{doc_title}（前言）",
                markdown=preamble_text,
                order=len(chapters),
                id_hint="preamble",
            )
        )
    for idx, (sec_title, sec_lines) in enumerate(h1_sections):
        sec_md = "\n".join(sec_lines).strip()
        if not sec_md:
            continue
        chapters.append(
            ChapterSpec(
                title=sec_title,
                markdown=sec_md,
                order=len(chapters),
                id_hint=f"h1-{idx}",
            )
        )
    if not chapters:
        return doc_title, [ChapterSpec(title=doc_title, markdown=body, order=0, id_hint="ch-0")]
    return doc_title, chapters


def txt_to_html(text: str) -> str:
    """Convert plain text (.txt) into clean semantic HTML paragraphs and headings."""
    normalized = (text or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return ""
    blocks = [b.strip() for b in re.split(r"\n{2,}", normalized) if b.strip()]
    out: list[str] = []
    for block in blocks:
        if "\n" not in block and len(block) <= 64 and _TXT_HEADING_RE.match(block):
            out.append(f"<h2>{html_lib.escape(block)}</h2>")
        else:
            escaped = html_lib.escape(block).replace("\n", "<br>")
            out.append(f"<p>{escaped}</p>")
    return "\n".join(out)


def txt_to_markdown(text: str) -> str:
    """Normalize plain text (.txt) into clean Markdown paragraphs."""
    normalized = (text or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return ""
    blocks = [b.strip() for b in re.split(r"\n{2,}", normalized) if b.strip()]
    out: list[str] = []
    for block in blocks:
        if "\n" not in block and len(block) <= 64 and _TXT_HEADING_RE.match(block):
            out.append(f"## {block}")
        else:
            out.append(block)
    return "\n\n".join(out) + "\n"


def markdown_to_html(markdown_text: str) -> str:
    """Render Markdown to clean HTML using mistune (with YAML frontmatter strip & math protection)."""
    _, stripped_body = strip_yaml_frontmatter(markdown_text or "")
    text, math_tokens = _protect_markdown_math(stripped_body)
    try:
        import mistune

        renderer = mistune.create_markdown(
            escape=False,
            plugins=["strikethrough", "table", "task_lists", "url"],
        )
        return _restore_markdown_math(str(renderer(text)), math_tokens)
    except ImportError:
        pass

    # Minimal dependency-free fallback
    lines = text.splitlines()
    out: list[str] = []
    in_code = False
    code_buf: list[str] = []
    for line in lines:
        if line.strip().startswith("```"):
            if in_code:
                out.append(f"<pre><code>{html_lib.escape(chr(10).join(code_buf))}</code></pre>")
                code_buf = []
                in_code = False
            else:
                in_code = True
            continue
        if in_code:
            code_buf.append(line)
            continue
        stripped = line.strip()
        if not stripped:
            continue
        m = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        if m:
            lvl = len(m.group(1))
            out.append(f"<h{lvl}>{html_lib.escape(m.group(2).strip())}</h{lvl}>")
            continue
        escaped = html_lib.escape(stripped)
        escaped = re.sub(
            r"!\[([^\]]*)\]\(([^)]+)\)",
            lambda mt: f'<img src="{mt.group(2)}" alt="{mt.group(1)}">',
            escaped,
        )
        out.append(f"<p>{escaped}</p>")
    if in_code and code_buf:
        out.append(f"<pre><code>{html_lib.escape(chr(10).join(code_buf))}</code></pre>")
    return _restore_markdown_math("\n".join(out), math_tokens)


def html_to_md(html_text: str) -> str:
    """Convert HTML to Markdown using the project's BeautifulSoup-based converter."""
    from .exporter import html_to_markdown

    return html_to_markdown(html_text)


# ---------------------------------------------------------------------------
# Pure-Python DOCX -> HTML / Markdown
# ---------------------------------------------------------------------------


def _extract_docx_styles(zf: zipfile.ZipFile) -> dict[str, dict[str, Any]]:
    """Parse ``word/styles.xml`` for style names, ``basedOn`` inheritance, ``outlineLvl``, and ``numPr``."""
    styles: dict[str, dict[str, Any]] = {}
    if "word/styles.xml" not in zf.namelist():
        return styles
    try:
        root = ET.fromstring(zf.read("word/styles.xml"))
    except (ET.ParseError, KeyError):
        return styles
    for style in root.findall(f"{_W_NS}style"):
        sid = style.attrib.get(f"{_W_NS}styleId", "")
        if not sid:
            continue
        name_el = style.find(f"{_W_NS}name")
        based_el = style.find(f"{_W_NS}basedOn")
        ppr = style.find(f"{_W_NS}pPr")
        outline_lvl: int | None = None
        num_id: str | None = None
        ilvl: int | None = None
        if ppr is not None:
            ol_el = ppr.find(f"{_W_NS}outlineLvl")
            if ol_el is not None:
                raw_ol = (ol_el.attrib.get(f"{_W_NS}val") or "").strip()
                if raw_ol.isdigit():
                    outline_lvl = int(raw_ol)
            num_pr = ppr.find(f"{_W_NS}numPr")
            if num_pr is not None:
                nid_el = num_pr.find(f"{_W_NS}numId")
                if nid_el is not None:
                    num_id = (nid_el.attrib.get(f"{_W_NS}val") or "").strip() or None
                il_el = num_pr.find(f"{_W_NS}ilvl")
                if il_el is not None:
                    raw_il = (il_el.attrib.get(f"{_W_NS}val") or "").strip()
                    if raw_il.isdigit():
                        ilvl = int(raw_il)
        styles[sid] = {
            "id": sid,
            "name": (name_el.attrib.get(f"{_W_NS}val", "") if name_el is not None else ""),
            "basedOn": (based_el.attrib.get(f"{_W_NS}val", "") if based_el is not None else ""),
            "outlineLvl": outline_lvl,
            "numId": num_id,
            "ilvl": ilvl,
        }
    return styles


def _extract_docx_numbering(zf: zipfile.ZipFile) -> dict[tuple[str, int], str]:
    """Parse ``word/numbering.xml`` and map ``(numId, ilvl)`` to ``'ul'`` or ``'ol'``."""
    result: dict[tuple[str, int], str] = {}
    if "word/numbering.xml" not in zf.namelist():
        return result
    try:
        root = ET.fromstring(zf.read("word/numbering.xml"))
    except (ET.ParseError, KeyError):
        return result

    def _fmt_to_kind(fmt: str) -> str:
        low = (fmt or "").strip().lower()
        if not low or low in ("bullet", "none"):
            return "ul"
        return "ol"

    abstract_levels: dict[str, dict[int, str]] = {}
    for abs_el in root.findall(f"{_W_NS}abstractNum"):
        abs_id = (abs_el.attrib.get(f"{_W_NS}abstractNumId") or "").strip()
        if not abs_id:
            continue
        lvl_map: dict[int, str] = {}
        for lvl in abs_el.findall(f"{_W_NS}lvl"):
            raw_ilvl = (lvl.attrib.get(f"{_W_NS}ilvl") or "").strip()
            if not raw_ilvl.isdigit():
                continue
            nf_el = lvl.find(f"{_W_NS}numFmt")
            fmt_val = nf_el.attrib.get(f"{_W_NS}val", "") if nf_el is not None else ""
            lvl_map[int(raw_ilvl)] = _fmt_to_kind(fmt_val)
        abstract_levels[abs_id] = lvl_map

    for num_el in root.findall(f"{_W_NS}num"):
        num_id = (num_el.attrib.get(f"{_W_NS}numId") or "").strip()
        if not num_id:
            continue
        abs_ref = num_el.find(f"{_W_NS}abstractNumId")
        abs_id = (abs_ref.attrib.get(f"{_W_NS}val") or "").strip() if abs_ref is not None else ""
        lvl_map = dict(abstract_levels.get(abs_id, {}))
        for ov in num_el.findall(f"{_W_NS}lvlOverride"):
            raw_ilvl = (ov.attrib.get(f"{_W_NS}ilvl") or "").strip()
            lvl_el = ov.find(f"{_W_NS}lvl")
            if raw_ilvl.isdigit() and lvl_el is not None:
                nf_el = lvl_el.find(f"{_W_NS}numFmt")
                if nf_el is not None:
                    lvl_map[int(raw_ilvl)] = _fmt_to_kind(nf_el.attrib.get(f"{_W_NS}val", ""))
        for ilvl, kind in lvl_map.items():
            result[(num_id, ilvl)] = kind
    return result


def _extract_docx_package_meta(
    source: Path,
) -> tuple[dict[str, str], dict[str, bytes], dict[str, str], dict[str, dict[str, Any]], dict[tuple[str, int], str]]:
    """Return ``(image_rels, resources, hyperlink_rels, styles_map, numbering_map)`` from a DOCX archive."""
    image_rels: dict[str, str] = {}
    hyperlink_rels: dict[str, str] = {}
    resources: dict[str, bytes] = {}
    styles_map: dict[str, dict[str, Any]] = {}
    numbering_map: dict[tuple[str, int], str] = {}
    try:
        with zipfile.ZipFile(source, "r") as zf:
            names = set(zf.namelist())
            for name in names:
                if name.startswith("word/media/") and not name.endswith("/"):
                    rel_key = name[len("word/"):]  # e.g. "media/image1.png"
                    resources[rel_key] = zf.read(name)
            if "word/_rels/document.xml.rels" in names:
                try:
                    root = ET.fromstring(zf.read("word/_rels/document.xml.rels"))
                except ET.ParseError:
                    root = None
                if root is not None:
                    for rel in root:
                        if not rel.tag.endswith("Relationship"):
                            continue
                        rid = rel.attrib.get("Id", "")
                        rtype = rel.attrib.get("Type", "")
                        target = (rel.attrib.get("Target") or "").strip()
                        target_mode = (rel.attrib.get("TargetMode") or "").strip().lower()
                        if not rid or not target:
                            continue
                        if rtype.endswith("/image"):
                            if target_mode == "external" or urlsplit(target).scheme:
                                continue
                            norm = target.lstrip("/")
                            if norm.startswith("word/"):
                                norm = norm[len("word/"):]
                            image_rels[rid] = norm
                        elif rtype.endswith("/hyperlink"):
                            if _SAFE_DOCX_HREF_RE.match(target):
                                hyperlink_rels[rid] = target
            styles_map = _extract_docx_styles(zf)
            numbering_map = _extract_docx_numbering(zf)
    except zipfile.BadZipFile as exc:
        raise ConversionError("DOCX 文件损坏或不是有效的 Word 文档") from exc
    return image_rels, resources, hyperlink_rels, styles_map, numbering_map


def _extract_docx_rels_and_media(source: Path) -> tuple[dict[str, str], dict[str, bytes], dict[str, str]]:
    """Return (image_rel_map, media_resources, hyperlink_rel_map) from a DOCX archive."""
    image_rels, resources, hyperlink_rels, _, _ = _extract_docx_package_meta(source)
    return image_rels, resources, hyperlink_rels


def _w_bool_enabled(rpr: ET.Element | None, tag: str) -> bool:
    """Evaluate OOXML toggle properties (w:b, w:i, w:u, w:strike) respecting explicit off values."""
    if rpr is None:
        return False
    el = rpr.find(f"{_W_NS}{tag}")
    if el is None:
        return False
    val = el.attrib.get(f"{_W_NS}val")
    if val is None:
        return True
    return val.strip().lower() not in ("0", "false", "off", "none")


def _is_alternate_content(elem: ET.Element) -> bool:
    return elem.tag == f"{_MC_NS}AlternateContent" or elem.tag.endswith("}AlternateContent")


def _split_alternate_content(elem: ET.Element) -> tuple[list[ET.Element], ET.Element | None]:
    choices: list[ET.Element] = []
    fallback: ET.Element | None = None
    for sub in elem:
        if sub.tag == f"{_MC_NS}Choice" or sub.tag.endswith("}Choice"):
            choices.append(sub)
        elif (sub.tag == f"{_MC_NS}Fallback" or sub.tag.endswith("}Fallback")) and fallback is None:
            fallback = sub
    return choices, fallback


def _mc_choice_supported(choice: ET.Element) -> bool:
    raw = (choice.attrib.get("Requires") or "").strip()
    if not raw:
        return True
    tokens = [tok.strip().lower() for tok in raw.split() if tok.strip()]
    return all(tok in _SUPPORTED_MC_PREFIXES for tok in tokens)


def _iter_effective_children(elem: ET.Element):
    """Iterate children while resolving ``mc:AlternateContent`` to supported Choice or Fallback."""
    for child in elem:
        if _is_alternate_content(child):
            choices, fallback = _split_alternate_content(child)
            picked = next((c for c in choices if _mc_choice_supported(c)), None)
            branch = picked if picked is not None else fallback
            if branch is not None:
                yield from _iter_effective_children(branch)
        else:
            yield child


def _extract_container_images_and_textboxes(
    container: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str],
    styles_map: dict[str, dict[str, Any]],
    numbering_map: dict[tuple[str, int], str],
    *,
    seen_txbx: set[int],
) -> tuple[list[str], list[str]]:
    """Extract DrawingML ``a:blip`` + VML ``v:imagedata`` images and nested ``w:txbxContent`` blocks."""
    images: list[str] = []
    textboxes: list[str] = []

    def _walk(node: ET.Element, cur_imgs: list[str], cur_txbxs: list[str], cur_seen: set[int]) -> None:
        tag = node.tag
        if _is_alternate_content(node):
            choices, fallback = _split_alternate_content(node)
            for choice in choices:
                if not _mc_choice_supported(choice):
                    continue
                trial_imgs: list[str] = []
                trial_txbxs: list[str] = []
                trial_seen = set(cur_seen)
                for sub in choice:
                    _walk(sub, trial_imgs, trial_txbxs, trial_seen)
                if trial_imgs or trial_txbxs:
                    cur_imgs.extend(trial_imgs)
                    cur_txbxs.extend(trial_txbxs)
                    cur_seen.update(trial_seen)
                    return
            if fallback is not None:
                for sub in fallback:
                    _walk(sub, cur_imgs, cur_txbxs, cur_seen)
            return
        if tag == f"{_W_NS}txbxContent":
            if id(node) in cur_seen:
                return
            cur_seen.add(id(node))
            inner_html = _docx_body_to_html(
                node,
                image_rels,
                hyperlink_rels,
                styles_map=styles_map,
                numbering_map=numbering_map,
                seen_txbx=cur_seen,
            )
            if inner_html.strip():
                cur_txbxs.append(f"<blockquote>{inner_html}</blockquote>")
            return
        if tag == f"{_A_NS}blip":
            rid = node.attrib.get(f"{_R_NS}embed") or node.attrib.get(f"{_R_NS}link")
            if rid and rid in image_rels:
                src = html_lib.escape(image_rels[rid], quote=True)
                cur_imgs.append(f'<img src="{src}" alt="">')
            return
        if tag == f"{_V_NS}imagedata" or tag.endswith("}imagedata") or tag == "imagedata":
            rid = (
                node.attrib.get(f"{_R_NS}id")
                or node.attrib.get(f"{_R_NS}embed")
                or node.attrib.get(f"{_O_NS}relid")
                or node.attrib.get("relid")
            )
            if rid and rid in image_rels:
                src = html_lib.escape(image_rels[rid], quote=True)
                cur_imgs.append(f'<img src="{src}" alt="">')
            return
        for sub in node:
            _walk(sub, cur_imgs, cur_txbxs, cur_seen)

    _walk(container, images, textboxes, seen_txbx)
    return images, textboxes


def _render_xml_run(
    elem: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str] | None = None,
    *,
    styles_map: dict[str, dict[str, Any]] | None = None,
    numbering_map: dict[tuple[str, int], str] | None = None,
    textbox_blocks: list[str] | None = None,
    seen_txbx: set[int] | None = None,
) -> str:
    """Render one ``<w:r>`` preserving exact child order across text, tabs, breaks, and images."""
    parts: list[str] = []
    rpr = elem.find(f"{_W_NS}rPr")
    bold = _w_bool_enabled(rpr, "b")
    italic = _w_bool_enabled(rpr, "i")
    underline = _w_bool_enabled(rpr, "u")
    strike = _w_bool_enabled(rpr, "strike")

    text_chunks: list[str] = []
    txbx_seen = seen_txbx if seen_txbx is not None else set()

    def _flush_text(target_parts: list[str], chunks: list[str]) -> None:
        if not chunks:
            return
        text = "".join(chunks)
        chunks.clear()
        if bold:
            text = f"<strong>{text}</strong>"
        if italic:
            text = f"<em>{text}</em>"
        if underline:
            text = f"<u>{text}</u>"
        if strike:
            text = f"<del>{text}</del>"
        target_parts.append(text)

    def _process_children(
        parent: ET.Element,
        target_parts: list[str],
        chunks: list[str],
        target_txbx: list[str] | None,
        cur_seen: set[int],
    ) -> None:
        for child in parent:
            if _is_alternate_content(child):
                _flush_text(target_parts, chunks)
                choices, fallback = _split_alternate_content(child)
                adopted = False
                for choice in choices:
                    if not _mc_choice_supported(choice):
                        continue
                    t_parts: list[str] = []
                    t_chunks: list[str] = []
                    t_txbx: list[str] = []
                    t_seen = set(cur_seen)
                    _process_children(choice, t_parts, t_chunks, t_txbx, t_seen)
                    _flush_text(t_parts, t_chunks)
                    if t_parts or t_txbx:
                        target_parts.extend(t_parts)
                        if target_txbx is not None and t_txbx:
                            target_txbx.extend(t_txbx)
                        cur_seen.update(t_seen)
                        adopted = True
                        break
                if not adopted and fallback is not None:
                    _process_children(fallback, target_parts, chunks, target_txbx, cur_seen)
                continue
            tag = child.tag
            if tag == f"{_W_NS}t" and child.text:
                chunks.append(html_lib.escape(child.text))
            elif tag == f"{_W_NS}tab":
                chunks.append("    ")
            elif tag == f"{_W_NS}br":
                chunks.append("<br>")
            elif tag in (f"{_W_NS}drawing", f"{_W_NS}pict"):
                _flush_text(target_parts, chunks)
                imgs, txbxs = _extract_container_images_and_textboxes(
                    child,
                    image_rels,
                    hyperlink_rels or {},
                    styles_map or {},
                    numbering_map or {},
                    seen_txbx=cur_seen,
                )
                target_parts.extend(imgs)
                if target_txbx is not None and txbxs:
                    target_txbx.extend(txbxs)

    _process_children(elem, parts, text_chunks, textbox_blocks, txbx_seen)
    _flush_text(parts, text_chunks)
    return "".join(parts)


def _match_heading_level_from_label(label: str) -> int | None:
    cleaned = (label or "").strip()
    if not cleaned:
        return None
    low = cleaned.lower()
    if low in ("title", "标题"):
        return 1
    hm = _HEADING_STYLE_RE.match(cleaned)
    if hm:
        raw_num = hm.group(1) or hm.group(2)
        if raw_num:
            return max(1, min(6, int(raw_num)))
    return None


def _resolve_paragraph_semantics(
    p_elem: ET.Element,
    *,
    style_name: str = "",
    styles_map: dict[str, dict[str, Any]] | None = None,
    numbering_map: dict[tuple[str, int], str] | None = None,
) -> tuple[int | None, str, int]:
    """Resolve ``(heading_level, list_kind, list_level)`` using pPr, ``styles.xml`` inheritance, and ``numbering.xml``."""
    ppr = p_elem.find(f"{_W_NS}pPr")
    styles = styles_map or {}
    numbering = numbering_map or {}

    style_id = ""
    if ppr is not None:
        pstyle = ppr.find(f"{_W_NS}pStyle")
        if pstyle is not None:
            style_id = (pstyle.attrib.get(f"{_W_NS}val") or "").strip()

    # 1. Direct paragraph outlineLvl (0..5 -> h1..h6; >= 6 e.g. 9 explicitly cancels heading inheritance)
    explicit_body_outline = False
    if ppr is not None:
        ol_el = ppr.find(f"{_W_NS}outlineLvl")
        if ol_el is not None:
            raw_ol = (ol_el.attrib.get(f"{_W_NS}val") or "").strip()
            if raw_ol.isdigit():
                ol_val = int(raw_ol)
                if 0 <= ol_val <= 5:
                    return ol_val + 1, "", 0
                if ol_val >= 6:
                    explicit_body_outline = True

    # 2. Direct style_name or style_id match, then walk styles.xml basedOn chain
    if not explicit_body_outline:
        for candidate in (style_name, style_id):
            lvl = _match_heading_level_from_label(candidate)
            if lvl is not None:
                return lvl, "", 0

    inherited_num_id: str | None = None
    inherited_ilvl: int = 0
    inherited_list_hint = ""
    cur_sid = style_id
    visited: set[str] = set()
    while cur_sid and cur_sid not in visited:
        visited.add(cur_sid)
        st_info = styles.get(cur_sid)
        if not st_info:
            break
        ol_val = st_info.get("outlineLvl")
        if isinstance(ol_val, int):
            if 0 <= ol_val <= 5 and not explicit_body_outline:
                return ol_val + 1, "", 0
            if ol_val >= 6:
                explicit_body_outline = True
        for candidate in (st_info.get("name", ""), st_info.get("id", "")):
            if not explicit_body_outline:
                lvl = _match_heading_level_from_label(candidate)
                if lvl is not None:
                    return lvl, "", 0
            low_c = candidate.strip().lower()
            if not inherited_list_hint:
                if "list number" in low_c or "listnumber" in low_c:
                    inherited_list_hint = "ol"
                elif "list bullet" in low_c or "listbullet" in low_c:
                    inherited_list_hint = "ul"
        if inherited_num_id is None and st_info.get("numId"):
            inherited_num_id = str(st_info["numId"])
            inherited_ilvl = int(st_info.get("ilvl") or 0)
        cur_sid = str(st_info.get("basedOn") or "").strip()

    # 3. Direct numPr or style-inherited numPr resolved via numbering.xml
    num_id: str | None = None
    ilvl = 0
    if ppr is not None:
        num_pr = ppr.find(f"{_W_NS}numPr")
        if num_pr is not None:
            nid_el = num_pr.find(f"{_W_NS}numId")
            if nid_el is not None:
                num_id = (nid_el.attrib.get(f"{_W_NS}val") or "").strip()
            il_el = num_pr.find(f"{_W_NS}ilvl")
            if il_el is not None:
                raw_il = (il_el.attrib.get(f"{_W_NS}val") or "").strip()
                if raw_il.isdigit():
                    ilvl = int(raw_il)
    if num_id is None and inherited_num_id is not None:
        num_id = inherited_num_id
        ilvl = inherited_ilvl

    # numId == "0" explicitly cancels list numbering & inherited list styles in OOXML.
    if num_id == "0":
        return None, "", 0
    if num_id:
        lkind = numbering.get((num_id, ilvl)) or numbering.get((num_id, 0)) or inherited_list_hint or "ul"
        return None, lkind, max(0, min(8, ilvl))

    low_style = (style_name or style_id).strip().lower()
    if "list number" in low_style or "listnumber" in low_style:
        return None, "ol", 0
    if "list bullet" in low_style or "listbullet" in low_style:
        return None, "ul", 0
    if inherited_list_hint:
        return None, inherited_list_hint, 0
    return None, "", 0


def _render_xml_paragraph(
    p_elem: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str],
    *,
    style_name: str = "",
    styles_map: dict[str, dict[str, Any]] | None = None,
    numbering_map: dict[tuple[str, int], str] | None = None,
    seen_txbx: set[int] | None = None,
) -> tuple[str, str, int, list[str]]:
    """Return ``(html_block, list_kind, list_level, textbox_blocks)``."""
    inner_parts: list[str] = []
    textbox_blocks: list[str] = []
    txbx_seen = seen_txbx if seen_txbx is not None else set()

    def _walk_p_children(
        parent: ET.Element,
        target_parts: list[str],
        target_txbx: list[str],
        cur_seen: set[int],
    ) -> None:
        for child in parent:
            if _is_alternate_content(child):
                choices, fallback = _split_alternate_content(child)
                adopted = False
                for choice in choices:
                    if not _mc_choice_supported(choice):
                        continue
                    t_parts: list[str] = []
                    t_txbx: list[str] = []
                    t_seen = set(cur_seen)
                    _walk_p_children(choice, t_parts, t_txbx, t_seen)
                    if "".join(t_parts).strip() or t_txbx:
                        target_parts.extend(t_parts)
                        target_txbx.extend(t_txbx)
                        cur_seen.update(t_seen)
                        adopted = True
                        break
                if not adopted and fallback is not None:
                    _walk_p_children(fallback, target_parts, target_txbx, cur_seen)
                continue
            if child.tag == f"{_W_NS}r":
                target_parts.append(
                    _render_xml_run(
                        child,
                        image_rels,
                        hyperlink_rels,
                        styles_map=styles_map,
                        numbering_map=numbering_map,
                        textbox_blocks=target_txbx,
                        seen_txbx=cur_seen,
                    )
                )
            elif child.tag == f"{_W_NS}hyperlink":
                rid = child.attrib.get(f"{_R_NS}id", "")
                href = hyperlink_rels.get(rid, "")
                link_parts: list[str] = []
                _walk_p_children(child, link_parts, target_txbx, cur_seen)
                link_inner = "".join(link_parts)
                if href and link_inner:
                    target_parts.append(f'<a href="{html_lib.escape(href, quote=True)}">{link_inner}</a>')
                elif link_inner:
                    target_parts.append(link_inner)

    _walk_p_children(p_elem, inner_parts, textbox_blocks, txbx_seen)

    inner = "".join(inner_parts).strip()
    if not inner:
        return "", "", 0, textbox_blocks

    heading_level, list_kind, list_level = _resolve_paragraph_semantics(
        p_elem,
        style_name=style_name,
        styles_map=styles_map,
        numbering_map=numbering_map,
    )
    if heading_level is not None:
        return f"<h{heading_level}>{inner}</h{heading_level}>", "", 0, textbox_blocks
    if list_kind:
        return f"<li>{inner}</li>", list_kind, list_level, textbox_blocks
    return f"<p>{inner}</p>", "", 0, textbox_blocks


def _render_xml_table(
    tbl_elem: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str],
    *,
    styles_map: dict[str, dict[str, Any]] | None = None,
    numbering_map: dict[tuple[str, int], str] | None = None,
    seen_txbx: set[int] | None = None,
) -> str:
    rows_html: list[str] = []
    for row_idx, tr in enumerate(tbl_elem.findall(f"{_W_NS}tr")):
        cells_html: list[str] = []
        cell_tag = "th" if row_idx == 0 else "td"
        for tc in tr.findall(f"{_W_NS}tc"):
            tcpr = tc.find(f"{_W_NS}tcPr")
            colspan_attr = ""
            if tcpr is not None:
                gs = tcpr.find(f"{_W_NS}gridSpan")
                if gs is not None:
                    val = gs.attrib.get(f"{_W_NS}val", "")
                    if val.isdigit() and int(val) > 1:
                        colspan_attr = f' colspan="{val}"'
            cell_inner = _docx_body_to_html(
                tc,
                image_rels,
                hyperlink_rels,
                styles_map=styles_map,
                numbering_map=numbering_map,
                seen_txbx=seen_txbx,
            )
            cells_html.append(f"<{cell_tag}{colspan_attr}>{cell_inner}</{cell_tag}>")
        if cells_html:
            rows_html.append(f"<tr>{''.join(cells_html)}</tr>")
    if not rows_html:
        return ""
    return f"<table>{''.join(rows_html)}</table>"


def _docx_body_to_html(
    body_elem: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str],
    style_by_elem: dict[Any, str] | None = None,
    *,
    styles_map: dict[str, dict[str, Any]] | None = None,
    numbering_map: dict[tuple[str, int], str] | None = None,
    seen_txbx: set[int] | None = None,
) -> str:
    blocks: list[str] = []
    # Stack of [ilvl, list_tag, li_open] so nested <ul>/<ol> stays legally nested inside the parent <li>.
    list_stack: list[list[Any]] = []
    txbx_seen = seen_txbx if seen_txbx is not None else set()

    def close_one_list() -> None:
        _, tag, li_open = list_stack.pop()
        if li_open:
            blocks.append("</li>")
        blocks.append(f"</{tag}>")

    def close_all_lists() -> None:
        while list_stack:
            close_one_list()

    def append_list_item(target_lvl: int, target_kind: str, item_block: str) -> None:
        # Strip outer <li>...</li> so we keep <li> open for potential deeper child lists.
        item_inner = item_block
        if item_inner.startswith("<li>") and item_inner.endswith("</li>"):
            item_inner = item_inner[4:-5]
        while list_stack and list_stack[-1][0] > target_lvl:
            close_one_list()
        if list_stack and list_stack[-1][0] == target_lvl:
            if list_stack[-1][1] != target_kind:
                close_one_list()
            elif list_stack[-1][2]:
                blocks.append("</li>")
                list_stack[-1][2] = False
        if not list_stack or list_stack[-1][0] < target_lvl:
            if list_stack and not list_stack[-1][2]:
                blocks.append("<li>")
                list_stack[-1][2] = True
            blocks.append(f"<{target_kind}>")
            list_stack.append([target_lvl, target_kind, False])
        blocks.append(f"<li>{item_inner}")
        list_stack[-1][2] = True

    def _process_node(child: ET.Element) -> None:
        if _is_alternate_content(child):
            choices, fallback = _split_alternate_content(child)
            for choice in choices:
                if not _mc_choice_supported(choice):
                    continue
                trial_seen = set(txbx_seen)
                trial_html = _docx_body_to_html(
                    choice,
                    image_rels,
                    hyperlink_rels,
                    style_by_elem,
                    styles_map=styles_map,
                    numbering_map=numbering_map,
                    seen_txbx=trial_seen,
                )
                if trial_html.strip():
                    close_all_lists()
                    txbx_seen.update(trial_seen)
                    blocks.append(trial_html)
                    return
            if fallback is not None:
                for sub in fallback:
                    _process_node(sub)
            return
        if child.tag == f"{_W_NS}p":
            sname = (style_by_elem or {}).get(child, "")
            block, lkind, llvl, txbxs = _render_xml_paragraph(
                child,
                image_rels,
                hyperlink_rels,
                style_name=sname,
                styles_map=styles_map,
                numbering_map=numbering_map,
                seen_txbx=txbx_seen,
            )
            if block:
                if lkind:
                    append_list_item(llvl, lkind, block)
                else:
                    close_all_lists()
                    blocks.append(block)
            if txbxs:
                close_all_lists()
                blocks.extend(txbxs)
        elif child.tag == f"{_W_NS}tbl":
            close_all_lists()
            tbl_html = _render_xml_table(
                child,
                image_rels,
                hyperlink_rels,
                styles_map=styles_map,
                numbering_map=numbering_map,
                seen_txbx=txbx_seen,
            )
            if tbl_html:
                blocks.append(tbl_html)
        elif child.tag == f"{_W_NS}sdt":
            sdt_content = child.find(f"{_W_NS}sdtContent")
            if sdt_content is not None:
                close_all_lists()
                inner = _docx_body_to_html(
                    sdt_content,
                    image_rels,
                    hyperlink_rels,
                    style_by_elem,
                    styles_map=styles_map,
                    numbering_map=numbering_map,
                    seen_txbx=txbx_seen,
                )
                if inner:
                    blocks.append(inner)
        elif child.tag == f"{_W_NS}txbxContent":
            if id(child) not in txbx_seen:
                txbx_seen.add(id(child))
                close_all_lists()
                inner = _docx_body_to_html(
                    child,
                    image_rels,
                    hyperlink_rels,
                    styles_map=styles_map,
                    numbering_map=numbering_map,
                    seen_txbx=txbx_seen,
                )
                if inner.strip():
                    blocks.append(f"<blockquote>{inner}</blockquote>")

    for child in body_elem:
        _process_node(child)
    close_all_lists()
    return "\n".join(blocks)


def split_docx_html_chapters(html_body: str, default_title: str) -> list[ChapterSpec]:
    """Split converted DOCX HTML into chapters when it contains >= 2 top-level ``<h1>`` headings."""
    soup = BeautifulSoup(html_body, "html.parser")
    root = soup.body if soup.body is not None else soup
    top_nodes = [node for node in root.contents if str(node).strip()]
    h1_indices = [
        idx for idx, node in enumerate(top_nodes)
        if getattr(node, "name", None) and str(node.name).lower() == "h1"
    ]
    if len(h1_indices) < 2:
        first_title = default_title
        if h1_indices:
            t = top_nodes[h1_indices[0]].get_text(" ", strip=True)
            if t:
                first_title = t[:120]
        return [ChapterSpec(title=first_title, html=html_body, order=0, id_hint="docx-0")]

    chapters: list[ChapterSpec] = []
    if h1_indices[0] > 0:
        pre_html = "\n".join(str(n) for n in top_nodes[: h1_indices[0]]).strip()
        if pre_html:
            chapters.append(
                ChapterSpec(
                    title=f"{default_title}（前言）",
                    html=pre_html,
                    order=len(chapters),
                    id_hint="docx-pre",
                )
            )
    for pos, start_idx in enumerate(h1_indices):
        end_idx = h1_indices[pos + 1] if pos + 1 < len(h1_indices) else len(top_nodes)
        chunk_nodes = top_nodes[start_idx:end_idx]
        chunk_html = "\n".join(str(n) for n in chunk_nodes).strip()
        if not chunk_html:
            continue
        heading_text = chunk_nodes[0].get_text(" ", strip=True)[:120] or f"第 {pos + 1} 章"
        chapters.append(
            ChapterSpec(
                title=heading_text,
                html=chunk_html,
                order=len(chapters),
                id_hint=f"docx-h1-{pos}",
            )
        )
    if not chapters:
        return [ChapterSpec(title=default_title, html=html_body, order=0, id_hint="docx-0")]
    return chapters


def _convert_docx_html(source: Path) -> tuple[str, dict[str, bytes]]:
    image_rels, resources, hyperlink_rels, styles_map, numbering_map = _extract_docx_package_meta(source)

    html_body = ""
    try:
        from docx import Document as DocxDocument

        doc = DocxDocument(str(source))
        style_map = {p._element: (p.style.name if p.style else "") for p in doc.paragraphs}
        html_body = _docx_body_to_html(
            doc.element.body,
            image_rels,
            hyperlink_rels,
            style_map,
            styles_map=styles_map,
            numbering_map=numbering_map,
        )
    except Exception:
        # Fallback for minimal/synthetic OOXML packages (e.g. without [Content_Types].xml)
        try:
            with zipfile.ZipFile(source, "r") as zf:
                raw_xml = zf.read("word/document.xml")
            root = ET.fromstring(raw_xml)
            body = root.find(f"{_W_NS}body")
            if body is None:
                raise ConversionError("DOCX 文档缺少正文节点")
            html_body = _docx_body_to_html(
                body,
                image_rels,
                hyperlink_rels,
                styles_map=styles_map,
                numbering_map=numbering_map,
            )
        except ConversionError:
            raise
        except Exception as exc:
            raise ConversionError(f"无法解析 DOCX 文档：{exc}") from exc

    if not html_body.strip():
        raise ConversionError("DOCX 文档没有可提取的正文内容")
    return html_body, resources


def convert_docx(source: Path, target: str) -> tuple[bytes, dict[str, bytes]]:
    """Convert a .docx file to HTML or Markdown in pure Python."""
    html_body, resources = _convert_docx_html(source)
    if target == "md":
        md = html_to_md(html_body)
        return md.encode("utf-8"), resources
    return html_body.encode("utf-8"), resources


def convert_docx_chapters(source: Path, target: str) -> tuple[list[ChapterSpec], dict[str, bytes]]:
    """Convert a .docx file into multi-chapter specs (split on H1 when >= 2 H1 headings)."""
    html_body, resources = _convert_docx_html(source)
    chapters = split_docx_html_chapters(html_body, source.stem or "document")
    if target == "md":
        for ch in chapters:
            ch.markdown = html_to_md(ch.html if isinstance(ch.html, str) else ch.html.decode("utf-8", "replace"))
    return chapters, resources


# ---------------------------------------------------------------------------
# Pure-Python EPUB -> HTML / Markdown (single & multi-chapter)
# ---------------------------------------------------------------------------


def _normalize_epub_href(base_href: str, rel_href: str) -> str:
    clean = unquote(rel_href.split("#", 1)[0].split("?", 1)[0]).strip()
    if not clean:
        return ""
    base_dir = posixpath.dirname(base_href)
    joined = posixpath.normpath(posixpath.join(base_dir, clean)) if base_dir else posixpath.normpath(clean)
    return joined.lstrip("/")


def _rewrite_epub_media_refs(body, item_name: str, resources: dict[str, bytes]) -> None:
    """Rewrite ``<img>`` ``src`` and SVG ``<image>`` ``href`` / ``xlink:href`` to resource keys."""
    def _resolve_resource(raw_ref: str) -> str | None:
        ref = (raw_ref or "").strip()
        if not ref or ref.startswith(("data:", "http:", "https:", "//", "#")):
            return None
        resolved = _normalize_epub_href(item_name, ref)
        if resolved in resources:
            return resolved
        # Suffix path match before basename fallback to avoid cross-directory same-name collisions
        for key in resources:
            if key.endswith("/" + resolved) or resolved.endswith("/" + key):
                return key
        basename = Path(resolved).name
        if basename in resources:
            return basename
        matches = [key for key in resources if Path(key).name == basename]
        if len(matches) == 1:
            return matches[0]
        return matches[0] if matches else None

    for img in body.find_all("img"):
        mapped = _resolve_resource(img.get("src") or "")
        if mapped:
            img["src"] = mapped

    # Rewrite SVG cover / diagram <image href="..."> and <image xlink:href="..."> (P2-5)
    for svg_img in body.find_all("image"):
        for attr in ("xlink:href", "href"):
            val = svg_img.get(attr)
            if not val:
                continue
            mapped = _resolve_resource(val)
            if mapped:
                svg_img[attr] = mapped


def _extract_epub_toc_from_zip(zf: zipfile.ZipFile) -> dict[str, str]:
    """Parse NCX and EPUB3 NAV files directly from the EPUB archive for chapter titles.

    Stores normalized full/relative paths only (never pollutes the primary map with
    ambiguous basenames such as ``index.xhtml``).
    """
    titles: dict[str, str] = {}
    names = zf.namelist()

    # 1. EPUB3 NAV XHTML
    for name in names:
        low = name.lower()
        if not low.endswith((".xhtml", ".html", ".htm")):
            continue
        if "nav" not in Path(low).name and "toc" not in Path(low).name:
            continue
        try:
            soup = BeautifulSoup(zf.read(name).decode("utf-8", "replace"), "html.parser")
        except Exception:
            continue
        nav_nodes = soup.find_all("nav")
        if not nav_nodes:
            continue
        for nav in nav_nodes:
            for a in nav.find_all("a", href=True):
                label = re.sub(r"\s+", " ", a.get_text(" ", strip=True)).strip()
                resolved = _normalize_epub_href(name, str(a["href"]))
                if label and resolved and resolved not in titles:
                    titles[resolved] = label

    # 2. EPUB2 NCX
    for name in names:
        if not name.lower().endswith(".ncx"):
            continue
        try:
            root = ET.fromstring(zf.read(name))
        except Exception:
            continue
        for nav_point in root.iter():
            if not nav_point.tag.endswith("navPoint"):
                continue
            label_text = ""
            content_src = ""
            for child in nav_point:
                if child.tag.endswith("navLabel"):
                    for sub in child.iter():
                        if sub.tag.endswith("text") and sub.text and sub.text.strip():
                            label_text = re.sub(r"\s+", " ", sub.text.strip())
                            break
                elif child.tag.endswith("content"):
                    content_src = (child.attrib.get("src") or "").strip()
            if label_text and content_src:
                resolved = _normalize_epub_href(name, content_src)
                if resolved and resolved not in titles:
                    titles[resolved] = label_text

    return titles


def _flatten_ebooklib_toc(toc_items: Any, out: dict[str, str]) -> None:
    if not toc_items:
        return
    for entry in toc_items:
        if isinstance(entry, (list, tuple)):
            if entry:
                head = entry[0]
                href = getattr(head, "href", None)
                title = getattr(head, "title", None)
                if href and title:
                    norm = _normalize_epub_href("", str(href))
                    if norm and norm not in out:
                        out[norm] = str(title).strip()
                if len(entry) > 1:
                    _flatten_ebooklib_toc(entry[1], out)
        else:
            href = getattr(entry, "href", None)
            title = getattr(entry, "title", None)
            if href and title:
                norm = _normalize_epub_href("", str(href))
                if norm and norm not in out:
                    out[norm] = str(title).strip()


def _extract_epub_chapter_title(soup: BeautifulSoup, item_name: str, toc_titles: dict[str, str], index: int) -> str:
    norm = item_name.lstrip("/")
    # 1. Exact normalized path match
    if norm in toc_titles:
        return toc_titles[norm][:120]
    # 2. Strict path-suffix match (handles OPF prefix difference like OEBPS/part2/index.xhtml vs part2/index.xhtml)
    suffix_matches = [
        (len(key), val)
        for key, val in toc_titles.items()
        if key.endswith("/" + norm) or norm.endswith("/" + key)
    ]
    if suffix_matches:
        suffix_matches.sort(key=lambda item: item[0], reverse=True)
        return suffix_matches[0][1][:120]
    # 3. Basename fallback ONLY when unambiguous across the TOC
    base = Path(norm).name
    base_matches = [val for key, val in toc_titles.items() if Path(key).name == base]
    if len(base_matches) == 1:
        return base_matches[0][:120]
    body = soup.body if soup.body is not None else soup
    for h_tag in ("h1", "h2", "h3"):
        heading = body.find(h_tag)
        if heading is not None:
            text = re.sub(r"\s+", " ", heading.get_text(" ", strip=True)).strip()
            if text:
                return text[:120]
    title_el = soup.find("title")
    if title_el is not None:
        text = re.sub(r"\s+", " ", title_el.get_text(" ", strip=True)).strip()
        if text:
            return text[:120]
    return f"第 {index} 章"


def _extract_epub_nav_ids_from_zip(zf: zipfile.ZipFile) -> set[str]:
    """Return OPF manifest item IDs explicitly carrying the ``nav`` property."""
    nav_ids: set[str] = set()
    for name in zf.namelist():
        if not name.lower().endswith(".opf"):
            continue
        try:
            opf_root = ET.fromstring(zf.read(name))
        except Exception:
            continue
        for el in opf_root.iter():
            if el.tag.endswith("item"):
                iid = (el.attrib.get("id") or "").strip()
                props = (el.attrib.get("properties") or "").lower().split()
                if iid and "nav" in props:
                    nav_ids.add(iid)
    return nav_ids


def convert_epub_chapters(source: Path, target: str) -> tuple[list[ChapterSpec], dict[str, bytes]]:
    """Convert an .epub file into spine-ordered multi-chapter specs using NCX/NAV titles."""
    resources: dict[str, bytes] = {}
    chapters: list[ChapterSpec] = []
    toc_titles: dict[str, str] = {}
    opf_nav_ids: set[str] = set()

    try:
        with zipfile.ZipFile(source, "r") as zf:
            toc_titles.update(_extract_epub_toc_from_zip(zf))
            opf_nav_ids.update(_extract_epub_nav_ids_from_zip(zf))
    except zipfile.BadZipFile as exc:
        raise ConversionError("EPUB 文件损坏或不是有效的电子书档案") from exc

    used_ebooklib = False
    try:
        import ebooklib
        from ebooklib import epub

        book = epub.read_epub(str(source), options={"ignore_ncx": False})
        used_ebooklib = True
        _flatten_ebooklib_toc(getattr(book, "toc", None), toc_titles)

        # 1. Collect all image/media items
        for item in book.get_items():
            itype = item.get_type()
            media_type = (getattr(item, "media_type", "") or "").lower()
            if itype == ebooklib.ITEM_IMAGE or media_type.startswith("image/"):
                name = (item.get_name() or "").lstrip("/")
                if name:
                    blob = item.get_content()
                    if blob:
                        resources[name] = blob

        # 2. Read spine documents in order
        ordered_items = []
        seen_ids: set[str] = set()
        raw_spine = list(getattr(book, "spine", []) or [])
        for spine_entry in raw_spine:
            item_id = spine_entry[0] if isinstance(spine_entry, (list, tuple)) else str(spine_entry)
            if not item_id or item_id in seen_ids:
                continue
            item = book.get_item_with_id(item_id)
            if item is None:
                continue
            item_props = [str(p).lower() for p in (getattr(item, "properties", None) or [])]
            is_nav_item = (
                item.get_type() == ebooklib.ITEM_NAVIGATION
                or "nav" in item_props
                or item_id in opf_nav_ids
            )
            if is_nav_item and len(raw_spine) > 1:
                continue
            if item.get_type() == ebooklib.ITEM_DOCUMENT:
                ordered_items.append(item)
                seen_ids.add(item_id)
        if not ordered_items:
            ordered_items = list(book.get_items_of_type(ebooklib.ITEM_DOCUMENT))

        for item in ordered_items:
            raw = item.get_content()
            if not raw:
                continue
            text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
            item_name = (item.get_name() or "").lstrip("/")
            soup = BeautifulSoup(text, "html.parser")
            ch_title = _extract_epub_chapter_title(soup, item_name, toc_titles, len(chapters) + 1)
            for tag in soup.select("script, style, link, meta, base, title"):
                tag.decompose()
            body = soup.body if soup.body is not None else soup
            _rewrite_epub_media_refs(body, item_name, resources)
            fragment = body.decode_contents().strip()
            plain_text = body.get_text(" ", strip=True)
            if not plain_text and not body.find(["img", "svg", "image", "video", "audio"]):
                continue
            if fragment:
                chapters.append(
                    ChapterSpec(
                        title=ch_title,
                        html=fragment,
                        order=len(chapters),
                        id_hint=item_name or f"epub-{len(chapters)}",
                    )
                )
    except Exception as exc:
        if used_ebooklib and chapters:
            pass
        else:
            # Fallback: parse OPF spine / zipfile directly for XHTML/HTML + images
            try:
                with zipfile.ZipFile(source, "r") as zf:
                    zip_files = {info.filename.lstrip("/"): info for info in zf.infolist() if not info.is_dir()}
                    for fname, info in sorted(zip_files.items()):
                        if fname.lower().endswith((".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg")):
                            resources[fname] = zf.read(info)

                    # Resolve OPF spine order if available
                    spine_paths: list[str] = []
                    opf_name = next((n for n in zip_files if n.lower().endswith(".opf")), "")
                    if opf_name:
                        try:
                            opf_root = ET.fromstring(zf.read(zip_files[opf_name]))
                            manifest_map: dict[str, tuple[str, str]] = {}
                            for el in opf_root.iter():
                                if el.tag.endswith("item"):
                                    iid = el.attrib.get("id", "")
                                    href = el.attrib.get("href", "")
                                    props = (el.attrib.get("properties") or "").lower()
                                    if iid and href:
                                        manifest_map[iid] = (_normalize_epub_href(opf_name, href), props)
                            itemrefs = [el.attrib.get("idref", "") for el in opf_root.iter() if el.tag.endswith("itemref")]
                            for idref in itemrefs:
                                entry = manifest_map.get(idref)
                                if not entry:
                                    continue
                                rel_doc, props = entry
                                if "nav" in props.split() and len(itemrefs) > 1:
                                    continue
                                if rel_doc in zip_files:
                                    spine_paths.append(rel_doc)
                        except Exception:
                            spine_paths = []

                    if not spine_paths:
                        spine_paths = [
                            fname for fname in sorted(zip_files)
                            if fname.lower().endswith((".xhtml", ".html", ".htm"))
                            and "nav" not in Path(fname.lower()).name
                        ]

                    for fname in spine_paths:
                        soup = BeautifulSoup(zf.read(zip_files[fname]).decode("utf-8", "replace"), "html.parser")
                        ch_title = _extract_epub_chapter_title(soup, fname, toc_titles, len(chapters) + 1)
                        for tag in soup.select("script, style, link, meta, base, title"):
                            tag.decompose()
                        body = soup.body if soup.body is not None else soup
                        _rewrite_epub_media_refs(body, fname, resources)
                        frag = body.decode_contents().strip()
                        plain_text = body.get_text(" ", strip=True)
                        if not plain_text and not body.find(["img", "svg", "image", "video", "audio"]):
                            continue
                        if frag:
                            chapters.append(
                                ChapterSpec(
                                    title=ch_title,
                                    html=frag,
                                    order=len(chapters),
                                    id_hint=fname,
                                )
                            )
            except Exception as zip_exc:
                raise ConversionError(f"无法解析 EPUB 文档：{exc or zip_exc}") from zip_exc

    if not chapters:
        raise ConversionError("EPUB 文档没有可提取的正文内容")

    if target == "md":
        for ch in chapters:
            ch.markdown = html_to_md(ch.html if isinstance(ch.html, str) else ch.html.decode("utf-8", "replace"))
    return chapters, resources


def convert_epub(source: Path, target: str) -> tuple[bytes, dict[str, bytes]]:
    """Convert an .epub file to combined HTML or Markdown in pure Python."""
    chapters, resources = convert_epub_chapters(source, "html")
    combined = "\n".join(
        f"<section>{ch.html if isinstance(ch.html, str) else ch.html.decode('utf-8', 'replace')}</section>"
        for ch in chapters
    ).strip()
    if not combined:
        raise ConversionError("EPUB 文档没有可提取的正文内容")
    if target == "md":
        return html_to_md(combined).encode("utf-8"), resources
    return combined.encode("utf-8"), resources


# ---------------------------------------------------------------------------
# Pure-Python Export Writers (when pandoc is absent or for PDF via PyMuPDF)
# ---------------------------------------------------------------------------


def _inline_html_images_from_dir(html_text: str, base_dir: Path) -> str:
    """Replace local relative / file:// image srcs in HTML with data URLs."""
    soup = BeautifulSoup(html_text, "html.parser")
    for img in soup.find_all("img"):
        src = (img.get("src") or "").strip()
        if not src or src.startswith(("data:", "http:", "https:", "//")):
            continue
        if src.startswith("file:"):
            cand = Path(unquote(urlsplit(src).path))
        else:
            cand = (base_dir / unquote(src.split("?", 1)[0].split("#", 1)[0])).resolve()
        if cand.is_file():
            try:
                blob = cand.read_bytes()
                mime = mimetypes.guess_type(cand.name)[0] or "application/octet-stream"
                img["src"] = f"data:{mime};base64,{base64.b64encode(blob).decode('ascii')}"
            except OSError:
                pass
    return str(soup)


def _wrap_standalone_html(title: str, body_html: str) -> str:
    safe_title = html_lib.escape(title or "Document")
    return (
        "<!DOCTYPE html>\n"
        '<html lang="zh-CN">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        f"<title>{safe_title}</title>\n"
        f"<style>{_EXPORT_CSS}</style>\n"
        "</head>\n"
        f"<body>\n{body_html}\n</body>\n"
        "</html>\n"
    )


def _export_html_pure(html_body: str, title: str, base_dir: Path, dest: Path) -> Path:
    inlined = _inline_html_images_from_dir(html_body, base_dir)
    dest.write_text(_wrap_standalone_html(title, inlined), encoding="utf-8")
    return dest


def _export_txt_pure(html_body: str, dest: Path) -> Path:
    soup = BeautifulSoup(html_body, "html.parser")
    for tag in soup.select("script, style"):
        tag.decompose()
    text = soup.get_text("\n")
    lines = [line.rstrip() for line in text.splitlines()]
    compact = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip() + "\n"
    dest.write_text(compact, encoding="utf-8")
    return dest


def _export_docx_pure(html_body: str, title: str, base_dir: Path, dest: Path) -> Path:
    try:
        from docx import Document as DocxDocument
        from docx.shared import Inches
    except ImportError as exc:
        raise ConversionError("DOCX 导出需要 python-docx 或 pandoc") from exc

    doc = DocxDocument()
    soup = BeautifulSoup(html_body, "html.parser")
    body = soup.body if soup.body is not None else soup

    def add_inline(paragraph, node) -> None:
        if isinstance(node, str):
            text = str(node)
            if text:
                paragraph.add_run(text)
            return
        name = (getattr(node, "name", "") or "").lower()
        if name == "br":
            paragraph.add_run("\n")
        elif name == "img":
            src = (node.get("src") or "").strip()
            img_bytes: bytes | None = None
            if src.startswith("data:"):
                _, _, payload = src.partition(",")
                try:
                    img_bytes = base64.b64decode(payload)
                except Exception:
                    img_bytes = None
            elif src and not src.startswith(("http:", "https:", "//")):
                cand = (base_dir / unquote(src.split("?", 1)[0].split("#", 1)[0])).resolve()
                if cand.is_file():
                    try:
                        img_bytes = cand.read_bytes()
                    except OSError:
                        img_bytes = None
            if img_bytes:
                try:
                    paragraph.add_run().add_picture(io.BytesIO(img_bytes), width=Inches(5.5))
                except Exception:
                    alt = (node.get("alt") or "").strip()
                    if alt:
                        paragraph.add_run(f"[图片: {alt}]")
        elif name in ("strong", "b"):
            run = paragraph.add_run(node.get_text())
            run.bold = True
        elif name in ("em", "i"):
            run = paragraph.add_run(node.get_text())
            run.italic = True
        elif name == "code":
            run = paragraph.add_run(node.get_text())
            run.font.name = "Courier New"
        else:
            for child in node.children:
                add_inline(paragraph, child)

    def walk_block(container) -> None:
        for child in container.children:
            if isinstance(child, str):
                text = child.strip()
                if text:
                    doc.add_paragraph(text)
                continue
            name = (getattr(child, "name", "") or "").lower()
            if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
                level = min(int(name[1]), 4)
                doc.add_heading(child.get_text(" ", strip=True), level=level)
            elif name == "p":
                p = doc.add_paragraph()
                for sub in child.children:
                    add_inline(p, sub)
            elif name in ("ul", "ol"):
                style = "List Bullet" if name == "ul" else "List Number"
                for li in child.find_all("li", recursive=False):
                    p = doc.add_paragraph(style=style)
                    for sub in li.children:
                        add_inline(p, sub)
            elif name == "pre":
                p = doc.add_paragraph()
                run = p.add_run(child.get_text())
                run.font.name = "Courier New"
            elif name == "blockquote":
                p = doc.add_paragraph(child.get_text(" ", strip=True))
                p.paragraph_format.left_indent = Inches(0.4)
            elif name == "table":
                trs = child.find_all("tr")
                if trs:
                    max_cols = max((len(tr.find_all(["th", "td"])) for tr in trs), default=0)
                    if max_cols > 0:
                        table = doc.add_table(rows=len(trs), cols=max_cols)
                        for r_i, tr in enumerate(trs):
                            cells = tr.find_all(["th", "td"])
                            for c_i, cell in enumerate(cells[:max_cols]):
                                table.cell(r_i, c_i).text = cell.get_text(" ", strip=True)
            elif name in ("section", "article", "div", "figure", "main"):
                walk_block(child)
            elif name == "img":
                p = doc.add_paragraph()
                add_inline(p, child)

    walk_block(body)
    if not doc.paragraphs and not doc.tables:
        doc.add_paragraph(title or "")
    doc.save(str(dest))
    return dest


def _export_epub_pure(html_body: str, title: str, base_dir: Path, dest: Path) -> Path:
    try:
        from ebooklib import epub
    except ImportError as exc:
        raise ConversionError("EPUB 导出需要 ebooklib 或 pandoc") from exc

    book = epub.EpubBook()
    book.set_identifier(f"learning-library-{uuid.uuid4().hex}")
    book.set_title(title or "Document")
    book.set_language("zh")

    soup = BeautifulSoup(html_body, "html.parser")
    body = soup.body if soup.body is not None else soup
    added_images: dict[str, str] = {}
    img_idx = 0
    for img in body.find_all("img"):
        src = (img.get("src") or "").strip()
        if not src or src.startswith(("http:", "https:", "//")):
            continue
        blob: bytes | None = None
        ext = ".png"
        if src.startswith("data:"):
            header, _, payload = src.partition(",")
            mime = header[5:].split(";", 1)[0].strip().lower()
            ext = mimetypes.guess_extension(mime) or ".png"
            try:
                blob = base64.b64decode(payload)
            except Exception:
                blob = None
        else:
            cand = (base_dir / unquote(src.split("?", 1)[0].split("#", 1)[0])).resolve()
            if cand.is_file():
                try:
                    blob = cand.read_bytes()
                    ext = cand.suffix or ".png"
                except OSError:
                    blob = None
        if blob:
            key = src
            if key not in added_images:
                img_idx += 1
                rel_name = f"images/img_{img_idx}{ext}"
                mime = mimetypes.guess_type(rel_name)[0] or "image/png"
                ep_img = epub.EpubItem(
                    uid=f"img_{img_idx}",
                    file_name=rel_name,
                    media_type=mime,
                    content=blob,
                )
                book.add_item(ep_img)
                added_images[key] = rel_name
            img["src"] = added_images[key]

    style_item = epub.EpubItem(
        uid="style_default",
        file_name="style/default.css",
        media_type="text/css",
        content=_EXPORT_CSS.encode("utf-8"),
    )
    book.add_item(style_item)

    chapter = epub.EpubHtml(title=title or "Document", file_name="chap_01.xhtml", lang="zh")
    chapter.content = f"<h1>{html_lib.escape(title or 'Document')}</h1>\n{body.decode_contents()}"
    chapter.add_item(style_item)
    book.add_item(chapter)

    book.toc = (chapter,)
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    book.spine = ["nav", chapter]
    epub.write_epub(str(dest), book, {})
    return dest


def _export_pdf_pure(html_body: str, title: str, base_dir: Path, dest: Path) -> Path:
    try:
        import pymupdf
    except ImportError:
        try:
            import fitz as pymupdf  # type: ignore[no-redef]
        except ImportError as exc:
            raise ConversionError("PDF 导出需要 PyMuPDF 运行时或 pandoc + PDF 引擎") from exc

    inlined = _inline_html_images_from_dir(html_body, base_dir)
    full_html = _wrap_standalone_html(title, inlined)
    try:
        story = pymupdf.Story(html=full_html)
        mediabox = pymupdf.paper_rect("a4")
        where = mediabox + (36, 36, -36, -36)
        writer = pymupdf.DocumentWriter(str(dest))
        more = 1
        while more:
            device = writer.begin_page(mediabox)
            more, _ = story.place(where)
            story.draw(device)
            writer.end_page()
        writer.close()
    except Exception as exc:
        raise ConversionError(f"PDF 生成失败：{exc}") from exc
    if not dest.is_file() or dest.stat().st_size == 0:
        raise ConversionError("PDF 导出未生成有效文件")
    return dest


def _run_pandoc(source: Path, target: str, dest: Path, *, timeout: float = CONVERT_TIMEOUT) -> bool:
    """Invoke static pandoc if available. Returns True on success, False to allow pure-Python fallback."""
    pandoc = resolve_pandoc()
    if pandoc is None:
        return False
    pandoc_targets = {"docx": "docx", "epub": "epub", "html": "html", "txt": "plain", "md": "gfm"}
    out_fmt = pandoc_targets.get(target)
    if not out_fmt:
        return False

    cmd = [
        str(pandoc),
        str(source),
        "-t",
        out_fmt,
        "-o",
        str(dest),
        "--standalone",
        f"--resource-path={source.parent}",
    ]
    if target == "html":
        cmd.append("--embed-resources")
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            timeout=timeout,
            check=False,
            stdin=subprocess.DEVNULL,
            cwd=str(source.parent),
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0 and dest.is_file() and dest.stat().st_size > 0


# ---------------------------------------------------------------------------
# Unified Converter Class (drop-in replacement for FileeConverter)
# ---------------------------------------------------------------------------


class DocumentConverter:
    """Cross-platform document converter using PyMuPDF, python-docx, ebooklib, mistune & pandoc."""

    def __init__(self, *, timeout: float = CONVERT_TIMEOUT):
        self.timeout = timeout

    def convert(self, source: Path, target: str = "html") -> ConvertedDocument:
        return self.convert_with_progress(source, target, on_progress=None)

    def convert_with_progress(
        self,
        source: Path,
        target: str = "html",
        *,
        on_progress: Callable[[float], None] | None = None,
    ) -> ConvertedDocument:
        source = Path(source)
        ext = source.suffix.lstrip(".").lower()
        target = target.strip().lower()
        if not source.is_file():
            raise ConversionError(f"源文件不存在：{source.name}")
        _emit_progress(on_progress, 0.1)

        if target in ("html", "md"):
            payload, resources = self._ingest_convert(source, ext, target, on_progress=on_progress)
            _emit_progress(on_progress, 1.0)
            return ConvertedDocument(payload, resources, analyse_layout(source, ext))

        with tempfile.TemporaryDirectory(prefix="ll-convert-") as tmp:
            outputs = self.convert_to_files(source, target, Path(tmp), on_progress=on_progress)
            output = outputs[0]
            return ConvertedDocument(output.read_bytes(), {}, analyse_layout(source, ext))

    def convert_to_files(
        self,
        source: Path,
        target: str,
        outdir: Path,
        *,
        on_progress: Callable[[float], None] | None = None,
    ) -> list[Path]:
        source = Path(source)
        outdir = Path(outdir)
        outdir.mkdir(parents=True, exist_ok=True)
        ext = source.suffix.lstrip(".").lower()
        target = target.strip().lower()

        if not source.is_file():
            raise ConversionError(f"源文件不存在：{source.name}")
        _emit_progress(on_progress, 0.1)

        dest = outdir / f"{source.stem}.{target}"

        # Same-format passthrough (e.g. pdf -> pdf)
        if ext == target:
            shutil.copy2(source, dest)
            _emit_progress(on_progress, 1.0)
            return [dest]

        # 1. Prefer static pandoc for multi-format exports when source is directly supported
        if target in ("docx", "epub", "html", "txt", "md") and ext in ("md", "markdown", "html", "htm", "docx", "epub"):
            if _run_pandoc(source, target, dest, timeout=self.timeout):
                _emit_progress(on_progress, 1.0)
                return [dest]

        # 2. Pure-Python cross-platform conversion pipeline
        _emit_progress(on_progress, 0.35)
        html_body, base_dir, cleanup_dir = self._prepare_html_stage(source, ext, on_progress=on_progress)
        try:
            _emit_progress(on_progress, 0.65)
            title = source.stem or "document"
            if target == "html":
                _export_html_pure(html_body, title, base_dir, dest)
            elif target == "txt":
                _export_txt_pure(html_body, dest)
            elif target == "md":
                md_text = (
                    read_text_file(source, is_html=False)
                    if ext in ("md", "markdown")
                    else html_to_md(html_body)
                )
                dest.write_text(md_text, encoding="utf-8")
            elif target == "docx":
                _export_docx_pure(html_body, title, base_dir, dest)
            elif target == "epub":
                _export_epub_pure(html_body, title, base_dir, dest)
            elif target == "pdf":
                _export_pdf_pure(html_body, title, base_dir, dest)
            else:
                raise ConversionError(f"不支持将 .{ext} 转换为 {target}")
        finally:
            if cleanup_dir is not None:
                shutil.rmtree(cleanup_dir, ignore_errors=True)

        _emit_progress(on_progress, 1.0)
        return [dest]

    def _ingest_convert(
        self,
        source: Path,
        ext: str,
        target: str,
        *,
        on_progress: Callable[[float], None] | None = None,
    ) -> tuple[bytes, dict[str, bytes]]:
        if ext == "docx":
            _emit_progress(on_progress, 0.4)
            return convert_docx(source, target)
        if ext == "epub":
            _emit_progress(on_progress, 0.4)
            return convert_epub(source, target)
        if ext == "pdf":
            try:
                result = convert_pdf_to_markdown(source, on_progress=on_progress)
            except PdfImportError as exc:
                raise ConversionError(f"PDF 转换失败：{exc}") from exc
            if not result.markdown.strip():
                raise ConversionError("PDF 文档没有可提取的正文内容")
            if target == "md":
                return result.markdown.encode("utf-8"), result.resources
            return markdown_to_html(result.markdown).encode("utf-8"), result.resources
        if ext in ("md", "markdown"):
            text = read_text_file(source, is_html=False)
            if target == "md":
                return text.encode("utf-8"), {}
            return markdown_to_html(text).encode("utf-8"), {}
        if ext == "txt":
            text = read_text_file(source, is_html=False)
            if not text.strip():
                raise ConversionError("TXT 文件没有可提取的正文内容")
            if target == "md":
                return txt_to_markdown(text).encode("utf-8"), {}
            return txt_to_html(text).encode("utf-8"), {}
        if ext in ("html", "htm"):
            text = read_text_file(source, is_html=True)
            if target == "html":
                return text.encode("utf-8"), {}
            return html_to_md(text).encode("utf-8"), {}
        raise ConversionError(f"不支持的源文件格式：.{ext}")

    def _prepare_html_stage(
        self,
        source: Path,
        ext: str,
        *,
        on_progress: Callable[[float], None] | None = None,
    ) -> tuple[str, Path, Path | None]:
        """Return (html_body, resource_base_dir, optional_temp_dir_to_cleanup)."""
        if ext in ("md", "markdown"):
            md = read_text_file(source, is_html=False)
            return markdown_to_html(md), source.parent, None
        if ext == "txt":
            text = read_text_file(source, is_html=False)
            return txt_to_html(text), source.parent, None
        if ext in ("html", "htm"):
            return read_text_file(source, is_html=True), source.parent, None
        payload, resources = self._ingest_convert(source, ext, "html", on_progress=on_progress)
        html_body = payload.decode("utf-8", "replace")
        if not resources:
            return html_body, source.parent, None
        stage = Path(tempfile.mkdtemp(prefix="ll-stage-"))
        for rel_name, blob in resources.items():
            out_path = stage / rel_name
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(blob)
        return html_body, stage, stage
