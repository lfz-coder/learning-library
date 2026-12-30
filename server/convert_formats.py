"""Capability matrix for the cross-platform multi-format import/export feature.

Single source of truth for the accepted extensions, the ingest and download
targets the routes expose, their labels and content types, and the available
cross-platform engines (PyMuPDF / pymupdf4llm, python-docx, ebooklib, mistune,
and optional bundled/system pandoc).
"""
from __future__ import annotations

import threading
from pathlib import Path

from .doc_converter import available_engines
from .runtime_tools import resolve_pandoc

MAX_UPLOAD_BYTES = 50 * 1024 * 1024

SOURCES = ["docx", "pdf", "epub", "md", "markdown", "txt", "html", "htm", "drawio", "zip"]
INGEST_TARGETS = ["html", "md"]
DOWNLOAD_TARGETS = ["pdf", "docx", "epub", "txt", "html", "md"]
# Source export converts from staged Markdown; md/zip keep their own routes.
EXPORT_TARGETS = ["pdf", "docx", "epub", "txt", "html"]

LABELS = {
    "html": "HTML",
    "md": "MD",
    "pdf": "PDF",
    "docx": "DOCX",
    "epub": "EPUB",
    "txt": "TXT",
    "zip": "ZIP",
}
CONTENT_TYPES = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "epub": "application/epub+zip",
    "txt": "text/plain; charset=utf-8",
    "html": "text/html; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "zip": "application/zip",
}
FORMAT_IDS = {"markdown": "md", "htm": "html"}
NAMES = {
    "docx": "DOCX",
    "pdf": "PDF",
    "epub": "EPUB",
    "md": "Markdown",
    "markdown": "Markdown",
    "txt": "TXT",
    "html": "HTML",
    "htm": "HTML",
    "drawio": "draw.io",
    "zip": "离线资料包 (ZIP)",
}
# Ingest targets that keep their original source without format conversion.
BYPASS_INGEST = {
    "html": ["html"],
    "htm": ["html"],
    "md": ["md"],
    "markdown": ["md"],
    "drawio": ["html"],
    "zip": ["html"],
}

_SOURCE_TARGETS: dict[str, list[str]] = {
    "docx": ["html", "md", "pdf", "docx", "epub", "txt"],
    "pdf": ["html", "md", "pdf", "docx", "epub", "txt"],
    "epub": ["html", "md", "pdf", "docx", "epub", "txt"],
    "md": ["html", "pdf", "docx", "epub", "txt"],
    "markdown": ["html", "pdf", "docx", "epub", "txt"],
    "txt": ["html", "md", "pdf", "docx", "epub"],
    "html": ["md", "pdf", "docx", "epub", "txt"],
    "htm": ["md", "pdf", "docx", "epub", "txt"],
    "drawio": ["html"],
    "zip": ["html"],
}

_CACHE_LOCK = threading.RLock()
_ENGINES_CACHE: dict[str, bool] | None = None


def pandoc_path() -> Path | None:
    return resolve_pandoc()


def has_pandoc() -> bool:
    return pandoc_path() is not None


def normalize_ext(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip().lstrip(".").lower()


def extension_of(filename: str) -> str:
    return normalize_ext(Path(str(filename or "")).suffix)


def is_source_ext(ext: str) -> bool:
    return normalize_ext(ext) in SOURCES


def content_type_for(target: str) -> str:
    return CONTENT_TYPES.get(str(target or "").lower(), "application/octet-stream")


def reset_cache() -> None:
    """Drop cached engine detection results (used by tests and runtime updates)."""
    global _ENGINES_CACHE
    with _CACHE_LOCK:
        _ENGINES_CACHE = None


def installed_engines() -> dict[str, bool]:
    global _ENGINES_CACHE
    with _CACHE_LOCK:
        if _ENGINES_CACHE is None:
            _ENGINES_CACHE = available_engines()
        return dict(_ENGINES_CACHE)


def format_id_for(ext: str) -> str:
    ext = normalize_ext(ext)
    return FORMAT_IDS.get(ext, ext)


def _target_available(target: str, engines: dict[str, bool]) -> bool:
    if target in ("html", "md", "txt"):
        return True
    if target == "docx":
        return bool(engines.get("pandoc") or engines.get("docx"))
    if target == "epub":
        return bool(engines.get("pandoc") or engines.get("epub"))
    if target == "pdf":
        return bool(engines.get("pymupdf"))
    return False


def _source_supported(ext: str, engines: dict[str, bool]) -> bool:
    if ext in ("md", "markdown", "txt", "html", "htm", "drawio", "zip"):
        return True
    if ext == "docx":
        return True  # python-docx + stdlib OOXML fallback
    if ext == "epub":
        return True  # ebooklib + stdlib zipfile XHTML fallback
    if ext == "pdf":
        return bool(engines.get("pymupdf") and engines.get("pymupdf4llm"))
    return False


def capabilities(ext: object) -> dict:
    """Answer for ``GET /api/convert/formats?ext=``. Never raises."""
    ext = normalize_ext(ext)
    if ext not in SOURCES:
        return {"ext": ext, "enabled": True, "targets": []}

    engines = installed_engines()
    format_id = format_id_for(ext)
    if not _source_supported(ext, engines):
        return {
            "ext": ext,
            "format": format_id,
            "name": NAMES.get(ext, ext.upper()),
            "enabled": True,
            "source": "builtin",
            "targets": [],
            "engines": engines,
        }

    chosen: set[str] = set()
    for target in _SOURCE_TARGETS.get(ext, []):
        if _target_available(target, engines):
            chosen.add(target)
    chosen.update(BYPASS_INGEST.get(ext, []))

    order = list(dict.fromkeys(INGEST_TARGETS + DOWNLOAD_TARGETS))
    targets = [
        {
            "id": target,
            "label": LABELS.get(target, target.upper()),
            "mode": "ingest" if target in INGEST_TARGETS else "download",
        }
        for target in order
        if target in chosen
    ]
    return {
        "ext": ext,
        "format": format_id,
        "name": NAMES.get(ext, ext.upper()),
        "enabled": True,
        "source": "builtin",
        "targets": targets,
        "engines": engines,
    }


def ingest_targets_for(ext: object) -> list[str]:
    return [
        item["id"]
        for item in capabilities(ext).get("targets", [])
        if item.get("mode") == "ingest"
    ]


def download_targets_for(ext: object) -> list[str]:
    return [
        item["id"]
        for item in capabilities(ext).get("targets", [])
        if item.get("mode") == "download"
    ]


def conversion_targets_for(ext: object) -> list[str]:
    """Targets the converter can produce; bypass targets are ingest-only."""
    ext = normalize_ext(ext)
    bypass = set(BYPASS_INGEST.get(ext, []))
    return [
        item["id"]
        for item in capabilities(ext).get("targets", [])
        if item["id"] not in bypass
    ]


def formats_payload() -> dict:
    """Answer for ``GET /api/convert/formats``."""
    return {
        "enabled": True,
        "sources": list(SOURCES),
        "ingestTargets": list(INGEST_TARGETS),
        "downloadTargets": list(DOWNLOAD_TARGETS),
    }
