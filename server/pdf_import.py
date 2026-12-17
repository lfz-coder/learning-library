"""PyMuPDF / pymupdf4llm-backed PDF to Markdown + image extractor.

Filee's built-in PdfPig engine only extracts standard bitmap XObjects and drops
vector diagrams and vector Form XObjects (Matplotlib/LaTeX/Illustrator figures,
architecture diagrams, etc.). This module uses ``pymupdf4llm.to_markdown`` with
``write_images=True`` so both bitmaps and vector graphics are preserved as PNG
resources mapped to clean ASCII-safe relative paths.

If ``pymupdf`` or ``pymupdf4llm`` is unavailable or fails on a file, callers
catch ``PdfImportError`` and fall back to ``FileeConverter``.
"""
from __future__ import annotations

import logging
import re
import struct
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote

DEFAULT_DPI = 150
MAX_FALLBACK_PAGES = 100
ASSET_DIR_NAME = "pdf_assets"

# Thresholds for filtering tiny decorative fragments (at 150 DPI, 1px ≈ 0.17mm).
MIN_EDGE_PX = 9          # Drop <= 8px hairlines / header rules / 1px strips
MIN_SMALL_BOX_PX = 20    # Drop < 20x20px tiny bullets / decorative dots
THIN_STRIP_EDGE_PX = 14  # Combined with high aspect ratio, catches border rules
THIN_STRIP_RATIO = 20.0

_MD_IMAGE_REF = re.compile(r"(?P<prefix>!\[[^\]]*\]\()(?P<dest>[^)\n]+)(?P<suffix>\))")
_OPTIONAL_TITLE = re.compile(r'^(?P<path>.+?)(?P<title>\s+"[^"]*")\s*$')


class PdfImportError(RuntimeError):
    """Raised when PyMuPDF-based PDF conversion fails and should fall back."""


class PdfImportUnavailableError(PdfImportError):
    """Raised when ``pymupdf`` or ``pymupdf4llm`` is not installed."""


@dataclass(frozen=True)
class PdfMarkdownResult:
    """Extracted Markdown text and normalized relative image resources."""

    markdown: str
    resources: dict[str, bytes] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)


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


def _render_scanned_fallback(
    source: Path, pymupdf: Any, *, dpi: int
) -> tuple[str, dict[str, bytes]]:
    """Fallback for pure-scanned or empty-text PDFs that yield no Markdown."""
    resources: dict[str, bytes] = {}
    lines: list[str] = []
    doc = pymupdf.open(str(source))
    try:
        if len(doc) == 0:
            raise PdfImportError("PDF 不包含任何页面")
        page_limit = min(len(doc), MAX_FALLBACK_PAGES)
        for page_index in range(page_limit):
            page = doc.load_page(page_index)
            pix = page.get_pixmap(dpi=dpi)
            data = pix.tobytes("png")
            key = f"{ASSET_DIR_NAME}/page_{page_index + 1:04d}.png"
            resources[key] = data
            lines.append(f"![第 {page_index + 1} 页]({key})")
    finally:
        doc.close()
    return "\n\n".join(lines) + "\n", resources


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
        # Validate that the file is a readable PDF before invoking pymupdf4llm.
        doc = pymupdf.open(str(pdf_path))
        try:
            page_count = len(doc)
        finally:
            doc.close()
        if page_count == 0:
            raise PdfImportError("PDF 不包含任何页面")

        with tempfile.TemporaryDirectory(prefix="pymupdf-img-") as tmp_dir:
            image_dir = Path(tmp_dir)
            raw_markdown = pymupdf4llm.to_markdown(
                str(pdf_path),
                write_images=True,
                image_path=str(image_dir),
                image_format="png",
                dpi=dpi,
                show_progress=False,
            )
            _emit_progress(on_progress, 0.7)
            if not isinstance(raw_markdown, str):
                raw_markdown = str(raw_markdown or "")
            by_path, by_name = _build_image_lookup(image_dir, pymupdf)
            markdown, resources = _rewrite_markdown_images(raw_markdown, image_dir, by_path, by_name)

        if not markdown.strip():
            markdown, resources = _render_scanned_fallback(pdf_path, pymupdf, dpi=dpi)
        _emit_progress(on_progress, 1.0)
    except PdfImportError:
        raise
    except Exception as exc:
        raise PdfImportError(f"PyMuPDF 转换 PDF 失败：{exc}") from exc

    return PdfMarkdownResult(
        markdown=markdown,
        resources=resources,
        metadata={"pdf_engine": "pymupdf4llm", "page_count": page_count, "image_count": len(resources)},
    )
