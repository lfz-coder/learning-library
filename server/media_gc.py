"""Orphan media scanner & safe double-checked garbage collector."""
from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import unquote

from .task_store import TaskStore

DEFAULT_GRACE_SECONDS = 600  # 10 minutes: protects unsaved editor draft uploads

_MEDIA_REF_RE = re.compile(r"(?:/content/)?(_media/[^\s\"'<>()#?\\,]+)")
_FULL_ASSET_REF_RE = re.compile(r"/content/([^/\s\"'<>()#?\\,]+)/(assets/[^\s\"'<>()#?\\,]+)")
_REL_ASSET_REF_RE = re.compile(r"(?:\.\./|\./|/)?(assets/[^\s\"'<>()#?\\,]+)")


def _clean_ref(raw: str) -> str:
    cleaned = unquote(raw).split("?", 1)[0].split("#", 1)[0].strip()
    return cleaned.lstrip("/")


def _scan_text_refs(
    text: str | None,
    *,
    default_folder: str | None,
    ref_media: set[str],
    ref_assets: set[str],
) -> None:
    if not text:
        return
    # Also normalize JSON-escaped slashes (\/) so references inside embedded JSON strings are caught.
    normalized = text.replace("\\/", "/") if "\\/" in text else text

    for match in _MEDIA_REF_RE.findall(normalized):
        cleaned = _clean_ref(match)
        if cleaned.startswith("_media/"):
            ref_media.add(cleaned)

    for sid_raw, asset_raw in _FULL_ASSET_REF_RE.findall(normalized):
        sid = unquote(sid_raw).strip()
        asset = _clean_ref(asset_raw)
        if sid and asset.startswith("assets/"):
            ref_assets.add(f"{sid}/{asset}")
            if sid == "d2l-zh":
                ref_assets.add(f"d2l/{asset}")

    if default_folder:
        for asset_raw in _REL_ASSET_REF_RE.findall(normalized):
            asset = _clean_ref(asset_raw)
            if asset.startswith("assets/"):
                ref_assets.add(f"{default_folder}/{asset}")
                if default_folder == "d2l-zh":
                    ref_assets.add(f"d2l/{asset}")


def _resolve_folder(content_root: Path, source_id: str) -> str:
    if source_id == "d2l-zh" and not (content_root / "d2l-zh" / "manifest.json").is_file():
        return "d2l"
    return source_id


def _collect_all_references(store: TaskStore, content_root: Path) -> tuple[set[str], set[str]]:
    """Collect media & asset references across all 7 authoritative reference sources."""
    ref_media: set[str] = set()
    ref_assets: set[str] = set()

    with store.db() as conn:
        # 1. chapter_edits.body (INCLUDING deleted=1 trash chapters!)
        for row in conn.execute("SELECT source_id, body FROM chapter_edits WHERE body IS NOT NULL"):
            folder = _resolve_folder(content_root, row["source_id"])
            _scan_text_refs(row["body"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)

        # 2. chapter_edit_history.body (protects all rollbackable history snapshots!)
        try:
            for row in conn.execute("SELECT source_id, body FROM chapter_edit_history WHERE body IS NOT NULL"):
                folder = _resolve_folder(content_root, row["source_id"])
                _scan_text_refs(row["body"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)
        except Exception:
            pass

        # 3. imported_pages.asset_refs
        for row in conn.execute("SELECT source_id, asset_refs FROM imported_pages WHERE asset_refs IS NOT NULL"):
            folder = _resolve_folder(content_root, row["source_id"])
            try:
                refs = json.loads(row["asset_refs"])
            except ValueError:
                continue
            if isinstance(refs, list):
                for item in refs:
                    if isinstance(item, str):
                        cleaned = _clean_ref(item)
                        while cleaned.startswith(("../", "./", "/")):
                            if cleaned.startswith("../"):
                                cleaned = cleaned[3:]
                            elif cleaned.startswith("./"):
                                cleaned = cleaned[2:]
                            else:
                                cleaned = cleaned[1:]
                        if cleaned.startswith("assets/"):
                            ref_assets.add(f"{folder}/{cleaned}")
                        elif cleaned.startswith("_media/"):
                            ref_media.add(cleaned)

        # 4. notes.quote & notes.content
        for row in conn.execute("SELECT source_id, quote, content FROM notes"):
            folder = _resolve_folder(content_root, row["source_id"])
            _scan_text_refs(row["quote"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)
            _scan_text_refs(row["content"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)

        # 5. reading_states.note & reading_states.plan_json (protects plan item image evidence!)
        for row in conn.execute(
            "SELECT source_id, note, plan_json FROM reading_states "
            "WHERE note != '' OR (plan_json IS NOT NULL AND plan_json != '' AND plan_json != '[]')"
        ):
            folder = _resolve_folder(content_root, row["source_id"])
            _scan_text_refs(row["note"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)
            _scan_text_refs(row["plan_json"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)

    # 6 & 7. Disk HTML snapshots (including versions/) & manifest.json
    if content_root.is_dir():
        for entry in sorted(content_root.iterdir()):
            if not entry.is_dir() or entry.is_symlink() or entry.name == "_media":
                continue
            folder = entry.name
            for walk_root, dirs, files in os.walk(entry, followlinks=False):
                rel_dir = Path(walk_root).relative_to(entry)
                if not rel_dir.parts:
                    # Skip assets/ directory itself when scanning HTML/manifest
                    dirs[:] = [d for d in dirs if d != "assets"]
                for fname in files:
                    if fname == "manifest.json" or fname.endswith(".html") or fname.endswith(".htm"):
                        fp = Path(walk_root) / fname
                        if fp.is_symlink():
                            continue
                        try:
                            text = fp.read_text(encoding="utf-8", errors="ignore")
                        except OSError:
                            continue
                        _scan_text_refs(text, default_folder=folder, ref_media=ref_media, ref_assets=ref_assets)

    return ref_media, ref_assets


def _source_name_map(store: TaskStore) -> dict[str, str]:
    names: dict[str, str] = {}
    for archived in (False, True):
        for src in store.list_sources(archived=archived):
            names[src["id"]] = src.get("name") or src["id"]
    return names


def scan_orphan_media(
    store: TaskStore,
    content_root: Path,
    *,
    active_import_source_ids: Iterable[str] = (),
    grace_seconds: int = DEFAULT_GRACE_SECONDS,
    now: float | None = None,
) -> dict[str, Any]:
    """Read-only scan for unreferenced files under _media/ and <sourceId>/assets/."""
    root_resolved = content_root.resolve()
    current_ts = time.time() if now is None else float(now)
    grace = max(0, int(grace_seconds))
    active_set = {str(s).strip() for s in active_import_source_ids if s}

    ref_media, ref_assets = _collect_all_references(store, root_resolved)
    source_names = _source_name_map(store)

    scanned_files = 0
    recent_protected = 0
    groups_map: dict[str, list[dict[str, Any]]] = {}

    def _consider_file(fp: Path, scope: str, ref_set: set[str]) -> None:
        nonlocal scanned_files, recent_protected
        if fp.is_symlink() or not fp.is_file():
            return
        try:
            st = fp.stat()
        except OSError:
            return
        scanned_files += 1
        rel_path = fp.relative_to(root_resolved).as_posix()
        if rel_path in ref_set:
            return
        if grace > 0 and (current_ts - st.st_mtime) < grace:
            recent_protected += 1
            return
        groups_map.setdefault(scope, []).append({
            "relPath": rel_path,
            "name": fp.name,
            "bytes": int(st.st_size),
            "mtime": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
        })

    # 1. Scan _media/
    media_dir = root_resolved / "_media"
    if media_dir.is_dir() and not media_dir.is_symlink():
        for walk_root, _dirs, files in os.walk(media_dir, followlinks=False):
            for fname in sorted(files):
                _consider_file(Path(walk_root) / fname, "_media", ref_media)

    # 2. Scan <sourceId>/assets/ (explicitly protecting bundled d2l/ and active imports)
    if root_resolved.is_dir():
        for entry in sorted(root_resolved.iterdir()):
            if not entry.is_dir() or entry.is_symlink():
                continue
            folder = entry.name
            if folder in ("_media", "d2l"):
                continue
            if folder in active_set:
                continue
            assets_dir = entry / "assets"
            if not assets_dir.is_dir() or assets_dir.is_symlink():
                continue
            for walk_root, _dirs, files in os.walk(assets_dir, followlinks=False):
                for fname in sorted(files):
                    _consider_file(Path(walk_root) / fname, folder, ref_assets)

    groups: list[dict[str, Any]] = []
    orphan_count = 0
    orphan_bytes = 0

    for scope, files in sorted(groups_map.items(), key=lambda kv: (0 if kv[0] == "_media" else 1, kv[0])):
        files.sort(key=lambda item: (-item["bytes"], item["relPath"]))
        g_bytes = sum(item["bytes"] for item in files)
        orphan_count += len(files)
        orphan_bytes += g_bytes
        label = "笔记与全局媒体 (_media)" if scope == "_media" else source_names.get(scope, scope)
        groups.append({
            "scope": scope,
            "label": label,
            "count": len(files),
            "bytes": g_bytes,
            "files": files,
        })

    return {
        "scannedFiles": scanned_files,
        "orphanCount": orphan_count,
        "orphanBytes": orphan_bytes,
        "graceSeconds": grace,
        "protected": {
            "recentFiles": recent_protected,
            "activeSources": sorted(active_set),
            "bundledDemoProtected": True,
            "trashAndHistoryProtected": True,
        },
        "groups": groups,
    }


def clean_orphan_media(
    store: TaskStore,
    content_root: Path,
    rel_paths: Any,
    *,
    active_import_source_ids: Iterable[str] = (),
    grace_seconds: int = DEFAULT_GRACE_SECONDS,
    now: float | None = None,
) -> dict[str, Any]:
    """Double-checked deletion of confirmed orphan media files."""
    if not isinstance(rel_paths, list) or not all(isinstance(p, str) for p in rel_paths):
        raise ValueError("relPaths 必须是字符串数组")

    from .file_commit import sync_dir
    with store.lock:
        root_resolved = content_root.resolve()
        # Re-scan immediately before deleting so newly referenced or protected files are never touched.
        fresh = scan_orphan_media(
            store,
            root_resolved,
            active_import_source_ids=active_import_source_ids,
            grace_seconds=grace_seconds,
            now=now,
        )
        eligible: dict[str, int] = {}
        for group in fresh["groups"]:
            for item in group["files"]:
                eligible[item["relPath"]] = item["bytes"]

        deleted_count = 0
        freed_bytes = 0
        skipped_count = 0
        seen: set[str] = set()

        for raw in rel_paths:
            rel = raw.strip().lstrip("/")
            if not rel or rel in seen:
                continue
            seen.add(rel)
            if rel not in eligible:
                skipped_count += 1
                continue
            target = (root_resolved / rel).resolve()
            if not target.is_relative_to(root_resolved) or target.is_symlink() or not target.is_file():
                skipped_count += 1
                continue
            try:
                size = target.stat().st_size
                # A crash can leave an unreferenced file for the next scan,
                # never a media row pointing at a removed file.
                if rel.startswith("_media/"):
                    with store.db() as conn:
                        conn.execute("DELETE FROM media WHERE local_path=?", (rel,))
                target.unlink()
                sync_dir(target.parent)
                deleted_count += 1
                freed_bytes += int(size)
            except OSError:
                skipped_count += 1

    return {
        "deletedCount": deleted_count,
        "freedBytes": freed_bytes,
        "skippedCount": skipped_count,
    }
