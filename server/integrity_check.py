"""Storage integrity check: SQLite, DB->disk missing files, deep SHA-256, cross-platform names, and orphan media."""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import unquote

from .media_gc import scan_orphan_media
from .portable import is_windows_reserved_name
from .task_store import TaskStore

MAX_REPORTED_ITEMS = 200
MAX_PORTABLE_REL_PATH_LEN = 180
_WIN_ILLEGAL_NAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_MEDIA_REF_RE = re.compile(r"(?:/content/)?(_media/[^\s\"'<>()#?\\,]+)")
_FULL_ASSET_REF_RE = re.compile(r"/content/([^/\s\"'<>()#?\\,]+)/(assets/[^\s\"'<>()#?\\,]+)")
_HEX64_STEM_RE = re.compile(r"^[0-9a-f]{64}$")
_DRAWIO_FIGURE_RE = re.compile(r"""<figure\b[^>]*\bclass=["'][^"']*\brich-drawio\b[^"']*["'][^>]*>""", re.IGNORECASE)
_DRAWIO_ATTR_RE = re.compile(r"""(data-drawio-(?:src|svg))=["']([^"']+)["']""", re.IGNORECASE)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(256 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _resolve_folder(content_root: Path, source_id: str) -> str:
    if source_id == "d2l-zh" and not (content_root / "d2l-zh" / "manifest.json").is_file():
        return "d2l"
    return source_id


def _clean_ref(raw: str) -> str:
    return unquote(raw).split("?", 1)[0].split("#", 1)[0].strip().lstrip("/")


def _extract_media_and_asset_refs(text: str | None) -> tuple[set[str], set[str]]:
    media_refs: set[str] = set()
    asset_refs: set[str] = set()
    if not text:
        return media_refs, asset_refs
    normalized = text.replace("\\/", "/") if "\\/" in text else text
    for m in _MEDIA_REF_RE.findall(normalized):
        cleaned = _clean_ref(m)
        if cleaned.startswith("_media/"):
            media_refs.add(cleaned)
    for sid_raw, asset_raw in _FULL_ASSET_REF_RE.findall(normalized):
        sid = unquote(sid_raw).strip()
        asset = _clean_ref(asset_raw)
        if sid and asset.startswith("assets/"):
            asset_refs.add(f"{sid}/{asset}")
    return media_refs, asset_refs


def _scan_portability_issues(content_root: Path) -> tuple[list[dict[str, Any]], int]:
    """Scan content_root for Windows reserved names, illegal chars, case collisions, and long paths."""
    issues: list[dict[str, Any]] = []
    total_issues = 0
    if not content_root.is_dir():
        return issues, 0

    root_resolved = content_root.resolve()

    def _record(issue: dict[str, Any]) -> None:
        nonlocal total_issues
        total_issues += 1
        if len(issues) < MAX_REPORTED_ITEMS:
            issues.append(issue)

    for dirpath, dirnames, filenames in os.walk(root_resolved, followlinks=False):
        current = Path(dirpath)
        rel_dir = "" if current == root_resolved else current.relative_to(root_resolved).as_posix()

        # Check case-insensitive collisions among sibling entries (dirs + files)
        seen_lower: dict[str, str] = {}
        all_names = list(dirnames) + list(filenames)
        for name in all_names:
            lower = name.lower()
            if lower in seen_lower and seen_lower[lower] != name:
                rel_path = f"{rel_dir}/{name}" if rel_dir else name
                _record({
                    "kind": "case_collision",
                    "path": rel_path,
                    "detail": f"与同目录的「{seen_lower[lower]}」仅大小写不同，在 Windows/macOS 上会冲突",
                })
            else:
                seen_lower[lower] = name

            rel_path = f"{rel_dir}/{name}" if rel_dir else name
            if is_windows_reserved_name(name):
                _record({
                    "kind": "windows_reserved_name",
                    "path": rel_path,
                    "detail": f"「{name}」为 Windows 保留设备名",
                })
            elif _WIN_ILLEGAL_NAME_RE.search(name) or name.endswith((" ", ".")):
                _record({
                    "kind": "illegal_filename",
                    "path": rel_path,
                    "detail": f"文件名「{name}」包含 Windows 非法字符或尾随空格/句点",
                })

            if len(rel_path) > MAX_PORTABLE_REL_PATH_LEN:
                _record({
                    "kind": "path_too_long",
                    "path": rel_path,
                    "length": len(rel_path),
                    "detail": f"相对路径长度 {len(rel_path)} 超过 {MAX_PORTABLE_REL_PATH_LEN} 字符建议上限",
                })

    return issues, total_issues


def run_storage_integrity_check(
    store: TaskStore,
    content_root: Path,
    *,
    mode: str = "quick",
    active_import_source_ids: Iterable[str] = (),
) -> dict[str, Any]:
    """Run quick or deep storage integrity check across SQLite, disk files, hashes, names, and orphans."""
    started = time.monotonic()
    normalized_mode = "deep" if str(mode or "").strip().lower() == "deep" else "quick"
    root_resolved = content_root.resolve()

    # 1. SQLite integrity check
    sqlite_messages: list[str] = []
    sqlite_ok = True
    try:
        with store.db() as conn:
            pragma = "PRAGMA integrity_check" if normalized_mode == "deep" else "PRAGMA quick_check"
            rows = conn.execute(pragma).fetchall()
            sqlite_messages = [str(r[0]) for r in rows]
            sqlite_ok = len(sqlite_messages) == 1 and sqlite_messages[0].lower() == "ok"
    except Exception as exc:
        sqlite_ok = False
        sqlite_messages = [str(exc)]

    # 2 & 3. DB -> Disk missing check + optional Deep SHA-256 verification
    missing_files: list[dict[str, Any]] = []
    missing_seen: set[str] = set()
    missing_total = 0
    corrupted_files: list[dict[str, Any]] = []
    corrupted_total = 0
    checked_files = 0
    hashed_files = 0

    def _add_missing(source_id: str, rel_path: str, kind: str) -> None:
        nonlocal missing_total
        key = f"{source_id}:{rel_path}"
        if key in missing_seen:
            return
        missing_seen.add(key)
        missing_total += 1
        if len(missing_files) < MAX_REPORTED_ITEMS:
            missing_files.append({"sourceId": source_id, "path": rel_path, "kind": kind})

    def _add_corrupted(source_id: str, rel_path: str, kind: str, expected: str, actual: str) -> None:
        nonlocal corrupted_total
        corrupted_total += 1
        if len(corrupted_files) < MAX_REPORTED_ITEMS:
            corrupted_files.append({
                "sourceId": source_id,
                "path": rel_path,
                "kind": kind,
                "expected": expected[:16],
                "actual": actual[:16],
            })

    def _check_file(source_id: str, rel_under_root: str, kind: str, expected_checksum: str | None = None) -> None:
        nonlocal checked_files, hashed_files
        checked_files += 1
        candidate = (root_resolved / rel_under_root).resolve()
        if not candidate.is_relative_to(root_resolved) or not candidate.is_file():
            _add_missing(source_id, rel_under_root, kind)
            return
        if normalized_mode == "deep" and expected_checksum:
            expected_clean = expected_checksum.strip().lower()
            if len(expected_clean) == 64:
                hashed_files += 1
                try:
                    actual = _sha256_file(candidate)
                except OSError:
                    _add_missing(source_id, rel_under_root, kind)
                    return
                if actual != expected_clean:
                    _add_corrupted(source_id, rel_under_root, kind, expected_clean, actual)

    with store.db() as conn:
        # 2a. imported_pages
        for row in conn.execute(
            "SELECT source_id, local_path, checksum FROM imported_pages WHERE status='ok' AND local_path != ''"
        ):
            sid = str(row["source_id"])
            folder = _resolve_folder(root_resolved, sid)
            rel = f"{folder}/{str(row['local_path']).lstrip('/')}"
            _check_file(sid, rel, "page", row["checksum"])

        # 2b. imported_assets
        for row in conn.execute(
            "SELECT source_id, local_path, checksum FROM imported_assets WHERE local_path != ''"
        ):
            sid = str(row["source_id"])
            folder = _resolve_folder(root_resolved, sid)
            rel = f"{folder}/{str(row['local_path']).lstrip('/')}"
            _check_file(sid, rel, "asset", row["checksum"])

        # 2c. media table
        for row in conn.execute("SELECT id, local_path, checksum FROM media WHERE local_path != ''"):
            rel = str(row["local_path"]).lstrip("/")
            _check_file("_media", rel, "media", row["checksum"])

        # 2d. chapter_edits.body referenced media/assets
        for row in conn.execute("SELECT source_id, body FROM chapter_edits WHERE deleted=0 AND body IS NOT NULL"):
            sid = str(row["source_id"])
            body_html = str(row["body"] or "")
            media_refs, asset_refs = _extract_media_and_asset_refs(body_html)
            for m_rel in media_refs:
                stem = Path(m_rel).stem.lower()
                expected = stem if _HEX64_STEM_RE.match(stem) else None
                _check_file(sid, m_rel, "editor_media", expected)
            for a_rel in asset_refs:
                stem = Path(a_rel).stem.lower()
                expected = stem if _HEX64_STEM_RE.match(stem) else None
                _check_file(sid, a_rel, "editor_asset", expected)
            # Verify .drawio / .svg pair completeness for rich-drawio figures
            for fig_match in _DRAWIO_FIGURE_RE.finditer(body_html):
                attrs = dict(_DRAWIO_ATTR_RE.findall(fig_match.group(0)))
                has_src = bool(attrs.get("data-drawio-src", "").strip())
                has_svg = bool(attrs.get("data-drawio-svg", "").strip())
                if has_src and not has_svg:
                    _add_missing(sid, attrs["data-drawio-src"].lstrip("/"), "drawio_svg_pair")
                elif has_svg and not has_src:
                    _add_missing(sid, attrs["data-drawio-svg"].lstrip("/"), "drawio_src_pair")

        # 2e. reading_states.plan_json image evidence
        for row in conn.execute(
            "SELECT source_id, plan_json FROM reading_states "
            "WHERE plan_json IS NOT NULL AND plan_json != '' AND plan_json != '[]'"
        ):
            sid = str(row["source_id"])
            media_refs, asset_refs = _extract_media_and_asset_refs(row["plan_json"])
            for m_rel in media_refs:
                _check_file(sid, m_rel, "plan_media")
            for a_rel in asset_refs:
                _check_file(sid, a_rel, "plan_asset")

    # 4. Cross-platform filename / case collision / path length scan
    portability_issues, portability_total = _scan_portability_issues(root_resolved)

    # 5. Orphan media stats
    orphans = scan_orphan_media(store, root_resolved, active_import_source_ids=active_import_source_ids)

    duration_ms = int((time.monotonic() - started) * 1000)
    ok = sqlite_ok and missing_total == 0 and corrupted_total == 0 and portability_total == 0

    return {
        "ok": ok,
        "mode": normalized_mode,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "durationMs": duration_ms,
        "sqlite": {
            "ok": sqlite_ok,
            "messages": sqlite_messages[:20],
            "journalMode": getattr(store, "journal_mode", "WAL"),
        },
        "missingFiles": missing_files,
        "corruptedFiles": corrupted_files,
        "portabilityIssues": portability_issues,
        "orphanMedia": {
            "scannedFiles": orphans.get("scannedFiles", 0),
            "orphanCount": orphans.get("orphanCount", 0),
            "orphanBytes": orphans.get("orphanBytes", 0),
        },
        "summary": {
            "sqliteOk": sqlite_ok,
            "checkedFiles": checked_files,
            "hashedFiles": hashed_files,
            "missingCount": missing_total,
            "corruptedCount": corrupted_total,
            "portabilityIssueCount": portability_total,
            "orphanCount": orphans.get("orphanCount", 0),
            "orphanBytes": orphans.get("orphanBytes", 0),
        },
    }
