"""PyMuPDF / pymupdf4llm-backed PDF to Markdown + image extractor.

Filee's built-in PdfPig engine only extracts standard bitmap XObjects and drops
vector diagrams and vector Form XObjects (Matplotlib/LaTeX/Illustrator figures,
architecture diagrams, etc.). This module uses ``pymupdf4llm.to_markdown`` with
``write_images=True`` so both bitmaps and vector graphics are preserved as PNG
resources mapped to clean ASCII-safe relative paths, and applies a deterministic
post-processing pipeline for header/footer stripping, cross-page paragraph
merging, layout artifact cleanup, superscript/subscript restoration, image
padding, and heading normalization.

If ``pymupdf`` or ``pymupdf4llm`` is unavailable or fails on a file, callers
catch ``PdfImportError`` and fall back to ``FileeConverter``.
"""
from __future__ import annotations

import logging
import math
import re
import statistics
import struct
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote

DEFAULT_DPI = 150
MAX_FALLBACK_PAGES = 100
PDF_CHUNK_PAGES = 20
ASSET_DIR_NAME = "pdf_assets"
IMAGE_PADDING_PT = 8.0

# Thresholds for filtering tiny decorative fragments (at 150 DPI, 1px ≈ 0.17mm).
MIN_EDGE_PX = 9          # Drop <= 8px hairlines / header rules / 1px strips
MIN_SMALL_BOX_PX = 20    # Drop < 20x20px tiny bullets / decorative dots
THIN_STRIP_EDGE_PX = 14  # Combined with high aspect ratio, catches border rules
THIN_STRIP_RATIO = 20.0

# Header / footer / copyright deterministic detection thresholds.
MIN_PAGES_FOR_HF_DETECT = 3
HEADER_TOP_RATIO = 0.10
HEADER_MAX_BOTTOM_RATIO = 0.18
FOOTER_BOTTOM_RATIO = 0.14
FOOTER_MIN_TOP_RATIO = 0.78
REPEAT_PAGE_RATIO = 0.30

# Superscript / subscript span detection thresholds.
SUP_SUB_SIZE_RATIO = 0.78
SUP_SUB_OFFSET_RATIO = 0.15
SUP_SUB_MAX_CHARS = 8

_MD_IMAGE_REF = re.compile(r"(?P<prefix>!\[[^\]]*\]\()(?P<dest>[^)\n]+)(?P<suffix>\))")
_OPTIONAL_TITLE = re.compile(r'^(?P<path>.+?)(?P<title>\s+"[^"]*")\s*$')

_PICTURE_TEXT_BLOCK = re.compile(
    r"<!--\s*Start of picture text\s*-->([\s\S]*?)<!--\s*End of picture text\s*-->",
    re.IGNORECASE,
)
_CAPTION_LINE = re.compile(
    r"^(?:图|表|Figure|Fig\.?)\s*\d+(?:[.\-]\d+)?(?:\s*[:：.\-]\s*|\s+)\S.*$",
    re.IGNORECASE,
)

# Split Markdown into protected (fenced code / inline code / math) and prose segments.
_CODE_OR_MATH_SPLIT = re.compile(
    r"(^```[^\n]*\n[\s\S]*?^```[ \t]*$|^~~~[^\n]*\n[\s\S]*?^~~~[ \t]*$"
    r"|\$\$[\s\S]+?\$\$"
    r"|``[^`\n]+?``|`[^`\n]+?`"
    r"|(?<!\\)\$(?!\s)[^$\n]+?(?<!\s)\$)",
    re.MULTILINE,
)

# Split prose into protected Markdown links/images/HTML tags vs plain text.
_LINK_OR_TAG_SPLIT = re.compile(
    r"(!\[[^\]]*\]\([^)\n]+\)|\[[^\]]+\]\([^)\n]+\)|<[^>\n]+>)"
)

_DECORATIVE_BULLET = re.compile(
    r"(?m)^([ \t]*)[◄►▸▹▪▫●•■□◆◇❖➤➢➣➔➜❖‣⁃][ \t]+"
)
_FALSE_HIGHLIGHT = re.compile(r"==([^=\n]+?)==")
_BARE_URL = re.compile(
    r"(?<![(\[<\"'=/])(https?://[^\s<>()\[\]\"'，。！？；：、）】》]+)"
)
_BARE_EMAIL = re.compile(
    r"(?<![\w.+-/:])([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![\w.-])"
)

_CJK_CLASS = r"\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff"
_CJK_PUNCT = r"，。！？；：、“”‘’（）《》【】、—…"
_CJK_SPACE_BETWEEN = re.compile(
    rf"(?<=[{_CJK_CLASS}{_CJK_PUNCT}])[ \t]+(?=[{_CJK_CLASS}{_CJK_PUNCT}])"
)
_SPACE_BEFORE_CJK_CLOSE_PUNCT = re.compile(
    r"(?<=\S)[ \t]+(?=[，。！？；：、）】》”’])"
)
_SPACE_AFTER_CJK_OPEN_PUNCT = re.compile(
    r"(?<=[（【《“‘])[ \t]+(?=\S)"
)

_SENTENCE_END_CHARS = set("。！？：；…”’)]?!.:;\"'》】）")
_BLOCK_START_RE = re.compile(
    r"^(?:#{1,6}\s|>\s?|!\[|\||```|~~~|(?:---|\*\*\*|___)\s*$|[-*+]\s|\d+[.)]\s|<(?:figure|table|div|blockquote|pre|ul|ol|h[1-6])\b)",
    re.IGNORECASE,
)


class PdfImportError(RuntimeError):
    """Raised when PyMuPDF-based PDF conversion fails and should fall back."""


class PdfImportUnavailableError(PdfImportError):
    """Raised when ``pymupdf`` or ``pymupdf4llm`` is not installed."""


@dataclass(frozen=True)
class PdfMarkdownResult:
    """Extracted Markdown text, optional multi-chapter slices, and normalized relative image resources."""

    markdown: str
    resources: dict[str, bytes] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)
    chapters: list[tuple[str, str]] = field(default_factory=list)


def _load_pymupdf() -> tuple[Any, Any]:
    """Lazy-import ``pymupdf`` and ``pymupdf4llm`` so they remain optional."""
    try:
        import pymupdf  # type: ignore[import-not-found]
        import pymupdf4llm  # type: ignore[import-not-found]
    except ImportError as exc:
        raise PdfImportUnavailableError(f"未安装 pymupdf 或 pymupdf4llm：{exc}") from exc
    return pymupdf, pymupdf4llm


def is_decorative_image(width: int, height: int) -> bool:
    """Return True for tiny decorative fragments (hairlines, rules, dots).

    Preserves diagrams, charts, formula images (which can be wide and ~18–40px
    tall at 150 DPI), and QR codes.
    """
    if width <= 0 or height <= 0:
        return True
    short_side = min(width, height)
    long_side = max(width, height)
    if short_side < MIN_EDGE_PX:
        return True
    if width < MIN_SMALL_BOX_PX and height < MIN_SMALL_BOX_PX:
        return True
    if short_side <= THIN_STRIP_EDGE_PX and (long_side / short_side) >= THIN_STRIP_RATIO:
        return True
    return False


def _image_dimensions(path: Path, data: bytes, pymupdf: Any) -> tuple[int, int]:
    """Read pixel dimensions fast from PNG IHDR, falling back to PyMuPDF."""
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        width, height = struct.unpack(">II", data[16:24])
        return int(width), int(height)
    try:
        pix = pymupdf.Pixmap(str(path))
        return int(pix.width), int(pix.height)
    except Exception:
        return 0, 0


def _emit_progress(on_progress: Callable[[float], None] | None, fraction: float) -> None:
    if on_progress is None:
        return
    try:
        on_progress(max(0.0, min(1.0, float(fraction))))
    except Exception:
        logging.debug("PDF progress callback failed", exc_info=True)


def _normalize_hf_text(text: str) -> str:
    """Normalize a header/footer candidate so varying page numbers match."""
    collapsed = re.sub(r"\s+", " ", text or "").strip().lower()
    if not collapsed:
        return ""
    return re.sub(r"\d+", "#", collapsed)


def _block_text(block: dict[str, Any]) -> str:
    parts: list[str] = []
    for line in block.get("lines") or ():
        line_text = "".join(span.get("text", "") for span in (line.get("spans") or ()))
        if line_text.strip():
            parts.append(line_text.strip())
    return " ".join(parts)


def _collect_repeated_hf_rects(doc: Any) -> tuple[dict[int, list[tuple[float, float, float, float]]], set[str]]:
    """Detect repeated top/bottom header, footer, page-number, and copyright blocks."""
    page_count = len(doc)
    if page_count < MIN_PAGES_FOR_HF_DETECT:
        return {}, set()

    occurrences: dict[tuple[str, str], list[tuple[int, tuple[float, float, float, float]]]] = {}
    for pno in range(page_count):
        page = doc.load_page(pno)
        height = float(page.rect.height)
        if height <= 0:
            continue
        try:
            text_dict = page.get_text("dict")
        except Exception:
            continue
        for block in text_dict.get("blocks") or ():
            if block.get("type") != 0:
                continue
            bbox = block.get("bbox")
            if not bbox or len(bbox) < 4:
                continue
            x0, y0, x1, y1 = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
            zone: str | None = None
            if y0 <= height * HEADER_TOP_RATIO and y1 <= height * HEADER_MAX_BOTTOM_RATIO:
                zone = "top"
            elif y1 >= height * (1.0 - FOOTER_BOTTOM_RATIO) and y0 >= height * FOOTER_MIN_TOP_RATIO:
                zone = "bottom"
            if zone is None:
                continue
            norm = _normalize_hf_text(_block_text(block))
            if not norm:
                continue
            occurrences.setdefault((zone, norm), []).append((pno, (x0, y0, x1, y1)))

    min_pages = max(2, math.ceil(page_count * REPEAT_PAGE_RATIO))
    rects_by_page: dict[int, list[tuple[float, float, float, float]]] = {}
    repeated_norms: set[str] = set()
    for (_zone, norm), items in occurrences.items():
        distinct_pages = {pno for pno, _ in items}
        if len(distinct_pages) >= min_pages:
            repeated_norms.add(norm)
            for pno, bbox in items:
                rects_by_page.setdefault(pno, []).append(bbox)

    return rects_by_page, repeated_norms


def _prepare_cleaned_pdf(
    pdf_path: Path, pymupdf: Any, tmp_dir: Path
) -> tuple[Path, set[str], int]:
    """Redact repeated header/footer/copyright regions into a temp copy when needed."""
    doc = pymupdf.open(str(pdf_path))
    try:
        if getattr(doc, "needs_pass", False):
            raise PdfImportError("该 PDF 已加密受密码保护，请先解除密码后再导入")
        page_count = len(doc)
        if page_count == 0:
            raise PdfImportError("PDF 不包含任何页面")
        rects_by_page, repeated_norms = _collect_repeated_hf_rects(doc)
        if not rects_by_page:
            return pdf_path, repeated_norms, page_count

        img_keep = getattr(pymupdf, "PDF_REDACT_IMAGE_NONE", 0)
        gfx_keep = getattr(pymupdf, "PDF_REDACT_LINE_ART_NONE", 0)
        for pno, rects in rects_by_page.items():
            page = doc.load_page(pno)
            for bbox in rects:
                page.add_redact_annot(pymupdf.Rect(*bbox), fill=False)
            try:
                page.apply_redactions(images=img_keep, graphics=gfx_keep)
            except TypeError:
                page.apply_redactions()

        cleaned_path = tmp_dir / "cleaned_input.pdf"
        doc.save(str(cleaned_path))
        return cleaned_path, repeated_norms, page_count
    finally:
        doc.close()


def _strip_repeated_hf_lines(markdown: str, repeated_norms: set[str]) -> str:
    """Secondary safeguard stripping any repeated header/footer blocks left in Markdown."""
    if not repeated_norms or not markdown:
        return markdown
    blocks = re.split(r"\n{2,}", markdown)
    kept: list[str] = []
    for block in blocks:
        plain = re.sub(r"^[>\s#*-]+", "", block, flags=re.MULTILINE)
        norm = _normalize_hf_text(plain)
        if norm and norm in repeated_norms:
            continue
        kept.append(block)
    return "\n\n".join(kept)


def _extract_page_sup_sub(page: Any) -> list[tuple[str, str, str, str]]:
    """Detect superscript/subscript spans on a page using visual-line grouping and coordinates."""
    results: list[tuple[str, str, str, str]] = []
    try:
        text_dict = page.get_text("dict")
    except Exception:
        return results

    all_spans: list[dict[str, Any]] = []
    for block in text_dict.get("blocks") or ():
        if block.get("type") != 0:
            continue
        for line in block.get("lines") or ():
            for span in line.get("spans") or ():
                if (span.get("text") or "").strip() and span.get("bbox"):
                    all_spans.append(span)

    if len(all_spans) < 2:
        return results

    # Group spans into visual lines by vertical overlap / proximity (PyMuPDF often
    # splits raised superscripts into separate line or block dicts).
    all_spans.sort(key=lambda s: ((float(s["bbox"][1]) + float(s["bbox"][3])) / 2.0, float(s["bbox"][0])))
    visual_lines: list[list[dict[str, Any]]] = []
    line_refs: list[tuple[float, float]] = []  # (ref_y_center, ref_size)
    for span in all_spans:
        y0, y1 = float(span["bbox"][1]), float(span["bbox"][3])
        y_center = (y0 + y1) / 2.0
        size = float(span.get("size") or 0.0)
        placed = False
        for li in range(len(visual_lines) - 1, -1, -1):
            ref_y, ref_size = line_refs[li]
            tol = max(size, ref_size, 6.0) * 0.65
            if abs(y_center - ref_y) <= tol:
                visual_lines[li].append(span)
                if size > ref_size:
                    line_refs[li] = (y_center, size)
                placed = True
                break
            if y_center - ref_y > tol * 2.0:
                break
        if not placed:
            visual_lines.append([span])
            line_refs.append((y_center, size))

    for raw_spans in visual_lines:
        if len(raw_spans) < 2:
            continue
        raw_spans.sort(key=lambda s: float(s["bbox"][0]))

        # Weighted median font size across the visual line.
        weighted_sizes: list[float] = []
        for span in raw_spans:
            size = float(span.get("size") or 0.0)
            if size <= 0:
                continue
            weight = max(1, min(len((span.get("text") or "").strip()), 20))
            weighted_sizes.extend([size] * weight)
        if not weighted_sizes:
            continue
        median_size = statistics.median(weighted_sizes)
        if median_size <= 0:
            continue

        normal_centers = [
            (float(s["bbox"][1]) + float(s["bbox"][3])) / 2.0
            for s in raw_spans
            if float(s.get("size") or 0.0) >= 0.85 * median_size
        ]
        if not normal_centers:
            continue
        line_center = statistics.median(normal_centers)

        for idx, span in enumerate(raw_spans):
            if idx == 0:
                continue
            s_text = (span.get("text") or "").strip()
            if not s_text or len(s_text) > SUP_SUB_MAX_CHARS:
                continue
            if any(ch in s_text for ch in ("\n", "\r", "`", "*", "#")):
                continue

            s_size = float(span.get("size") or 0.0)
            if s_size <= 0:
                continue
            is_sup_flag = bool(int(span.get("flags") or 0) & 1)
            if s_size > SUP_SUB_SIZE_RATIO * median_size and not (is_sup_flag and s_size <= 0.85 * median_size):
                continue

            prev = raw_spans[idx - 1]
            prev_size = float(prev.get("size") or 0.0)
            if prev_size < 0.82 * median_size:
                continue
            horiz_gap = float(span["bbox"][0]) - float(prev["bbox"][2])
            if horiz_gap > median_size * 0.9 or horiz_gap < -median_size * 0.5:
                continue

            s_center = (float(span["bbox"][1]) + float(span["bbox"][3])) / 2.0
            offset = s_center - line_center
            tag: str | None = None
            if offset < -SUP_SUB_OFFSET_RATIO * median_size or (is_sup_flag and offset < -0.05 * median_size):
                tag = "sup"
            elif offset > SUP_SUB_OFFSET_RATIO * median_size:
                tag = "sub"
            if tag is None:
                continue

            prev_text = (prev.get("text") or "").rstrip()
            if not prev_text:
                continue
            anchor_tail = prev_text[-12:].lstrip()
            if not anchor_tail:
                continue
            next_head = ""
            if idx + 1 < len(raw_spans):
                nxt = raw_spans[idx + 1]
                if float(nxt.get("size") or 0.0) >= 0.82 * median_size:
                    next_head = (nxt.get("text") or "").lstrip()[:6]

            results.append((anchor_tail, s_text, next_head, tag))

    return results


def _transform_non_code(markdown: str, fn: Callable[[str], str]) -> str:
    """Apply ``fn`` only to non-code, non-math Markdown segments."""
    if not markdown:
        return markdown
    parts = _CODE_OR_MATH_SPLIT.split(markdown)
    for idx in range(0, len(parts), 2):
        if parts[idx]:
            parts[idx] = fn(parts[idx])
    return "".join(parts)


def _transform_plain_text(segment: str, fn: Callable[[str], str]) -> str:
    """Apply ``fn`` only to plain text outside Markdown links/images and HTML tags."""
    if not segment:
        return segment
    parts = _LINK_OR_TAG_SPLIT.split(segment)
    for idx in range(0, len(parts), 2):
        if parts[idx]:
            parts[idx] = fn(parts[idx])
    return "".join(parts)


def apply_sup_sub_to_markdown(
    markdown: str, replacements: list[tuple[str, str, str, str]]
) -> str:
    """Restore detected ``<sup>``/``<sub>`` tags in page Markdown safely."""
    if not markdown or not replacements:
        return markdown

    def _apply_segment(seg: str) -> str:
        lines = seg.splitlines(keepends=True)
        pending = list(replacements)
        out_lines: list[str] = []
        for line in lines:
            if not pending or re.match(r"^\s*#{1,6}\s+", line):
                out_lines.append(line)
                continue
            updated = line
            remaining: list[tuple[str, str, str, str]] = []
            for item in pending:
                anchor_tail, script_text, next_head, tag = item
                # Never double-wrap if already tagged.
                already_tagged = f"<{tag}>{script_text}</{tag}>"
                if already_tagged in updated:
                    remaining.append(item)
                    continue

                matched = False
                if next_head:
                    pat_with_next = re.compile(
                        rf"({re.escape(anchor_tail)})[ \t]*{re.escape(script_text)}(?=[ \t]*{re.escape(next_head)})"
                    )
                    new_line, count = _replace_in_plain_line(
                        updated, pat_with_next, rf"\1<{tag}>{script_text}</{tag}>"
                    )
                    if count:
                        updated = new_line
                        matched = True
                if not matched:
                    pat = re.compile(
                        rf"({re.escape(anchor_tail)})[ \t]*{re.escape(script_text)}(?![^<]*</(?:sup|sub)>)"
                    )
                    new_line, count = _replace_in_plain_line(
                        updated, pat, rf"\1<{tag}>{script_text}</{tag}>"
                    )
                    if count:
                        updated = new_line
                        matched = True
                if not matched:
                    remaining.append(item)
            pending = remaining
            out_lines.append(updated)
        return "".join(out_lines)

    return _transform_non_code(markdown, _apply_segment)


def _replace_in_plain_line(line: str, pattern: re.Pattern[str], repl: str) -> tuple[str, int]:
    """Replace at most one match of ``pattern`` in plain text outside links/HTML tags."""
    parts = _LINK_OR_TAG_SPLIT.split(line)
    for idx in range(0, len(parts), 2):
        if not parts[idx]:
            continue
        replaced, count = pattern.subn(repl, parts[idx], count=1)
        if count:
            parts[idx] = replaced
            return "".join(parts), count
    return line, 0


def strip_picture_text_blocks(markdown: str) -> str:
    """Remove jumbled ``<!-- Start of picture text -->`` dumps, keeping unique captions."""
    if not markdown or "picture text" not in markdown.lower():
        return markdown

    outside_compact = re.sub(r"\s+", "", _PICTURE_TEXT_BLOCK.sub("", markdown)).lower()

    def _replace(match: re.Match[str]) -> str:
        inner = match.group(1) or ""
        kept_captions: list[str] = []
        for raw_line in inner.splitlines():
            line = raw_line.strip()
            if not line or len(line) > 120:
                continue
            if _CAPTION_LINE.match(line):
                compact = re.sub(r"\s+", "", line).lower()
                if compact and compact not in outside_compact:
                    kept_captions.append(line)
        if kept_captions:
            return "\n\n" + "\n\n".join(kept_captions) + "\n\n"
        return ""

    cleaned = _PICTURE_TEXT_BLOCK.sub(_replace, markdown)
    return re.sub(r"\n{3,}", "\n\n", cleaned)


def _autolink_plain(text: str) -> str:
    def _link_url(match: re.Match[str]) -> str:
        raw = match.group(1)
        trimmed = raw.rstrip(".,;:!?")
        suffix = raw[len(trimmed):]
        return f"[{trimmed}]({trimmed}){suffix}"

    text = _BARE_URL.sub(_link_url, text)
    # Re-split so newly created URL markdown links are not touched by email matcher.
    return _transform_plain_text(
        text,
        lambda s: _BARE_EMAIL.sub(r"[\1](mailto:\1)", s),
    )


def _clean_cjk_spaces_plain(text: str) -> str:
    text = _CJK_SPACE_BETWEEN.sub("", text)
    text = _SPACE_BEFORE_CJK_CLOSE_PUNCT.sub("", text)
    text = _SPACE_AFTER_CJK_OPEN_PUNCT.sub("", text)
    return text


def clean_markdown_artifacts(markdown: str) -> str:
    """Clean pymupdf4llm false highlights, decorative bullets, bare URLs, and CJK spaces."""
    if not markdown:
        return markdown

    def _clean_prose(seg: str) -> str:
        # 1. Remove false ==...== highlights generated by pymupdf4llm.
        seg = _FALSE_HIGHLIGHT.sub(r"\1", seg)
        # 2. Normalize leading PDF decorative bullet symbols to standard Markdown list items.
        seg = _DECORATIVE_BULLET.sub(r"\1- ", seg)
        # 3. Convert bare URLs and email addresses into standard Markdown links.
        seg = _transform_plain_text(seg, _autolink_plain)
        # 4. Clean spurious intra-word CJK spaces and spaces adjacent to fullwidth punctuation.
        seg = _transform_plain_text(seg, _clean_cjk_spaces_plain)
        return seg

    return _transform_non_code(markdown, _clean_prose)


def _is_cjk_char(ch: str) -> bool:
    if not ch:
        return False
    code = ord(ch)
    return (
        0x4E00 <= code <= 0x9FFF
        or 0x3400 <= code <= 0x4DBF
        or 0xF900 <= code <= 0xFAFF
        or ch in _CJK_PUNCT
    )


def _is_plain_paragraph(block: str) -> bool:
    stripped = block.strip()
    if not stripped:
        return False
    return not bool(_BLOCK_START_RE.match(stripped))


def merge_cross_page_paragraphs(page_markdowns: list[str]) -> str:
    """Merge sentences split across page boundaries into seamless paragraphs."""
    cleaned_pages = [page.strip() for page in page_markdowns if page and page.strip()]
    if not cleaned_pages:
        return ""
    if len(cleaned_pages) == 1:
        return cleaned_pages[0]

    merged_blocks: list[str] = []
    for page_md in cleaned_pages:
        blocks = [blk.strip() for blk in re.split(r"\n{2,}", page_md) if blk.strip()]
        if not blocks:
            continue
        if merged_blocks:
            prev = merged_blocks[-1]
            curr = blocks[0]
            if (
                _is_plain_paragraph(prev)
                and _is_plain_paragraph(curr)
                and prev[-1] not in _SENTENCE_END_CHARS
            ):
                sep = "" if (_is_cjk_char(prev[-1]) or _is_cjk_char(curr[0])) else " "
                merged_blocks[-1] = f"{prev}{sep}{curr}"
                blocks = blocks[1:]
        merged_blocks.extend(blocks)

    return "\n\n".join(merged_blocks)


def normalize_markdown_headings(markdown: str) -> str:
    """Demote long colon-terminated lead-in sentences and prevent heading level jumps."""
    if not markdown:
        return markdown

    lines = markdown.splitlines()
    out: list[str] = []
    in_fence = False
    prev_level = 0
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            out.append(line)
            continue
        if in_fence:
            out.append(line)
            continue
        match = re.match(r"^(#{1,6})[ \t]+(.+?)[ \t]*#*$", line)
        if not match:
            out.append(line)
            continue
        hashes, title_text = match.group(1), match.group(2).strip()
        if title_text.endswith(("：", ":")) and len(title_text) >= 16:
            out.append(title_text)
            continue
        level = len(hashes)
        if prev_level > 0 and level > prev_level + 1:
            level = prev_level + 1
        prev_level = level
        out.append(f"{'#' * level} {title_text}")

    return "\n".join(out)


def _call_to_markdown(
    pymupdf4llm: Any,
    pdf_path: Path,
    *,
    image_dir: Path,
    dpi: int,
    header: bool = False,
    footer: bool = False,
    pages: list[int] | None = None,
) -> tuple[list[dict[str, Any]] | None, str | None]:
    """Call ``pymupdf4llm.to_markdown`` with signature-compatible options."""
    base_kwargs: dict[str, Any] = {
        "write_images": True,
        "image_path": str(image_dir),
        "image_format": "png",
        "dpi": dpi,
        "show_progress": False,
    }
    if pages is not None:
        base_kwargs["pages"] = pages
    attempts = [
        {**base_kwargs, "header": header, "footer": footer, "page_chunks": True},
        {**base_kwargs, "page_chunks": True},
        {**base_kwargs, "header": header, "footer": footer},
        base_kwargs,
    ]
    last_type_error: TypeError | None = None
    for kwargs in attempts:
        try:
            output = pymupdf4llm.to_markdown(str(pdf_path), **kwargs)
        except TypeError as exc:
            last_type_error = exc
            continue
        if isinstance(output, list):
            chunks = [item for item in output if isinstance(item, dict)]
            return chunks, None
        return None, str(output or "")
    assert last_type_error is not None
    raise last_type_error


def _page_has_body_text(page: Any) -> bool:
    """Return True if a page has non-empty text inside its main body region."""
    height = float(page.rect.height)
    if height <= 0:
        return False
    try:
        text_dict = page.get_text("dict")
    except Exception:
        return False
    for block in text_dict.get("blocks") or ():
        if block.get("type") != 0:
            continue
        bbox = block.get("bbox")
        if not bbox or len(bbox) < 4:
            continue
        if float(bbox[1]) > height * HEADER_TOP_RATIO and float(bbox[3]) < height * (1.0 - FOOTER_BOTTOM_RATIO):
            if _block_text(block).strip():
                return True
    return False


def _pad_extracted_images(
    pdf_path: Path,
    chunks: list[dict[str, Any]],
    image_dir: Path,
    *,
    dpi: int,
    pymupdf: Any,
    padding_pt: float = IMAGE_PADDING_PT,
) -> None:
    """Re-render extracted picture/formula crops with safety padding to avoid edge clipping."""
    if not chunks or padding_pt <= 0:
        return
    resolved_dir = image_dir.resolve()
    doc = pymupdf.open(str(pdf_path))
    try:
        for page_index, chunk in enumerate(chunks):
            if page_index >= len(doc):
                break
            page_boxes = chunk.get("page_boxes")
            text = chunk.get("text")
            if not isinstance(page_boxes, list) or not isinstance(text, str):
                continue
            page = doc.load_page(page_index)
            page_rect = page.rect
            for box in page_boxes:
                if not isinstance(box, dict):
                    continue
                if box.get("class") not in ("picture", "formula"):
                    continue
                bbox = box.get("bbox")
                pos = box.get("pos")
                if not bbox or len(bbox) < 4 or not pos or len(pos) < 2:
                    continue
                snippet = text[int(pos[0]):int(pos[1])]
                match = _MD_IMAGE_REF.search(snippet)
                if not match:
                    continue
                raw_dest = match.group("dest").strip()
                if raw_dest.startswith("<") and raw_dest.endswith(">"):
                    raw_dest = raw_dest[1:-1].strip()
                candidate = Path(unquote(raw_dest))
                if not candidate.is_absolute():
                    candidate = resolved_dir / candidate
                try:
                    resolved = candidate.resolve()
                    resolved.relative_to(resolved_dir)
                except (OSError, ValueError):
                    continue
                if not resolved.is_file():
                    continue
                try:
                    padded = pymupdf.Rect(
                        max(float(page_rect.x0), float(bbox[0]) - padding_pt),
                        max(float(page_rect.y0), float(bbox[1]) - padding_pt),
                        min(float(page_rect.x1), float(bbox[2]) + padding_pt),
                        min(float(page_rect.y1), float(bbox[3]) + padding_pt),
                    )
                    if padded.is_empty:
                        continue
                    pix = page.get_pixmap(clip=padded, dpi=dpi)
                    if pix.width > 0 and pix.height > 0:
                        pix.save(str(resolved))
                except Exception:
                    logging.debug("Failed to pad extracted PDF image %s", resolved, exc_info=True)
    finally:
        doc.close()


def _build_image_lookup(
    image_dir: Path, pymupdf: Any
) -> tuple[dict[Path, tuple[str | None, bytes]], dict[str, tuple[str | None, bytes]]]:
    """Scan extracted images, filter decorative fragments, and assign clean keys.

    Returns two lookup maps (by resolved path and by basename). Filtered images
    map to ``(None, b"")`` so their Markdown references can be stripped cleanly.
    """
    by_path: dict[Path, tuple[str | None, bytes]] = {}
    by_name: dict[str, tuple[str | None, bytes]] = {}
    index = 0
    for path in sorted(image_dir.rglob("*")):
        if not path.is_file():
            continue
        data = path.read_bytes()
        width, height = _image_dimensions(path, data, pymupdf)
        resolved = path.resolve()
        if is_decorative_image(width, height):
            entry: tuple[str | None, bytes] = (None, b"")
        else:
            index += 1
            suffix = path.suffix.lower() or ".png"
            key = f"{ASSET_DIR_NAME}/img_{index:04d}{suffix}"
            entry = (key, data)
        by_path[resolved] = entry
        by_name[path.name] = entry
    return by_path, by_name


def _rewrite_markdown_images(
    markdown: str,
    image_dir: Path,
    by_path: dict[Path, tuple[str | None, bytes]],
    by_name: dict[str, tuple[str | None, bytes]],
) -> tuple[str, dict[str, bytes]]:
    """Rewrite temp image paths to relative resource keys and drop filtered images."""
    resources: dict[str, bytes] = {}
    resolved_dir = image_dir.resolve()

    def lookup(raw_dest: str) -> tuple[str | None, bytes] | None:
        cleaned = raw_dest.strip()
        if cleaned.startswith("<") and cleaned.endswith(">"):
            cleaned = cleaned[1:-1].strip()
        candidates = [cleaned]
        unquoted = unquote(cleaned)
        if unquoted != cleaned:
            candidates.append(unquoted)
        for candidate in candidates:
            if not candidate or candidate.startswith(("http://", "https://", "data:", "/")):
                if candidate.startswith("/"):
                    try:
                        resolved = Path(candidate).resolve()
                        if resolved in by_path:
                            return by_path[resolved]
                    except OSError:
                        pass
                continue
            try:
                resolved = (resolved_dir / candidate).resolve()
                if resolved in by_path:
                    return by_path[resolved]
            except OSError:
                pass
        for candidate in candidates:
            name = Path(candidate.replace("\\", "/")).name
            if name in by_name:
                return by_name[name]
        return None

    def replace_match(match: re.Match[str]) -> str:
        raw_dest = match.group("dest").strip()
        title_part = ""
        title_match = _OPTIONAL_TITLE.match(raw_dest)
        if title_match and not (raw_dest.startswith("<") and raw_dest.endswith(">")):
            path_part = title_match.group("path").strip()
            title_part = title_match.group("title")
        else:
            path_part = raw_dest
        found = lookup(path_part)
        if found is None:
            return match.group(0)
        key, data = found
        if key is None:
            return ""
        resources[key] = data
        return f'{match.group("prefix")}{key}{title_part}{match.group("suffix")}'

    rewritten = _MD_IMAGE_REF.sub(replace_match, markdown)
    rewritten = re.sub(r"\n{3,}", "\n\n", rewritten)
    return rewritten, resources


def _extract_pdf_outline(source: Path, pymupdf: Any, page_count: int) -> list[tuple[str, int]]:
    """Extract top-level PDF outline bookmarks as deduplicated ``(title, 1-based page_num)`` pairs."""
    if page_count < 2:
        return []
    doc = pymupdf.open(str(source))
    try:
        raw_toc = doc.get_toc(simple=True) or []
    except Exception:
        return []
    finally:
        doc.close()

    entries: list[tuple[int, str, int]] = []
    for row in raw_toc:
        if not isinstance(row, (list, tuple)) or len(row) < 3:
            continue
        try:
            level = int(row[0])
            page_num = int(row[2])
        except (TypeError, ValueError):
            continue
        title = re.sub(r"\s+", " ", str(row[1] or "")).strip()
        if level >= 1 and title and 1 <= page_num <= page_count:
            entries.append((level, title[:120], page_num))
    if not entries:
        return []

    levels = sorted({lvl for lvl, _, _ in entries})
    best_deduped: list[tuple[str, int]] = []
    for target_level in levels:
        level_items = [(title, pno) for lvl, title, pno in entries if lvl == target_level]
        level_items.sort(key=lambda item: item[1])
        deduped: list[tuple[str, int]] = []
        for title, pno in level_items:
            if not deduped or deduped[-1][1] != pno:
                deduped.append((title, pno))
        if len(deduped) >= 2:
            return deduped
        if not best_deduped:
            best_deduped = deduped
    return best_deduped


def _build_pdf_chapters(
    page_markdowns: list[str],
    *,
    stem: str,
    page_count: int,
    outline: list[tuple[str, int]],
    truncation_notice: str,
    rewrite_fn: Callable[[str], str],
) -> list[tuple[str, str]]:
    """Split per-page PDF Markdown by outline bookmarks (or 20-page chunks when >20 pages)."""
    if not page_markdowns:
        return []

    def _compile_slice(slice_pages: list[str]) -> str:
        merged = merge_cross_page_paragraphs(slice_pages)
        normalized = normalize_markdown_headings(merged)
        return rewrite_fn(normalized).strip()

    chapters: list[tuple[str, str]] = []
    if len(outline) >= 2:
        first_page = outline[0][1]
        if first_page > 1:
            pre_md = _compile_slice(page_markdowns[: first_page - 1])
            if pre_md:
                chapters.append((f"{stem}（前言）", pre_md))
        for idx, (bk_title, start_p) in enumerate(outline):
            end_p = outline[idx + 1][1] - 1 if idx + 1 < len(outline) else page_count
            if start_p > end_p:
                continue
            ch_md = _compile_slice(page_markdowns[start_p - 1 : end_p])
            if ch_md:
                chapters.append((bk_title, ch_md))
    elif page_count > PDF_CHUNK_PAGES:
        for start_p in range(1, page_count + 1, PDF_CHUNK_PAGES):
            end_p = min(page_count, start_p + PDF_CHUNK_PAGES - 1)
            ch_md = _compile_slice(page_markdowns[start_p - 1 : end_p])
            if ch_md:
                chapters.append((f"{stem}（第 {start_p}-{end_p} 页）", ch_md))

    if len(chapters) < 2:
        return []
    if truncation_notice:
        last_title, last_md = chapters[-1]
        chapters[-1] = (last_title, f"{last_md}\n\n{truncation_notice}".strip())
    return chapters


def _render_scanned_fallback(
    source: Path, pymupdf: Any, *, dpi: int
) -> tuple[str, list[str], str, dict[str, bytes], list[str], int]:
    """Fallback for pure-scanned or empty-text PDFs that yield no Markdown."""
    resources: dict[str, bytes] = {}
    page_lines: list[str] = []
    warnings: list[str] = []
    truncation_notice = ""
    doc = pymupdf.open(str(source))
    try:
        if getattr(doc, "needs_pass", False):
            raise PdfImportError("该 PDF 已加密受密码保护，请先解除密码后再导入")
        total_pages = len(doc)
        if total_pages == 0:
            raise PdfImportError("PDF 不包含任何页面")
        page_limit = min(total_pages, MAX_FALLBACK_PAGES)
        for page_index in range(page_limit):
            page = doc.load_page(page_index)
            pix = page.get_pixmap(dpi=dpi)
            data = pix.tobytes("png")
            key = f"{ASSET_DIR_NAME}/page_{page_index + 1:04d}.png"
            resources[key] = data
            page_lines.append(f"![第 {page_index + 1} 页]({key})")
        if total_pages > MAX_FALLBACK_PAGES:
            omitted = total_pages - MAX_FALLBACK_PAGES
            notice = (
                f"该扫描件 PDF 共 {total_pages} 页，已渲染前 {MAX_FALLBACK_PAGES} 页，"
                f"剩余 {omitted} 页未渲染；建议拆分 PDF 后分批导入。"
            )
            warnings.append(notice)
            truncation_notice = f"> ⚠️ **扫描件页数截断提示**：{notice}"
    finally:
        doc.close()
    combined_lines = list(page_lines)
    if truncation_notice:
        combined_lines.append(truncation_notice)
    return "\n\n".join(combined_lines) + "\n", page_lines, truncation_notice, resources, warnings, page_limit


def convert_pdf_to_markdown(
    source: Path | str,
    *,
    dpi: int = DEFAULT_DPI,
    on_progress: Callable[[float], None] | None = None,
) -> PdfMarkdownResult:
    """Convert a PDF file into Markdown + normalized PNG resources via PyMuPDF.

    Raises ``PdfImportUnavailableError`` if ``pymupdf``/``pymupdf4llm`` is not
    installed, or ``PdfImportError`` if conversion fails.
    """
    pymupdf, pymupdf4llm = _load_pymupdf()
    pdf_path = Path(source)
    if not pdf_path.is_file():
        raise PdfImportError(f"PDF 文件不存在：{pdf_path}")

    _emit_progress(on_progress, 0.1)
    try:
        with tempfile.TemporaryDirectory(prefix="pymupdf-img-") as tmp_dir:
            work_dir = Path(tmp_dir)
            image_dir = work_dir / "images"
            image_dir.mkdir(parents=True, exist_ok=True)

            cleaned_pdf, repeated_norms, page_count = _prepare_cleaned_pdf(
                pdf_path, pymupdf, work_dir
            )
            _emit_progress(on_progress, 0.25)

            chunks, raw_markdown = _call_to_markdown(
                pymupdf4llm, cleaned_pdf, image_dir=image_dir, dpi=dpi
            )
            _emit_progress(on_progress, 0.65)

            # Collect per-page sup/sub spans and body-text flags from the cleaned PDF.
            sup_sub_by_page: list[list[tuple[str, str, str, str]]] = []
            page_has_body: list[bool] = []
            doc = pymupdf.open(str(cleaned_pdf))
            try:
                for pno in range(len(doc)):
                    page_obj = doc.load_page(pno)
                    sup_sub_by_page.append(_extract_page_sup_sub(page_obj))
                    page_has_body.append(_page_has_body_text(page_obj))
            finally:
                doc.close()

            if chunks is not None:
                # Recover sparse pages where layout engine misclassified body text as header/footer.
                dropped_pages = [
                    idx for idx, chunk in enumerate(chunks)
                    if idx < len(page_has_body)
                    and page_has_body[idx]
                    and not str(chunk.get("text") or "").strip()
                ]
                if dropped_pages:
                    recovered_chunks, _ = _call_to_markdown(
                        pymupdf4llm,
                        cleaned_pdf,
                        image_dir=image_dir,
                        dpi=dpi,
                        header=True,
                        footer=True,
                        pages=dropped_pages,
                    )
                    if recovered_chunks and len(recovered_chunks) == len(dropped_pages):
                        for p_idx, rec_chunk in zip(dropped_pages, recovered_chunks):
                            if str(rec_chunk.get("text") or "").strip():
                                chunks[p_idx] = rec_chunk

                _pad_extracted_images(
                    cleaned_pdf, chunks, image_dir, dpi=dpi, pymupdf=pymupdf
                )
                page_markdowns: list[str] = []
                for idx, chunk in enumerate(chunks):
                    page_text = str(chunk.get("text") or "")
                    page_text = strip_picture_text_blocks(page_text)
                    page_text = _strip_repeated_hf_lines(page_text, repeated_norms)
                    page_text = clean_markdown_artifacts(page_text)
                    if idx < len(sup_sub_by_page) and sup_sub_by_page[idx]:
                        page_text = apply_sup_sub_to_markdown(page_text, sup_sub_by_page[idx])
                    page_markdowns.append(page_text)
                combined_markdown = merge_cross_page_paragraphs(page_markdowns)
            else:
                page_markdowns = []
                combined_markdown = strip_picture_text_blocks(raw_markdown or "")
                combined_markdown = _strip_repeated_hf_lines(combined_markdown, repeated_norms)
                combined_markdown = clean_markdown_artifacts(combined_markdown)
                all_sup_sub = [item for page_items in sup_sub_by_page for item in page_items]
                if all_sup_sub:
                    combined_markdown = apply_sup_sub_to_markdown(combined_markdown, all_sup_sub)

            combined_markdown = normalize_markdown_headings(combined_markdown)
            _emit_progress(on_progress, 0.8)

            by_path, by_name = _build_image_lookup(image_dir, pymupdf)
            markdown, resources = _rewrite_markdown_images(
                combined_markdown, image_dir, by_path, by_name
            )

            warnings: list[str] = []
            truncation_notice = ""
            rendered_pages = page_count
            effective_page_mds = list(page_markdowns)
            is_pure_scanned = False
            if not markdown.strip():
                (
                    markdown,
                    scanned_page_mds,
                    truncation_notice,
                    resources,
                    warnings,
                    rendered_pages,
                ) = _render_scanned_fallback(pdf_path, pymupdf, dpi=dpi)
                effective_page_mds = scanned_page_mds
                is_pure_scanned = True
            elif chunks is not None and page_count >= 2:
                # Hybrid scanned PDF fallback: if a majority of pages have no body text and produced no
                # extracted text/images (e.g. 1 cover/watermark text page + N scanned image pages),
                # render each missing page as a PNG image in page order (capped at MAX_FALLBACK_PAGES).
                empty_page_indices = [
                    idx
                    for idx in range(min(page_count, len(page_markdowns), len(page_has_body)))
                    if not page_has_body[idx] and not page_markdowns[idx].strip()
                ]
                if empty_page_indices and len(empty_page_indices) * 2 >= page_count:
                    doc = pymupdf.open(str(pdf_path))
                    try:
                        fallback_limit = min(len(empty_page_indices), MAX_FALLBACK_PAGES)
                        for target_idx in empty_page_indices[:fallback_limit]:
                            if target_idx >= len(doc):
                                continue
                            pix = doc.load_page(target_idx).get_pixmap(dpi=dpi)
                            key = f"{ASSET_DIR_NAME}/page_{target_idx + 1:04d}.png"
                            resources[key] = pix.tobytes("png")
                            page_markdowns[target_idx] = f"![第 {target_idx + 1} 页]({key})"
                        if len(empty_page_indices) > MAX_FALLBACK_PAGES:
                            omitted = len(empty_page_indices) - MAX_FALLBACK_PAGES
                            notice = (
                                f"该混合扫描件 PDF 共 {page_count} 页（含 {len(empty_page_indices)} 页扫描页），"
                                f"已渲染前 {MAX_FALLBACK_PAGES} 页扫描图像，剩余 {omitted} 页未渲染；建议拆分 PDF 后分批导入。"
                            )
                            warnings.append(notice)
                            truncation_notice = f"> ⚠️ **扫描件页数截断提示**：{notice}"
                        rendered_pages = (page_count - len(empty_page_indices)) + fallback_limit
                    finally:
                        doc.close()
                    effective_page_mds = list(page_markdowns)
                    rebuilt = normalize_markdown_headings(merge_cross_page_paragraphs(page_markdowns))
                    markdown, extra_res = _rewrite_markdown_images(rebuilt, image_dir, by_path, by_name)
                    if truncation_notice:
                        markdown = f"{markdown.rstrip()}\n\n{truncation_notice}\n"
                    resources.update(extra_res)

            outline = _extract_pdf_outline(pdf_path, pymupdf, page_count)

            def _rewrite_chapter_text(raw_ch: str) -> str:
                if is_pure_scanned:
                    return raw_ch
                rewritten_ch, extra = _rewrite_markdown_images(raw_ch, image_dir, by_path, by_name)
                resources.update(extra)
                return rewritten_ch

            chapters = _build_pdf_chapters(
                effective_page_mds,
                stem=pdf_path.stem or "PDF 文档",
                page_count=len(effective_page_mds) if is_pure_scanned else page_count,
                outline=outline,
                truncation_notice=truncation_notice,
                rewrite_fn=_rewrite_chapter_text,
            )
        _emit_progress(on_progress, 1.0)
    except PdfImportError:
        raise
    except Exception as exc:
        raise PdfImportError(f"PyMuPDF 转换 PDF 失败：{exc}") from exc

    meta: dict[str, Any] = {
        "pdf_engine": "pymupdf4llm",
        "page_count": page_count,
        "rendered_pages": rendered_pages,
        "image_count": len(resources),
    }
    if warnings:
        meta["warnings"] = warnings
        meta["truncated"] = True

    return PdfMarkdownResult(
        markdown=markdown,
        resources=resources,
        metadata=meta,
        chapters=chapters,
    )
