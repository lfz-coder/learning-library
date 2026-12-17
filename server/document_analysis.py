"""Small, dependency-free document safety and layout analysis helpers."""
from __future__ import annotations
import io
import re
import zipfile
from pathlib import Path
from typing import Any

_IMG = re.compile(r"<img\b[^>]*\bsrc\s*=\s*(['\"])(.*?)\1", re.I | re.S)

def analyse_layout(content: str | bytes | Path, kind: str = "html") -> dict[str, Any]:
    """Return backward-compatible layout metadata; no rendering decisions are made here."""
    if isinstance(content, bytes):
        text = content.decode("utf-8", "replace")
    elif isinstance(content, Path):
        text = ""
    else:
        text = str(content)
    features: list[str] = []
    if kind.lower() == "docx":
        source = io.BytesIO(content) if isinstance(content, bytes) else content
        try:
            with zipfile.ZipFile(source) as z:  # type: ignore[arg-type]
                text = z.read("word/document.xml").decode("utf-8", "replace")
        except (KeyError, zipfile.BadZipFile, TypeError):
            pass
    checks = {
        "columns": r"w:num\s*=|column-count|columns?\b",
        "text_boxes": r"w:txbxContent|text[-_ ]?box|textbox",
        "floating_or_anchored": r"wp:anchor|wp:float|position:absolute|float\s*:",
        "image_wrap": r"wp:wrap(?!None)|text-wrap|wrap[-_ ]?text",
        "complex_tables": r"gridSpan|vMerge|rowspan\s*=|colspan\s*=",
    }
    for name, pattern in checks.items():
        if re.search(pattern, text, re.I):
            features.append(name)
    return {"layout_complexity": "complex" if features else "simple", "features": features}

def image_references(text: str) -> list[str]:
    return [m.group(2).strip() for m in _IMG.finditer(text)]

def validate_asset_references(text: str, base: Path, *, resources: dict[str, bytes] | None = None) -> list[str]:
    """Return missing local image refs. Absolute/remote/data URLs are intentionally ignored."""
    missing = []
    resources = resources or {}
    for ref in image_references(text):
        if not ref or ref.startswith(("data:", "http:", "https:", "//", "/", "#")):
            continue
        clean = ref.split("?", 1)[0].split("#", 1)[0]
        if clean in resources or Path(clean).name in resources:
            continue
        if not (base / clean).is_file():
            missing.append(ref)
    return missing
