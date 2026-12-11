"""Capability matrix for the multi-format import/export feature.

Single source of truth for the accepted extensions, the ingest and download
targets the routes expose, their labels and content types, the static fallback
table used when the Filee CLI is unavailable, and the cached capability
lookups. Every CLI call costs ~0.4 s, so results are cached (positive ~1 h,
negative ~5 min) behind a lock and :func:`reset_cache` exists for tests.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from pathlib import Path

DEFAULT_CLI = (Path(__file__).resolve().parents[1] / ".tools" / "filee" / "Filee-2.6.0-osx-arm64"
               / "Filee.app" / "Contents" / "MacOS" / "filee-cli")

MAX_UPLOAD_BYTES = 50 * 1024 * 1024
CLI_TIMEOUT = 20.0
CACHE_TTL = 3600.0
NEGATIVE_TTL = 300.0

# Extensions the import route accepts. txt/pptx are deliberately absent: txt has
# no useful structure to ingest and pptx needs the pandoc engine, which is not
# installed on this machine.
SOURCES = ["docx", "pdf", "epub", "hwpx", "md", "markdown", "html", "htm"]
INGEST_TARGETS = ["html", "md"]
DOWNLOAD_TARGETS = ["pdf", "docx", "epub", "hwpx", "txt", "html", "md"]
# Source export goes through Filee from Markdown; md/zip keep their own routes.
EXPORT_TARGETS = ["pdf", "docx", "epub", "hwpx", "txt", "html"]

LABELS = {
    "html": "HTML", "md": "MD", "pdf": "PDF", "docx": "DOCX", "epub": "EPUB",
    "hwpx": "HWPX", "txt": "TXT", "zip": "ZIP",
}
CONTENT_TYPES = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "epub": "application/epub+zip",
    "hwpx": "application/hwp+zip",
    "txt": "text/plain; charset=utf-8",
    "html": "text/html; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "zip": "application/zip",
}
# Extension -> Filee format id. Only the aliases differ from the extension.
FORMAT_IDS = {"markdown": "md", "htm": "html"}
NAMES = {
    "docx": "DOCX", "pdf": "PDF", "epub": "EPUB", "hwpx": "HWPX",
    "md": "Markdown", "markdown": "Markdown", "html": "HTML", "htm": "HTML",
}
# Ingest targets that never reach Filee: html -> html has no engine, and a
# Markdown upload keeps its own source instead of being converted to itself.
BYPASS_INGEST = {
    "html": ["html"], "htm": ["html"],
    "md": ["md"], "markdown": ["md"],
}
# Used when the CLI is missing or errors, so the UI still gets a usable matrix.
FALLBACK_TARGETS = {
    "docx": ["pdf", "docx", "epub", "hwpx", "txt", "html", "md"],
    "pdf": ["pdf", "docx", "epub", "hwpx", "txt", "html", "md"],
    "epub": ["pdf", "docx", "epub", "hwpx", "txt", "html", "md"],
    "hwpx": ["pdf", "docx", "epub", "hwpx", "txt", "html", "md"],
    "md": ["pdf", "docx", "epub", "hwpx", "txt", "html"],
    "markdown": ["pdf", "docx", "epub", "hwpx", "txt", "html"],
    "html": ["pdf", "docx", "epub", "hwpx", "txt", "md"],
    "htm": ["pdf", "docx", "epub", "hwpx", "txt", "md"],
}

_NOT_INSTALLED = {
    "notinstalled", "not_installed", "not-installed", "missing", "unavailable",
    "disabled", "error", "failed", "none", "unknown",
}

_CACHE: dict[str, tuple[float, object]] = {}
_CACHE_LOCK = threading.RLock()


class FormatLookupError(RuntimeError):
    """The CLI could not answer a capability question."""


def cli_path() -> Path:
    return Path(os.environ.get("FILEE_CLI") or DEFAULT_CLI)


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
    """Drop every cached CLI answer (tests and a CLI upgrade both need this)."""
    with _CACHE_LOCK:
        _CACHE.clear()


def _cached(key: str, producer):
    now = time.monotonic()
    with _CACHE_LOCK:
        entry = _CACHE.get(key)
        if entry is not None and entry[0] > now:
            return entry[1]
    try:
        value = producer()
    except Exception:
        value = None
    ttl = CACHE_TTL if value is not None else NEGATIVE_TTL
    with _CACHE_LOCK:
        _CACHE[key] = (now + ttl, value)
    return value


def _run_cli(args: list[str]) -> dict:
    cli = cli_path()
    if not cli.is_file():
        raise FormatLookupError(f"未找到 Filee 命令行工具：{cli}")
    try:
        completed = subprocess.run([str(cli), *args, "--json"], capture_output=True,
                                   timeout=CLI_TIMEOUT, check=False, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as exc:
        raise FormatLookupError(f"无法启动 Filee：{exc}") from exc
    text = (completed.stdout or b"").decode("utf-8", "replace").strip()
    if completed.returncode != 0:
        raise FormatLookupError(f"Filee 返回退出码 {completed.returncode}")
    try:
        document = json.loads(text) if text else None
    except ValueError as exc:
        raise FormatLookupError("Filee 返回的不是 JSON") from exc
    if not isinstance(document, dict):
        raise FormatLookupError("Filee 返回的报告格式无效")
    if "files" not in document and document.get("error"):
        raise FormatLookupError(str(document.get("error")))
    return document


def format_catalog() -> dict | None:
    """``filee formats --json``: the extension -> format id map."""
    return _cached(f"{cli_path()}|formats", lambda: _run_cli(["formats"]))


def format_detail(format_id: str) -> dict | None:
    """``filee formats <id> --json``: writable targets and engine requirements."""
    return _cached(f"{cli_path()}|formats|{format_id}", lambda: _run_cli(["formats", format_id]))


def engine_report() -> dict | None:
    """``filee engines --json``: which optional engines are installed."""
    return _cached(f"{cli_path()}|engines", lambda: _run_cli(["engines"]))


def format_id_for(ext: str) -> str:
    ext = normalize_ext(ext)
    catalog = format_catalog()
    if isinstance(catalog, dict):
        for item in catalog.get("formats") or []:
            if not isinstance(item, dict):
                continue
            extensions = [normalize_ext(value) for value in item.get("extensions") or []]
            if ext in extensions and item.get("id"):
                return str(item["id"]).lower()
    return FORMAT_IDS.get(ext, ext)


def installed_engines(report: dict | None = None) -> dict[str, bool]:
    if report is None:
        report = engine_report()
    result: dict[str, bool] = {}
    if not isinstance(report, dict):
        return result
    for item in report.get("engines") or []:
        if not isinstance(item, dict) or not item.get("id"):
            continue
        status = item.get("status")
        if status is None:
            result[str(item["id"])] = True
        else:
            result[str(item["id"])] = str(status).strip().lower() not in _NOT_INSTALLED
    return result


def _target_ids(detail: dict | None) -> list[str]:
    if not isinstance(detail, dict):
        return []
    ids: list[str] = []
    for item in detail.get("targets") or []:
        value = item.get("id") if isinstance(item, dict) else item
        if isinstance(value, str) and value.strip():
            ids.append(value.strip().lower())
    return ids


def _needs(detail: dict | None) -> dict[str, list[str]]:
    if not isinstance(detail, dict):
        return {}
    needs = detail.get("needsEngines")
    if not isinstance(needs, dict):
        return {}
    return {str(key).lower(): [str(engine) for engine in value or []]
            for key, value in needs.items() if isinstance(value, list)}


def _build_targets(ext: str, ids: list[str], needs: dict[str, list[str]],
                   engines: dict[str, bool], *, engines_known: bool) -> list[dict]:
    allowed = set(INGEST_TARGETS) | set(DOWNLOAD_TARGETS)
    chosen: set[str] = set()
    for target in ids:
        if target not in allowed:
            continue
        required = needs.get(target) or []
        if required and (not engines_known or any(not engines.get(engine, False) for engine in required)):
            continue  # An uninstalled engine can never produce this target.
        chosen.add(target)
    chosen.update(BYPASS_INGEST.get(ext, []))
    order = list(dict.fromkeys(INGEST_TARGETS + DOWNLOAD_TARGETS))
    return [{"id": target, "label": LABELS.get(target, target.upper()),
             "mode": "ingest" if target in INGEST_TARGETS else "download"}
            for target in order if target in chosen]


def capabilities(ext: object) -> dict:
    """Answer for ``GET /api/convert/formats?ext=``. Never raises."""
    ext = normalize_ext(ext)
    if ext not in SOURCES:
        return {"ext": ext, "enabled": True, "targets": []}
    format_id = format_id_for(ext)
    detail = format_detail(format_id)
    report = engine_report()
    engines = installed_engines(report)
    if detail is None:
        targets = _build_targets(ext, list(FALLBACK_TARGETS.get(ext, [])), {}, engines,
                                 engines_known=False)
        return {"ext": ext, "format": format_id, "name": NAMES.get(ext, ext.upper()),
                "enabled": True, "source": "fallback", "targets": targets, "engines": {}}
    targets = _build_targets(ext, _target_ids(detail), _needs(detail), engines,
                             engines_known=isinstance(report, dict))
    return {
        "ext": ext, "format": str(detail.get("id") or format_id).lower(),
        "name": str(detail.get("name") or NAMES.get(ext, ext.upper())),
        "enabled": True, "source": "filee", "targets": targets, "engines": engines,
    }


def ingest_targets_for(ext: object) -> list[str]:
    return [item["id"] for item in capabilities(ext).get("targets", [])
            if item.get("mode") == "ingest"]


def download_targets_for(ext: object) -> list[str]:
    return [item["id"] for item in capabilities(ext).get("targets", [])
            if item.get("mode") == "download"]


def conversion_targets_for(ext: object) -> list[str]:
    """Targets Filee itself can produce; the HTML bypass is ingest-only."""
    ext = normalize_ext(ext)
    bypass = set(BYPASS_INGEST.get(ext, []))
    return [item["id"] for item in capabilities(ext).get("targets", [])
            if item["id"] not in bypass]


def formats_payload() -> dict:
    """Answer for ``GET /api/convert/formats``."""
    return {"enabled": True, "sources": list(SOURCES), "ingestTargets": list(INGEST_TARGETS),
            "downloadTargets": list(DOWNLOAD_TARGETS)}
