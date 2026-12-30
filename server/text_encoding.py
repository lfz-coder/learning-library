"""Character encoding auto-detection helpers for HTML, Markdown, and plain text imports."""
from __future__ import annotations

import codecs
import re
from pathlib import Path

_HTML_COMMENT_BYTES_RE = re.compile(rb"<!--.*?-->", re.DOTALL)
_META_CHARSET_RE = re.compile(
    rb"""<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)""",
    re.IGNORECASE,
)
_META_CONTENT_TYPE_RE = re.compile(
    rb"""<meta[^>]+http-equiv\s*=\s*["']?\s*content-type["']?[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9._-]+)""",
    re.IGNORECASE,
)
_XML_ENCODING_RE = re.compile(
    rb"""<\?xml[^>]+encoding\s*=\s*["']([A-Za-z0-9._-]+)["']""",
    re.IGNORECASE,
)

_ENCODING_ALIASES: dict[str, str] = {
    "gb2312": "gb18030",
    "gb_2312": "gb18030",
    "gb_2312-80": "gb18030",
    "gbk": "gb18030",
    "x-gbk": "gb18030",
    "cp936": "gb18030",
    "ms936": "gb18030",
    "csgb2312": "gb18030",
    "big5": "big5hkscs",
    "csbig5": "big5hkscs",
    "utf8": "utf-8",
    "utf-8": "utf-8",
    "utf_8": "utf-8",
    "latin1": "cp1252",
    "iso-8859-1": "cp1252",
}


def _normalize_encoding(name: str | None) -> str | None:
    if not name:
        return None
    cleaned = name.strip().lower().strip("\"'")
    if not cleaned:
        return None
    mapped = _ENCODING_ALIASES.get(cleaned, cleaned)
    try:
        return codecs.lookup(mapped).name
    except LookupError:
        return None


def _detect_bom_encoding(data: bytes) -> str | None:
    if data.startswith(b"\xff\xfe\x00\x00"):
        return "utf-32-le"
    if data.startswith(b"\x00\x00\xfe\xff"):
        return "utf-32-be"
    if data.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    if data.startswith(b"\xff\xfe"):
        return "utf-16-le"
    if data.startswith(b"\xfe\xff"):
        return "utf-16-be"
    return None


def _find_declared_html_encoding(data: bytes) -> str | None:
    # Strip HTML comments first so commented-out legacy <meta charset="gbk"> tags are ignored.
    head = _HTML_COMMENT_BYTES_RE.sub(b"", data[:8192])
    for pattern in (_META_CHARSET_RE, _META_CONTENT_TYPE_RE, _XML_ENCODING_RE):
        match = pattern.search(head)
        if match:
            try:
                raw_name = match.group(1).decode("ascii", errors="ignore")
            except Exception:
                continue
            enc = _normalize_encoding(raw_name)
            if enc:
                return enc
    return None


def _cjk_decode_score(enc_name: str, txt: str, detected_cjk: str | None) -> tuple[int, int, int]:
    """Lower score is better. Combines noise penalties with native Level-1 character frequency."""
    kana = sum(1 for ch in txt if ("\u3040" <= ch <= "\u30ff") or ("\u3100" <= ch <= "\u312f"))
    noise_syms = sum(
        1
        for ch in txt
        if ("\ue000" <= ch <= "\uf8ff")
        or ("\uff61" <= ch <= "\uff9f")
        or ("\u2500" <= ch <= "\u257f")
        or ("\uac00" <= ch <= "\ud7af")
    )
    cjk_ext_a = sum(1 for ch in txt if "\u3400" <= ch <= "\u4dbf")
    cjk = sum(1 for ch in txt if "\u4e00" <= ch <= "\u9fff")

    common_level1 = 0
    if enc_name == "gb18030":
        for ch in txt:
            if "\u4e00" <= ch <= "\u9fff":
                try:
                    encoded = ch.encode("gb2312")
                    if len(encoded) == 2 and 0xB0 <= encoded[0] <= 0xD7 and 0xA1 <= encoded[1] <= 0xFE:
                        common_level1 += 1
                except UnicodeEncodeError:
                    pass
    else:
        for ch in txt:
            if "\u4e00" <= ch <= "\u9fff":
                try:
                    encoded = ch.encode("big5")
                    if len(encoded) == 2 and 0xA4 <= encoded[0] <= 0xC6:
                        common_level1 += 1
                except UnicodeEncodeError:
                    pass

    noise = kana * 30 + noise_syms * 20 + cjk_ext_a * 8
    primary = noise - common_level1 * 5 - cjk
    cn_tie = 0 if (detected_cjk is not None and enc_name == detected_cjk) else 1
    default_tie = 0 if enc_name == "gb18030" else 1
    return (primary, cn_tie, default_tie)


def decode_text_bytes(data: bytes, *, is_html: bool = False) -> str:
    """Decode text/HTML bytes: BOM -> strict UTF-8 -> HTML meta/XML encoding -> GB18030 vs Big5."""
    if not data:
        return ""

    # 1. Explicit BOM takes highest precedence.
    bom_enc = _detect_bom_encoding(data)
    if bom_enc:
        try:
            text = data.decode(bom_enc)
            return text.lstrip("\ufeff")
        except UnicodeDecodeError:
            pass

    # 2. Strict UTF-8 check: pure ASCII or valid non-ASCII UTF-8 wins over stale <meta charset> tags.
    try:
        return data.decode("utf-8").lstrip("\ufeff")
    except UnicodeDecodeError:
        pass

    # 3. Declared HTML/XML charset (with HTML comments stripped).
    if is_html:
        declared = _find_declared_html_encoding(data)
        if declared and declared != "utf-8":
            try:
                return data.decode(declared).lstrip("\ufeff")
            except UnicodeDecodeError:
                pass

    # 4. Non-UTF-8 bytes without valid declaration: disambiguate GB18030 vs Big5.
    #    Only consult charset_normalizer as a tie-breaker when non-ASCII byte count >= 24
    #    so short Simplified GBK strings ("中国", "阅格", "测试") are never misclassified as Big5.
    non_ascii_count = sum(1 for b in data if b >= 0x80)
    detected_cjk: str | None = None
    if non_ascii_count >= 24:
        try:
            from charset_normalizer import from_bytes as _cn_from_bytes

            matches = _cn_from_bytes(data)
            for match in matches:
                norm = _normalize_encoding(match.encoding)
                if norm in ("gb18030", "big5hkscs", "big5"):
                    detected_cjk = norm
                    break
        except Exception:
            detected_cjk = None

    fallback_order: list[str] = ["gb18030", "big5hkscs", "big5"]
    strict_decoded: list[tuple[str, str]] = []
    seen_texts: set[str] = set()
    for enc in fallback_order:
        try:
            text = data.decode(enc)
        except UnicodeDecodeError:
            continue
        if text not in seen_texts:
            seen_texts.add(text)
            strict_decoded.append((enc, text))

    if len(strict_decoded) == 1:
        return strict_decoded[0][1].lstrip("\ufeff")
    if len(strict_decoded) > 1:
        strict_decoded.sort(key=lambda item: _cjk_decode_score(item[0], item[1], detected_cjk))
        return strict_decoded[0][1].lstrip("\ufeff")

    # 5. Lenient fallback: choose the decoding with the fewest replacement characters.
    all_candidates = ["utf-8", *fallback_order]
    best_text = ""
    best_bad = None
    for enc in all_candidates:
        text = data.decode(enc, errors="replace")
        bad = text.count("\ufffd")
        if best_bad is None or bad < best_bad:
            best_bad = bad
            best_text = text
            if bad == 0:
                break
    return best_text.lstrip("\ufeff")


def read_text_file(path: Path, *, is_html: bool = False) -> str:
    """Read a text or HTML file from disk using automatic encoding detection."""
    return decode_text_bytes(path.read_bytes(), is_html=is_html)


_CHARSET_META_SUB_RE = re.compile(
    r"""(<meta[^>]+charset\s*=\s*["']?\s*)([A-Za-z0-9._-]+)""",
    re.IGNORECASE,
)

_META_REFRESH_RE = re.compile(
    r"""<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*>""",
    re.IGNORECASE | re.DOTALL,
)

_RICH_HTML_HINT_RE = re.compile(
    r"""<svg\b|<style\b|<canvas\b|<foreignObject\b|class\s*=\s*["'][^"']*\bmermaid\b|\b(?:echarts|Plotly|Highcharts|d3\.select)\b""",
    re.IGNORECASE,
)
_RICH_HTML_CHART_CTOR_RE = re.compile(r"""\bnew\s+Chart\s*\(""")


def normalize_html_charset_for_utf8(html_text: str) -> str:
    """Ensure legacy <meta charset="gbk"> declarations do not conflict when serving decoded UTF-8."""
    if not html_text:
        return html_text
    return _CHARSET_META_SUB_RE.sub(r"\1utf-8", html_text, count=2)


def strip_meta_refresh(html_text: str) -> str:
    """Strip <meta http-equiv="refresh"> tags so sandboxed original HTML cannot self-navigate."""
    if not html_text:
        return html_text
    return _META_REFRESH_RE.sub("", html_text)


def detect_rich_html_hint(html_text: str) -> bool:
    """Return True when an HTML file contains rich visual styling/SVG/canvas/interactive diagrams."""
    if not html_text:
        return False
    return bool(_RICH_HTML_HINT_RE.search(html_text) or _RICH_HTML_CHART_CTOR_RE.search(html_text))
