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
_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

_HEADING_STYLE_RE = re.compile(r"^(?:heading|标题)\s*(\d)$", re.IGNORECASE)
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


@dataclass(frozen=True)
class ConvertedDocument:
    """The converted document payload plus side-car resources and layout metadata."""

    html: bytes
    resources: dict[str, bytes] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)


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


def markdown_to_html(markdown_text: str) -> str:
    """Render Markdown to clean HTML using mistune (with a lightweight fallback)."""
    text = (markdown_text or "").replace("\r\n", "\n").replace("\r", "\n")
    try:
        import mistune

        renderer = mistune.create_markdown(
            escape=False,
            plugins=["strikethrough", "table", "task_lists", "url"],
        )
        return str(renderer(text))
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
    return "\n".join(out)


def html_to_md(html_text: str) -> str:
    """Convert HTML to Markdown using the project's BeautifulSoup-based converter."""
    from .exporter import html_to_markdown

    return html_to_markdown(html_text)


# ---------------------------------------------------------------------------
# Pure-Python DOCX -> HTML / Markdown
# ---------------------------------------------------------------------------


def _extract_docx_rels_and_media(source: Path) -> tuple[dict[str, str], dict[str, bytes], dict[str, str]]:
    """Return (image_rel_map, media_resources, hyperlink_rel_map) from a DOCX archive."""
    image_rels: dict[str, str] = {}
    hyperlink_rels: dict[str, str] = {}
    resources: dict[str, bytes] = {}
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
                        target = rel.attrib.get("Target", "")
                        if not rid or not target:
                            continue
                        if rtype.endswith("/image"):
                            norm = target.lstrip("/")
                            if norm.startswith("word/"):
                                norm = norm[len("word/"):]
                            image_rels[rid] = norm
                        elif rtype.endswith("/hyperlink"):
                            hyperlink_rels[rid] = target
    except zipfile.BadZipFile as exc:
        raise ConversionError("DOCX 文件损坏或不是有效的 Word 文档") from exc
    return image_rels, resources, hyperlink_rels


def _render_xml_run(elem: ET.Element, image_rels: dict[str, str]) -> str:
    parts: list[str] = []
    rpr = elem.find(f"{_W_NS}rPr")
    bold = rpr is not None and rpr.find(f"{_W_NS}b") is not None
    italic = rpr is not None and rpr.find(f"{_W_NS}i") is not None
    underline = rpr is not None and rpr.find(f"{_W_NS}u") is not None
    strike = rpr is not None and rpr.find(f"{_W_NS}strike") is not None

    text_chunks: list[str] = []
    for child in elem:
        tag = child.tag
        if tag == f"{_W_NS}t" and child.text:
            text_chunks.append(html_lib.escape(child.text))
        elif tag == f"{_W_NS}tab":
            text_chunks.append("    ")
        elif tag == f"{_W_NS}br":
            text_chunks.append("<br>")
        elif tag == f"{_W_NS}drawing" or tag == f"{_W_NS}pict":
            for blip in child.iter(f"{_A_NS}blip"):
                rid = blip.attrib.get(f"{_R_NS}embed") or blip.attrib.get(f"{_R_NS}link")
                if rid and rid in image_rels:
                    src = html_lib.escape(image_rels[rid], quote=True)
                    parts.append(f'<img src="{src}" alt="">')

    text = "".join(text_chunks)
    if text:
        if bold:
            text = f"<strong>{text}</strong>"
        if italic:
            text = f"<em>{text}</em>"
        if underline:
            text = f"<u>{text}</u>"
        if strike:
            text = f"<del>{text}</del>"
        parts.insert(0, text)
    return "".join(parts)


def _render_xml_paragraph(
    p_elem: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str],
    *,
    style_name: str = "",
) -> tuple[str, str]:
    """Return (html_block, list_kind) where list_kind is '', 'ul', or 'ol'."""
    inner_parts: list[str] = []
    for child in p_elem:
        if child.tag == f"{_W_NS}r":
            inner_parts.append(_render_xml_run(child, image_rels))
        elif child.tag == f"{_W_NS}hyperlink":
            rid = child.attrib.get(f"{_R_NS}id", "")
            href = hyperlink_rels.get(rid, "")
            link_inner = "".join(
                _render_xml_run(r, image_rels) for r in child if r.tag == f"{_W_NS}r"
            )
            if href and link_inner:
                inner_parts.append(f'<a href="{html_lib.escape(href, quote=True)}">{link_inner}</a>')
            elif link_inner:
                inner_parts.append(link_inner)

    inner = "".join(inner_parts).strip()
    if not inner:
        return "", ""

    ppr = p_elem.find(f"{_W_NS}pPr")
    raw_style = style_name
    if not raw_style and ppr is not None:
        pstyle = ppr.find(f"{_W_NS}pStyle")
        if pstyle is not None:
            raw_style = pstyle.attrib.get(f"{_W_NS}val", "")

    low_style = raw_style.strip().lower()
    if low_style == "title":
        return f"<h1>{inner}</h1>", ""
    hm = _HEADING_STYLE_RE.match(raw_style.strip())
    if hm:
        level = max(1, min(6, int(hm.group(1))))
        return f"<h{level}>{inner}</h{level}>", ""
    if "list number" in low_style or "listnumber" in low_style:
        return f"<li>{inner}</li>", "ol"
    if "list bullet" in low_style or "listbullet" in low_style or (ppr is not None and ppr.find(f"{_W_NS}numPr") is not None):
        return f"<li>{inner}</li>", "ul"
    return f"<p>{inner}</p>", ""


def _render_xml_table(
    tbl_elem: ET.Element,
    image_rels: dict[str, str],
    hyperlink_rels: dict[str, str],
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
            cell_parts: list[str] = []
            for p in tc.findall(f"{_W_NS}p"):
                block, _ = _render_xml_paragraph(p, image_rels, hyperlink_rels)
                if block:
                    # Strip outer <p> inside single-paragraph cells for cleaner tables
                    cell_parts.append(block)
            cell_inner = "".join(cell_parts)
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
) -> str:
    blocks: list[str] = []
    open_list = ""

    def close_list() -> None:
        nonlocal open_list
        if open_list:
            blocks.append(f"</{open_list}>")
            open_list = ""

    for child in body_elem:
        if child.tag == f"{_W_NS}p":
            sname = (style_by_elem or {}).get(child, "")
            block, lkind = _render_xml_paragraph(child, image_rels, hyperlink_rels, style_name=sname)
            if not block:
                continue
            if lkind:
                if open_list != lkind:
                    close_list()
                    blocks.append(f"<{lkind}>")
                    open_list = lkind
                blocks.append(block)
            else:
                close_list()
                blocks.append(block)
        elif child.tag == f"{_W_NS}tbl":
            close_list()
            tbl_html = _render_xml_table(child, image_rels, hyperlink_rels)
            if tbl_html:
                blocks.append(tbl_html)
        elif child.tag == f"{_W_NS}txbxContent":
            close_list()
            for p in child.findall(f"{_W_NS}p"):
                block, _ = _render_xml_paragraph(p, image_rels, hyperlink_rels)
                if block:
                    blocks.append(f"<blockquote>{block}</blockquote>")
    close_list()
    return "\n".join(blocks)


def convert_docx(source: Path, target: str) -> tuple[bytes, dict[str, bytes]]:
    """Convert a .docx file to HTML or Markdown in pure Python."""
    image_rels, resources, hyperlink_rels = _extract_docx_rels_and_media(source)

    html_body = ""
    try:
        from docx import Document as DocxDocument

        doc = DocxDocument(str(source))
        style_map = {p._element: (p.style.name if p.style else "") for p in doc.paragraphs}
        # Re-read body XML via python-docx's lxml element (compatible with ElementTree API)
        html_body = _docx_body_to_html(doc.element.body, image_rels, hyperlink_rels, style_map)
    except Exception:
        # Fallback for minimal/synthetic OOXML packages (e.g. without [Content_Types].xml)
        try:
            with zipfile.ZipFile(source, "r") as zf:
                raw_xml = zf.read("word/document.xml")
            root = ET.fromstring(raw_xml)
            body = root.find(f"{_W_NS}body")
            if body is None:
                raise ConversionError("DOCX 文档缺少正文节点")
            html_body = _docx_body_to_html(body, image_rels, hyperlink_rels)
        except ConversionError:
            raise
        except Exception as exc:
            raise ConversionError(f"无法解析 DOCX 文档：{exc}") from exc

    if not html_body.strip():
        raise ConversionError("DOCX 文档没有可提取的正文内容")

    if target == "md":
        md = html_to_md(html_body)
        return md.encode("utf-8"), resources
    return html_body.encode("utf-8"), resources


# ---------------------------------------------------------------------------
# Pure-Python EPUB -> HTML / Markdown
# ---------------------------------------------------------------------------


def _normalize_epub_href(base_href: str, rel_href: str) -> str:
    clean = unquote(rel_href.split("#", 1)[0].split("?", 1)[0]).strip()
    if not clean:
        return ""
    base_dir = posixpath.dirname(base_href)
    joined = posixpath.normpath(posixpath.join(base_dir, clean)) if base_dir else posixpath.normpath(clean)
    return joined.lstrip("/")


def convert_epub(source: Path, target: str) -> tuple[bytes, dict[str, bytes]]:
    """Convert an .epub file to HTML or Markdown in pure Python."""
    resources: dict[str, bytes] = {}
    sections: list[str] = []

    used_ebooklib = False
    try:
        import ebooklib
        from ebooklib import epub

        book = epub.read_epub(str(source), options={"ignore_ncx": True})
        used_ebooklib = True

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
        for spine_entry in getattr(book, "spine", []) or []:
            item_id = spine_entry[0] if isinstance(spine_entry, (list, tuple)) else str(spine_entry)
            if not item_id or item_id in seen_ids:
                continue
            item = book.get_item_with_id(item_id)
            if item is not None and item.get_type() == ebooklib.ITEM_DOCUMENT:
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
            for tag in soup.select("script, style, link, meta, base, title"):
                tag.decompose()
            body = soup.body if soup.body is not None else soup
            # Normalize relative image references to match resources keys
            for img in body.find_all("img"):
                src = (img.get("src") or "").strip()
                if not src or src.startswith(("data:", "http:", "https:", "//", "#")):
                    continue
                resolved = _normalize_epub_href(item_name, src)
                if resolved in resources:
                    img["src"] = resolved
                elif Path(resolved).name in resources:
                    img["src"] = Path(resolved).name
            fragment = body.decode_contents().strip()
            if fragment:
                sections.append(f"<section>{fragment}</section>")
    except Exception as exc:
        if used_ebooklib and sections:
            pass
        else:
            # Fallback: scan zipfile directly for XHTML/HTML + images
            try:
                with zipfile.ZipFile(source, "r") as zf:
                    for info in sorted(zf.infolist(), key=lambda i: i.filename):
                        if info.is_dir():
                            continue
                        low = info.filename.lower()
                        if low.endswith((".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg")):
                            resources[info.filename.lstrip("/")] = zf.read(info.filename)
                    for info in sorted(zf.infolist(), key=lambda i: i.filename):
                        if info.is_dir():
                            continue
                        low = info.filename.lower()
                        if low.endswith((".xhtml", ".html", ".htm")) and "nav" not in Path(low).name:
                            soup = BeautifulSoup(zf.read(info.filename).decode("utf-8", "replace"), "html.parser")
                            for tag in soup.select("script, style, link, meta, base, title"):
                                tag.decompose()
                            body = soup.body if soup.body is not None else soup
                            for img in body.find_all("img"):
                                src = (img.get("src") or "").strip()
                                if src and not src.startswith(("data:", "http:", "https:", "//", "#")):
                                    resolved = _normalize_epub_href(info.filename, src)
                                    if resolved in resources:
                                        img["src"] = resolved
                            frag = body.decode_contents().strip()
                            if frag:
                                sections.append(f"<section>{frag}</section>")
            except Exception as zip_exc:
                raise ConversionError(f"无法解析 EPUB 文档：{exc or zip_exc}") from zip_exc

    combined = "\n".join(sections).strip()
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
                    source.read_text(encoding="utf-8", errors="replace")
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
            text = source.read_text(encoding="utf-8", errors="replace")
            if target == "md":
                return text.encode("utf-8"), {}
            return markdown_to_html(text).encode("utf-8"), {}
        if ext in ("html", "htm"):
            text = source.read_text(encoding="utf-8", errors="replace")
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
            md = source.read_text(encoding="utf-8", errors="replace")
            return markdown_to_html(md), source.parent, None
        if ext in ("html", "htm"):
            return source.read_text(encoding="utf-8", errors="replace"), source.parent, None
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
