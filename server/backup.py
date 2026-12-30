"""Full library backup (JSON + streaming ZIP) and hardened restore."""
from __future__ import annotations

import hashlib
import html as html_lib
import json
import os
import posixpath
import re
import shutil
import stat
import tempfile
import time
import unicodedata
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Callable
from urllib.parse import quote, unquote

from bs4 import BeautifulSoup, Tag

from .task_store import (
    TaskStore,
    normalize_note_color,
    normalize_note_style,
    normalize_note_tags,
    normalize_plan_items,
    utc_now,
)
from .trash import validate_safe_id

BACKUP_FORMAT_VERSION = 3
DEFAULT_MAX_BACKUP_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB upload cap
MAX_ZIP_FILES = 50_000
MAX_ZIP_UNCOMPRESSED_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB decompression cap
MAX_SINGLE_SOURCE_ZIP_FILES = 10_000
MAX_SINGLE_SOURCE_ZIP_BYTES = 1 * 1024 * 1024 * 1024  # 1 GiB decompression cap for single-source ZIP
MAX_BACKUP_JSON_BYTES = 256 * 1024 * 1024  # 256 MiB for backup.json itself
CHUNK_SIZE = 256 * 1024

STORED_EXTENSIONS = frozenset({
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico",
    ".pdf", ".mp4", ".webm", ".mov", ".mp3", ".m4a", ".ogg", ".wav",
    ".woff", ".woff2", ".zip", ".gz", ".br", ".epub",
})

RECOGNIZED_BACKUP_KEYS = (
    "sourceGroups",
    "sources",
    "archivedSources",
    "chapterEdits",
    "chapterEditHistory",
    "chapterOrders",
    "readingStates",
    "notes",
    "importedPages",
    "importedAssets",
    "media",
    "vocabulary",
    "reviewSchedules",
    "chapterSubtitles",
)


def get_max_backup_bytes() -> int:
    raw = os.environ.get("LEARNING_BACKUP_MAX_BYTES")
    if raw is None:
        return DEFAULT_MAX_BACKUP_BYTES
    try:
        return max(1024 * 1024, int(raw))
    except ValueError:
        return DEFAULT_MAX_BACKUP_BYTES


def _query_backup_tables(store: TaskStore, conn: Any, *, include_subtitles: bool = True) -> dict[str, Any]:
    group_rows = conn.execute(
        "SELECT id, name, sort_order, created_at, updated_at FROM source_groups ORDER BY sort_order ASC, created_at ASC"
    ).fetchall()
    active_rows = conn.execute(
        "SELECT payload, archived_at, group_id, pinned, pinned_at FROM sources WHERE archived=0 ORDER BY created_at"
    ).fetchall()
    archived_rows = conn.execute(
        "SELECT payload, archived_at, group_id, pinned, pinned_at FROM sources WHERE archived=1 ORDER BY created_at"
    ).fetchall()
    chapter_edits = [dict(r) for r in conn.execute("SELECT * FROM chapter_edits").fetchall()]
    chapter_history = [
        dict(r)
        for r in conn.execute(
            "SELECT source_id, page_id, title, body, origin, revision, char_count, created_at "
            "FROM chapter_edit_history ORDER BY id ASC"
        ).fetchall()
    ]
    chapter_orders = [dict(r) for r in conn.execute("SELECT * FROM chapter_orders")]
    reading_states = [dict(r) for r in conn.execute("SELECT * FROM reading_states").fetchall()]
    notes = [dict(r) for r in conn.execute("SELECT * FROM notes").fetchall()]
    imported_pages = [dict(r) for r in conn.execute("SELECT * FROM imported_pages").fetchall()]
    imported_assets = [dict(r) for r in conn.execute("SELECT * FROM imported_assets").fetchall()]
    media = [dict(r) for r in conn.execute("SELECT * FROM media").fetchall()]
    vocabulary = [dict(r) for r in conn.execute("SELECT * FROM vocabulary ORDER BY created_at ASC").fetchall()]
    review_schedules = [
        dict(r)
        for r in conn.execute("SELECT * FROM review_schedules ORDER BY item_type, item_id").fetchall()
    ]
    chapter_subtitles: list[dict[str, Any]] = []
    if include_subtitles:
        has_sub_table = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapter_subtitles'"
        ).fetchone()
        if has_sub_table:
            chapter_subtitles = [dict(r) for r in conn.execute("SELECT * FROM chapter_subtitles").fetchall()]

    payload: dict[str, Any] = {
        "formatVersion": BACKUP_FORMAT_VERSION,
        "exportedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "sourceGroups": [store._group_row(r) for r in group_rows],
        "sources": [store._source_row(r, include_archived_at=False) for r in active_rows],
        "archivedSources": [store._source_row(r, include_archived_at=True) for r in archived_rows],
        "chapterEdits": chapter_edits,
        "chapterEditHistory": chapter_history,
        "chapterOrders": chapter_orders,
        "readingStates": reading_states,
        "notes": notes,
        "importedPages": imported_pages,
        "importedAssets": imported_assets,
        "media": media,
        "vocabulary": vocabulary,
        "reviewSchedules": review_schedules,
    }
    if include_subtitles:
        payload["chapterSubtitles"] = chapter_subtitles
    return payload


def build_backup_payload(
    store: TaskStore,
    *,
    conn: Any = None,
    include_subtitles: bool = True,
) -> dict[str, Any]:
    """Export all user & library business tables (excluding FTS5, diagnostics, tasks, and mcp_token)."""
    if conn is not None:
        return _query_backup_tables(store, conn, include_subtitles=include_subtitles)
    with store.lock, store.db() as active_conn:
        active_conn.execute("BEGIN")
        return _query_backup_tables(store, active_conn, include_subtitles=include_subtitles)


def _safe_folder_name(folder: str) -> str:
    if folder in ("_media", "d2l"):
        return folder
    return validate_safe_id(folder, "内容目录")


def _select_source_folders(
    content_root: Path,
    source_ids: list[str],
    source_folder_hints: dict[str, str] | None = None,
) -> list[str]:
    folders: list[str] = []
    seen: set[str] = set()
    for sid in source_ids:
        try:
            validate_safe_id(sid, "资料源 ID")
        except ValueError:
            continue
        folder = sid
        if not (content_root / folder).is_dir():
            hint = (source_folder_hints or {}).get(sid, "").strip()
            if hint:
                try:
                    safe_hint = _safe_folder_name(hint)
                    if (content_root / safe_hint).is_dir():
                        folder = safe_hint
                except ValueError:
                    pass
            if folder == sid and sid == "d2l-zh" and (content_root / "d2l").is_dir():
                folder = "d2l"
        if folder not in seen and (content_root / folder).is_dir():
            seen.add(folder)
            folders.append(folder)
    return folders


def _walk_error(error):
    raise error


def create_backup_zip(store: TaskStore, content_root: Path) -> tuple[Path, str, dict[str, Any]]:
    with store.lock:
        return _create_backup_zip(store, content_root)


def _create_backup_zip(store: TaskStore, content_root: Path) -> tuple[Path, str, dict[str, Any]]:
    """Build a streaming disk-backed ZIP64 backup archive; caller must unlink the returned Path."""
    payload = build_backup_payload(store)
    root_resolved = content_root.resolve()
    all_sources = [
        s
        for s in (*(payload.get("sources") or []), *(payload.get("archivedSources") or []))
        if isinstance(s, dict) and s.get("id")
    ]
    all_source_ids = [str(s["id"]) for s in all_sources]
    source_folder_hints: dict[str, str] = {}
    for s in all_sources:
        raw_folder = str(s.get("folder") or "").strip()
        if raw_folder and "/" not in raw_folder and "\\" not in raw_folder and raw_folder not in (".", ".."):
            source_folder_hints[str(s["id"])] = raw_folder
    source_folders = _select_source_folders(
        root_resolved,
        all_source_ids,
        source_folder_hints=source_folder_hints,
    )

    fd, tmp_name = tempfile.mkstemp(prefix="ll-backup-", suffix=".zip")
    os.close(fd)
    tmp_path = Path(tmp_name)
    file_count = 0
    total_content_bytes = 0

    try:
        with zipfile.ZipFile(tmp_path, mode="w", allowZip64=True) as zf:
            payload_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            zf.writestr("backup.json", payload_bytes, compress_type=zipfile.ZIP_DEFLATED)

            # 1. _media/
            media_dir = root_resolved / "_media"
            if media_dir.is_dir():
                for walk_root, _dirs, files in os.walk(media_dir, followlinks=False, onerror=_walk_error):
                    for name in sorted(files):
                        fp = Path(walk_root) / name
                        if fp.is_symlink() or not fp.is_file():
                            continue
                        rel = fp.relative_to(root_resolved).as_posix()
                        comp = zipfile.ZIP_STORED if fp.suffix.lower() in STORED_EXTENSIONS else zipfile.ZIP_DEFLATED
                        zf.write(fp, arcname=f"content/{rel}", compress_type=comp)
                        file_count += 1
                        total_content_bytes += fp.stat().st_size

            # 2. Valid source folders (excluding versions/ crawler archives)
            for folder in source_folders:
                folder_dir = (root_resolved / folder).resolve()
                if folder_dir.parent != root_resolved or not folder_dir.is_dir():
                    continue
                for walk_root, dirs, files in os.walk(folder_dir, followlinks=False, onerror=_walk_error):
                    rel_dir = Path(walk_root).relative_to(folder_dir)
                    # Prune top-level versions/ directory (re-crawl archive, excluded from backup)
                    if not rel_dir.parts:
                        dirs[:] = [d for d in sorted(dirs) if d != "versions"]
                    else:
                        dirs.sort()
                    for name in sorted(files):
                        fp = Path(walk_root) / name
                        if fp.is_symlink() or not fp.is_file():
                            continue
                        rel = fp.relative_to(root_resolved).as_posix()
                        comp = zipfile.ZIP_STORED if fp.suffix.lower() in STORED_EXTENSIONS else zipfile.ZIP_DEFLATED
                        zf.write(fp, arcname=f"content/{rel}", compress_type=comp)
                        file_count += 1
                        total_content_bytes += fp.stat().st_size

            meta = {
                "formatVersion": BACKUP_FORMAT_VERSION,
                "exportedAt": payload["exportedAt"],
                "contentFiles": file_count,
                "contentBytes": total_content_bytes,
                "counts": {
                    "groups": len(payload["sourceGroups"]),
                    "sources": len(payload["sources"]) + len(payload["archivedSources"]),
                    "chapters": len(payload["chapterEdits"]),
                    "history": len(payload["chapterEditHistory"]),
                    "states": len(payload["readingStates"]),
                    "notes": len(payload["notes"]),
                    "importedPages": len(payload["importedPages"]),
                    "importedAssets": len(payload["importedAssets"]),
                    "media": len(payload["media"]),
                    "vocabulary": len(payload["vocabulary"]),
                    "reviewSchedules": len(payload["reviewSchedules"]),
                },
            }
            zf.writestr(
                "backup_meta.json",
                json.dumps(meta, ensure_ascii=False, indent=2).encode("utf-8"),
                compress_type=zipfile.ZIP_DEFLATED,
            )
        with zipfile.ZipFile(tmp_path) as check:
            if check.testzip() is not None:
                raise IOError("备份校验失败")
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    date_tag = time.strftime("%Y-%m-%d", time.gmtime())
    filename = f"learning-library-backup-{date_tag}.zip"
    return tmp_path, filename, meta


def restore_backup_json(store: TaskStore, data: Any, *, mode: str = "merge") -> dict[str, int]:
    """Validate and restore JSON backup payload in a single atomic SQLite transaction.

    mode:
      - "merge" (default): upsert records by ID without deleting local-only records.
      - "replace": replace all core business tables atomically while preserving app_meta
        (mcp_token, library_id, etc.), import_tasks, diagnostics, and local cold media files.
    """
    if mode not in ("merge", "replace"):
        raise ValueError("不支持的恢复模式，请使用 replace 或 merge")
    if not isinstance(data, dict) or not any(k in data for k in RECOGNIZED_BACKUP_KEYS):
        raise ValueError("备份文件格式无效")

    if any(key in data and not isinstance(data[key], list) for key in RECOGNIZED_BACKUP_KEYS):
        raise ValueError("备份数据表格式无效")
    counts = {
        "groups": 0,
        "sources": 0,
        "chapters": 0,
        "history": 0,
        "states": 0,
        "notes": 0,
        "importedPages": 0,
        "importedAssets": 0,
        "media": 0,
        "vocabulary": 0,
        "reviewSchedules": 0,
        "chapterSubtitles": 0,
    }
    now = utc_now()

    with store.lock, store.db() as conn:
        has_subtitles_table = bool(
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapter_subtitles'"
            ).fetchone()
        )
        if mode == "replace":
            for table in (
                "review_schedules",
                "vocabulary",
                "media",
                "imported_assets",
                "imported_pages",
                "notes",
                "reading_states",
                "chapter_orders",
                "chapter_edit_history",
                "chapter_edits",
                "sources",
                "source_groups",
            ):
                conn.execute(f"DELETE FROM {table}")
            if has_subtitles_table:
                conn.execute("DELETE FROM chapter_subtitles")
            # Clear FTS5 index tables so stale hits never appear before rebuild.
            for fts_table in ("search_fts", "search_docs"):
                has_tbl = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                    (fts_table,),
                ).fetchone()
                if has_tbl:
                    conn.execute(f"DELETE FROM {fts_table}")
        # Invalidate search_index_version in BOTH replace and merge modes so
        # background FTS5 rebuild is always triggered for restored/merged rows.
        conn.execute("DELETE FROM app_meta WHERE key='search_index_version'")

        for grp in data.get("sourceGroups") or []:
            if not isinstance(grp, dict) or not grp.get("id") or not isinstance(grp.get("name"), str) or not grp["name"].strip():
                continue
            conn.execute(
                """INSERT INTO source_groups(id,name,sort_order,created_at,updated_at) VALUES(?,?,?,?,?)
                   ON CONFLICT(id) DO UPDATE SET name=excluded.name,sort_order=excluded.sort_order,updated_at=excluded.updated_at""",
                (
                    str(grp["id"]),
                    grp["name"].strip()[:40],
                    int(grp.get("sortOrder") if grp.get("sortOrder") is not None else (grp.get("sort_order") or 0)),
                    grp.get("createdAt") or grp.get("created_at") or now,
                    grp.get("updatedAt") or grp.get("updated_at") or now,
                ),
            )
            counts["groups"] += 1

        valid_group_ids = {r[0] for r in conn.execute("SELECT id FROM source_groups").fetchall()}

        for archived_flag, key in ((0, "sources"), (1, "archivedSources")):
            for src in data.get(key) or []:
                if not isinstance(src, dict) or not src.get("id") or not src.get("name"):
                    continue
                is_archived = bool(archived_flag) or bool(src.get("archivedAt") or src.get("archived_at"))
                effective_archived = 1 if is_archived else 0
                clean = {
                    k: v
                    for k, v in src.items()
                    if k not in (
                        "imported", "archivedAt", "archived_at", "diskBytes", "retentionDays",
                        "groupId", "group_id", "pinned", "pinnedAt", "pinned_at",
                    )
                }
                archived_at = (src.get("archivedAt") or src.get("archived_at") or now) if effective_archived else None
                raw_group_id = src.get("groupId") if "groupId" in src else src.get("group_id")
                group_id = raw_group_id if isinstance(raw_group_id, str) and raw_group_id in valid_group_ids else None
                pinned_flag = int(bool(src.get("pinned", 0)))
                pinned_at = (src.get("pinnedAt") or src.get("pinned_at") or now) if pinned_flag else None
                conn.execute(
                    """INSERT INTO sources(id,payload,created_at,updated_at,archived,archived_at,group_id,pinned,pinned_at) VALUES(?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,
                         archived=excluded.archived,archived_at=excluded.archived_at,
                         group_id=excluded.group_id,pinned=excluded.pinned,pinned_at=excluded.pinned_at""",
                    (
                        clean["id"],
                        json.dumps(clean, ensure_ascii=False),
                        clean.get("createdAt") or now,
                        clean.get("updatedAt") or now,
                        effective_archived,
                        archived_at,
                        group_id,
                        pinned_flag,
                        pinned_at,
                    ),
                )
                counts["sources"] += 1

        for ch in data.get("chapterEdits") or []:
            if not isinstance(ch, dict) or not ch.get("source_id") or not ch.get("id"):
                continue
            sid = str(ch["source_id"])
            pid = str(ch["id"])
            new_body = ch.get("body")
            # Preserve existing local chapter body as a rollbackable history snapshot if overwritten.
            existing = conn.execute(
                "SELECT title, body, revision FROM chapter_edits WHERE source_id=? AND id=?",
                (sid, pid),
            ).fetchone()
            if existing and existing["body"] is not None and new_body is not None and existing["body"] != new_body:
                conn.execute(
                    """INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
                       VALUES(?,?,?,?,?,?,?,?)""",
                    (
                        sid,
                        pid,
                        existing["title"] or "未命名章节",
                        existing["body"],
                        "restore_backup",
                        int(existing["revision"] or 1),
                        len(existing["body"]),
                        now,
                    ),
                )

            deleted_flag = int(bool(ch.get("deleted", 0)))
            deleted_at = (ch.get("deleted_at") or ch.get("deletedAt") or now) if deleted_flag else None
            explicit_parent = int(bool(ch.get("explicit_parent", ch.get("explicitParent", 0))))
            conn.execute(
                """INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,deleted_at,revision,sort_order,explicit_parent)
                   VALUES(?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(source_id,id) DO UPDATE SET
                     title=excluded.title,parent_id=excluded.parent_id,body=excluded.body,
                     deleted=excluded.deleted,deleted_at=excluded.deleted_at,
                     revision=MAX(chapter_edits.revision,excluded.revision),
                     sort_order=COALESCE(excluded.sort_order,chapter_edits.sort_order),
                     explicit_parent=MAX(chapter_edits.explicit_parent,excluded.explicit_parent)""",
                (
                    sid,
                    pid,
                    ch.get("title") or "未命名章节",
                    ch.get("parent_id"),
                    new_body,
                    deleted_flag,
                    deleted_at,
                    int(ch.get("revision") or 1),
                    ch.get("sort_order"),
                    explicit_parent,
                ),
            )
            counts["chapters"] += 1

        for h in data.get("chapterEditHistory") or []:
            if not isinstance(h, dict) or not h.get("source_id") or not h.get("page_id"):
                continue
            sid = str(h["source_id"])
            pid = str(h["page_id"])
            h_body = h.get("body") if isinstance(h.get("body"), str) else ""
            h_title = str(h.get("title") or "未命名章节")
            h_origin = str(h.get("origin") or "manual")
            h_rev = int(h.get("revision") or 0)
            h_created = str(h.get("created_at") or h.get("createdAt") or now)
            dup = conn.execute(
                """SELECT 1 FROM chapter_edit_history
                   WHERE source_id=? AND page_id=? AND created_at=? AND origin=? AND revision=?""",
                (sid, pid, h_created, h_origin, h_rev),
            ).fetchone()
            if dup:
                continue
            conn.execute(
                """INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
                   VALUES(?,?,?,?,?,?,?,?)""",
                (sid, pid, h_title, h_body, h_origin, h_rev, len(h_body), h_created),
            )
            counts["history"] += 1

        for pref in data.get("chapterOrders") or []:
            if isinstance(pref, dict) and pref.get("source_id") and pref.get("descending") in (0, 1):
                conn.execute("INSERT OR REPLACE INTO chapter_orders VALUES (?,?)",
                             (pref["source_id"], pref["descending"]))

        for st in data.get("readingStates") or []:
            if not isinstance(st, dict) or not st.get("source_id") or not st.get("page_id"):
                continue
            bookmarked = int(bool(st.get("bookmarked", 0)))
            review_flag = int(bool(st.get("review_flag", 0)))
            raw_plan = st.get("plan_json") if "plan_json" in st else st.get("plan")
            try:
                plan_json = json.dumps(normalize_plan_items(raw_plan), ensure_ascii=False)
            except ValueError:
                plan_json = "[]"
            conn.execute(
                """INSERT INTO reading_states(source_id,page_id,note,progress,bookmarked,review_flag,plan_json)
                   VALUES(?,?,?,?,?,?,?)
                   ON CONFLICT(source_id,page_id) DO UPDATE SET
                     note=excluded.note,progress=excluded.progress,
                     bookmarked=excluded.bookmarked,review_flag=excluded.review_flag,
                     plan_json=excluded.plan_json""",
                (
                    st["source_id"],
                    st["page_id"],
                    st.get("note") or "",
                    int(st.get("progress") or 0),
                    bookmarked,
                    review_flag,
                    plan_json,
                ),
            )
            counts["states"] += 1

        for note in data.get("notes") or []:
            if not isinstance(note, dict) or not note.get("id") or not note.get("source_id") or not note.get("page_id"):
                continue
            anchor = note.get("anchor") if "anchor" in note else note.get("anchor_json")
            if isinstance(anchor, dict):
                try:
                    anchor = store._encode_anchor(anchor)
                except ValueError:
                    anchor = json.dumps(anchor, ensure_ascii=False)
            try:
                color = normalize_note_color(note.get("color"))
            except ValueError:
                color = "amber"
            try:
                style = normalize_note_style(note.get("style"))
            except ValueError:
                style = "highlight"
            raw_tags = note.get("tags") if "tags" in note else note.get("tags_json")
            if isinstance(raw_tags, str):
                try:
                    raw_tags = json.loads(raw_tags)
                except ValueError:
                    raw_tags = []
            try:
                tags_json = json.dumps(normalize_note_tags(raw_tags), ensure_ascii=False)
            except ValueError:
                tags_json = "[]"
            cloze = int(bool(note.get("cloze", 0)))
            conn.execute(
                """INSERT OR REPLACE INTO notes(id,source_id,page_id,page_title,quote,content,anchor,color,style,tags,cloze,created_at,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    note["id"],
                    note["source_id"],
                    note["page_id"],
                    note.get("page_title") or "",
                    note.get("quote") or "",
                    note.get("content") or "",
                    anchor,
                    color,
                    style,
                    tags_json,
                    cloze,
                    note.get("created_at") or now,
                    note.get("updated_at") or now,
                ),
            )
            counts["notes"] += 1

        for pg in data.get("importedPages") or []:
            if not isinstance(pg, dict) or not pg.get("source_id") or not pg.get("id"):
                continue
            conn.execute(
                """INSERT INTO imported_pages(id,task_id,source_id,parent_id,title,slug,page_type,original_url,
                       local_path,checksum,status,error,version,snapshot_version,catalog_order,asset_refs,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(source_id,id) DO UPDATE SET
                     task_id=excluded.task_id,parent_id=excluded.parent_id,title=excluded.title,
                     slug=excluded.slug,page_type=excluded.page_type,original_url=excluded.original_url,
                     local_path=excluded.local_path,checksum=excluded.checksum,status=excluded.status,
                     error=excluded.error,version=excluded.version,snapshot_version=excluded.snapshot_version,
                     catalog_order=excluded.catalog_order,asset_refs=excluded.asset_refs,updated_at=excluded.updated_at""",
                (
                    str(pg["id"]),
                    str(pg.get("task_id") or "restored"),
                    str(pg["source_id"]),
                    pg.get("parent_id"),
                    str(pg.get("title") or ""),
                    str(pg.get("slug") or ""),
                    str(pg.get("page_type") or "article"),
                    str(pg.get("original_url") or ""),
                    str(pg.get("local_path") or ""),
                    pg.get("checksum"),
                    str(pg.get("status") or "succeeded"),
                    pg.get("error"),
                    int(pg.get("version") or 1),
                    int(pg.get("snapshot_version") or 0),
                    pg.get("catalog_order"),
                    pg.get("asset_refs"),
                    str(pg.get("updated_at") or now),
                ),
            )
            counts["importedPages"] += 1

        for asset in data.get("importedAssets") or []:
            if not isinstance(asset, dict) or not asset.get("source_id") or not asset.get("id"):
                continue
            conn.execute(
                """INSERT INTO imported_assets(id,task_id,source_id,original_url,local_path,content_type,size,checksum,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(source_id,id) DO UPDATE SET
                     task_id=excluded.task_id,original_url=excluded.original_url,local_path=excluded.local_path,
                     content_type=excluded.content_type,size=excluded.size,checksum=excluded.checksum,updated_at=excluded.updated_at""",
                (
                    str(asset["id"]),
                    str(asset.get("task_id") or "restored"),
                    str(asset["source_id"]),
                    str(asset.get("original_url") or ""),
                    str(asset.get("local_path") or ""),
                    asset.get("content_type"),
                    int(asset.get("size") or 0),
                    asset.get("checksum"),
                    str(asset.get("updated_at") or now),
                ),
            )
            counts["importedAssets"] += 1

        for item in data.get("media") or []:
            if not isinstance(item, dict) or not item.get("id") or not item.get("local_path"):
                continue
            conn.execute(
                """INSERT OR REPLACE INTO media(id,filename,content_type,local_path,size,checksum,created_at)
                   VALUES(?,?,?,?,?,?,?)""",
                (
                    str(item["id"]),
                    str(item.get("filename") or item["id"]),
                    str(item.get("content_type") or "application/octet-stream"),
                    str(item["local_path"]),
                    int(item.get("size") or 0),
                    str(item.get("checksum") or ""),
                    str(item.get("created_at") or now),
                ),
            )
            counts["media"] += 1

        vocab_id_remap: dict[str, str] = {}
        for v in data.get("vocabulary") or []:
            if not isinstance(v, dict):
                continue
            word = str(v.get("word") or "").strip()
            word_lower = str(v.get("word_lower") or v.get("wordLower") or word).strip().lower()
            if not word_lower:
                continue
            if not word:
                word = word_lower
            raw_id = str(v.get("id") or f"vocab-{uuid.uuid4().hex[:12]}")
            meanings_val = v.get("meanings_json") if "meanings_json" in v else v.get("meanings")
            if isinstance(meanings_val, (list, dict)):
                meanings_json = json.dumps(meanings_val, ensure_ascii=False)
            elif isinstance(meanings_val, str) and meanings_val.strip():
                meanings_json = meanings_val
            else:
                meanings_json = "[]"
            tags_val = v.get("tags_json") if "tags_json" in v else v.get("tags")
            if isinstance(tags_val, list):
                tags_json = json.dumps(tags_val, ensure_ascii=False)
            elif isinstance(tags_val, str) and tags_val.strip():
                tags_json = tags_val
            else:
                tags_json = "[]"
            phonetic = str(v.get("phonetic") or "")
            lemma = v.get("lemma")
            lemma_hint = v.get("lemma_hint") if "lemma_hint" in v else v.get("lemmaHint")
            src_id = v.get("source_id") if "source_id" in v else v.get("sourceId")
            pg_id = v.get("page_id") if "page_id" in v else v.get("pageId")
            pg_title = str(v.get("page_title") if "page_title" in v else (v.get("pageTitle") or ""))
            ctx_snip = str(v.get("context_snippet") if "context_snippet" in v else (v.get("contextSnippet") or ""))
            note_text = str(v.get("note") or "")
            lookup_cnt = max(1, int(v.get("lookup_count") if "lookup_count" in v else (v.get("lookupCount") or 1)))
            mastered_flag = int(bool(v.get("mastered", 0)))
            v_created = str(v.get("created_at") or v.get("createdAt") or now)
            v_updated = str(v.get("updated_at") or v.get("updatedAt") or now)

            existing_v = conn.execute(
                "SELECT id, lookup_count FROM vocabulary WHERE word_lower=?",
                (word_lower,),
            ).fetchone()
            if existing_v:
                target_id = str(existing_v["id"])
                if raw_id != target_id:
                    vocab_id_remap[raw_id] = target_id
                merged_lookups = max(int(existing_v["lookup_count"] or 1), lookup_cnt)
                conn.execute(
                    """UPDATE vocabulary
                       SET word=?, phonetic=?, meanings_json=?, tags_json=?, lemma=?, lemma_hint=?,
                           source_id=?, page_id=?, page_title=?, context_snippet=?, note=?,
                           lookup_count=?, mastered=?, updated_at=?
                       WHERE id=?""",
                    (
                        word, phonetic, meanings_json, tags_json, lemma, lemma_hint,
                        src_id, pg_id, pg_title, ctx_snip, note_text,
                        merged_lookups, mastered_flag, v_updated, target_id,
                    ),
                )
            else:
                target_id = raw_id
                if conn.execute("SELECT 1 FROM vocabulary WHERE id=?", (target_id,)).fetchone():
                    target_id = f"vocab-{uuid.uuid4().hex[:12]}"
                    vocab_id_remap[raw_id] = target_id
                conn.execute(
                    """INSERT INTO vocabulary(
                           id, word_lower, word, phonetic, meanings_json, tags_json,
                           lemma, lemma_hint, source_id, page_id, page_title,
                           context_snippet, note, lookup_count, mastered, created_at, updated_at
                       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        target_id, word_lower, word, phonetic, meanings_json, tags_json,
                        lemma, lemma_hint, src_id, pg_id, pg_title,
                        ctx_snip, note_text, lookup_cnt, mastered_flag, v_created, v_updated,
                    ),
                )
            counts["vocabulary"] += 1

        for rs in data.get("reviewSchedules") or []:
            if not isinstance(rs, dict):
                continue
            item_type = str(rs.get("item_type") or rs.get("itemType") or "").strip()
            item_id = str(rs.get("item_id") or rs.get("itemId") or "").strip()
            if item_type not in ("cloze", "chapter", "vocab") or not item_id:
                continue
            if item_type == "vocab" and item_id in vocab_id_remap:
                item_id = vocab_id_remap[item_id]
            rs_source_id = str(rs.get("source_id") if "source_id" in rs else (rs.get("sourceId") or ""))
            interval_days = float(rs.get("interval_days") if "interval_days" in rs else (rs.get("intervalDays") or 0.0))
            ease_factor = float(rs.get("ease_factor") if "ease_factor" in rs else (rs.get("easeFactor") or 2.5))
            reps = int(rs.get("reps") or 0)
            lapses = int(rs.get("lapses") or 0)
            due_at = str(rs.get("due_at") or rs.get("dueAt") or now)
            last_reviewed = rs.get("last_reviewed_at") if "last_reviewed_at" in rs else rs.get("lastReviewedAt")
            last_rating = rs.get("last_rating") if "last_rating" in rs else rs.get("lastRating")
            rs_updated = str(rs.get("updated_at") or rs.get("updatedAt") or now)
            conn.execute(
                """INSERT INTO review_schedules(
                       item_type, item_id, source_id, interval_days, ease_factor,
                       reps, lapses, due_at, last_reviewed_at, last_rating, updated_at
                   ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(item_type, item_id) DO UPDATE SET
                       source_id=excluded.source_id,
                       interval_days=excluded.interval_days,
                       ease_factor=excluded.ease_factor,
                       reps=excluded.reps,
                       lapses=excluded.lapses,
                       due_at=excluded.due_at,
                       last_reviewed_at=excluded.last_reviewed_at,
                       last_rating=excluded.last_rating,
                       updated_at=excluded.updated_at""",
                (
                    item_type, item_id, rs_source_id, interval_days, ease_factor,
                    reps, lapses, due_at, last_reviewed, last_rating, rs_updated,
                ),
            )
            counts["reviewSchedules"] += 1

        if has_subtitles_table:
            for sub in data.get("chapterSubtitles") or []:
                if not isinstance(sub, dict):
                    continue
                sub_source = str(sub.get("source_id") or sub.get("sourceId") or "").strip()
                sub_page = str(sub.get("page_id") or sub.get("pageId") or "").strip()
                sub_rel = str(sub.get("rel_path") or sub.get("relPath") or "").strip()
                if not sub_source or not sub_page or not sub_rel:
                    continue
                cues_val = sub.get("cues_json") if "cues_json" in sub else sub.get("cues")
                if isinstance(cues_val, str):
                    cues_json = cues_val
                else:
                    cues_json = json.dumps(cues_val if isinstance(cues_val, list) else [], ensure_ascii=False)
                conn.execute(
                    """INSERT OR REPLACE INTO chapter_subtitles(
                           source_id, page_id, rel_path, label, srclang, cues_json, updated_at
                       ) VALUES(?,?,?,?,?,?,?)""",
                    (
                        sub_source,
                        sub_page,
                        sub_rel,
                        str(sub.get("label") or "字幕"),
                        str(sub.get("srclang") or "zh"),
                        cues_json,
                        str(sub.get("updated_at") or sub.get("updatedAt") or now),
                    ),
                )
                counts["chapterSubtitles"] += 1

    return counts


def _validate_zip_member(info: zipfile.ZipInfo) -> str | None:
    """Validate a ZipInfo entry and return normalized relative path under content_root (or None for metadata)."""
    # Reject symlinks (POSIX mode in upper 16 bits of external_attr)
    mode = info.external_attr >> 16
    if stat.S_ISLNK(mode):
        raise ValueError(f"备份包包含不允许的符号链接：{info.filename}")

    name = info.filename
    if not name or "\x00" in name or "\\" in name or name.startswith("/"):
        raise ValueError(f"备份包包含非法路径：{name}")
    parts = PurePosixPath(name).parts
    if not parts or any(p in ("..", ".") or ":" in p for p in parts):
        raise ValueError(f"备份包包含危险路径穿越：{name}")

    if info.is_dir():
        return None
    if name in ("backup.json", "backup_meta.json"):
        return None
    if parts[0] != "content" or len(parts) < 3:
        raise ValueError(f"备份包包含未授权路径：{name}")

    top_folder = parts[1]
    _safe_folder_name(top_folder)
    return "/".join(parts[1:])


def restore_backup_zip(
    store: TaskStore,
    content_root: Path,
    zip_path: Path,
    *,
    max_files: int = MAX_ZIP_FILES,
    max_uncompressed_bytes: int = MAX_ZIP_UNCOMPRESSED_BYTES,
) -> dict[str, Any]:
    """Validate, stage, and safely restore a full ZIP backup without corrupting live data on failure."""
    try:
        zf_ctx = zipfile.ZipFile(zip_path, mode="r")
    except zipfile.BadZipFile as exc:
        raise ValueError("备份 ZIP 文件已损坏或格式无效") from exc

    root_resolved = content_root.resolve()
    root_resolved.mkdir(parents=True, exist_ok=True)

    with zf_ctx as zf:
        infos = zf.infolist()
        seen_folded: set[str] = set()
        for info in infos:
            folded = unicodedata.normalize("NFC", info.filename).casefold()
            if folded in seen_folded:
                raise ValueError("备份包含重复路径")
            seen_folded.add(folded)
        if len(infos) > max_files:
            raise ValueError(f"备份包文件数超过 {max_files} 上限")

        has_backup_json = any(not i.is_dir() and i.filename.lower() == "backup.json" for i in infos)
        if not has_backup_json and _infos_look_like_single_source_zip(infos):
            return import_single_source_zip(
                store,
                content_root,
                zip_path,
                filename=zip_path.name,
                preserve_source_id=False,
                max_files=min(max_files, MAX_SINGLE_SOURCE_ZIP_FILES),
                max_uncompressed_bytes=min(max_uncompressed_bytes, MAX_SINGLE_SOURCE_ZIP_BYTES),
            )

        content_entries: list[tuple[zipfile.ZipInfo, str]] = []
        backup_json_info: zipfile.ZipInfo | None = None

        for info in infos:
            rel_content = _validate_zip_member(info)
            if not info.is_dir() and info.filename == "backup.json":
                backup_json_info = info
            elif rel_content is not None:
                content_entries.append((info, rel_content))

        if backup_json_info is None:
            raise ValueError("备份 ZIP 缺少核心数据文件 backup.json")

        # Stream-read backup.json with an explicit real-byte cap
        json_chunks: list[bytes] = []
        json_size = 0
        with zf.open(backup_json_info, "r") as handle:
            while True:
                chunk = handle.read(CHUNK_SIZE)
                if not chunk:
                    break
                json_size += len(chunk)
                if json_size > MAX_BACKUP_JSON_BYTES:
                    raise ValueError("备份元数据 backup.json 超过大小上限")
                json_chunks.append(chunk)
        try:
            payload = json.loads(b"".join(json_chunks).decode("utf-8"))
        except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
            raise ValueError("备份包中的 backup.json 格式无效") from exc

        if not isinstance(payload, dict) or not any(k in payload for k in RECOGNIZED_BACKUP_KEYS):
            raise ValueError("备份文件格式无效")

        # Stage all content files into an isolated temporary directory first,
        # enforcing real decompressed byte limits (ZIP bomb protection).
        total_written = 0
        staged_files: list[tuple[Path, str]] = []
        with tempfile.TemporaryDirectory(prefix="ll-restore-stage-") as stage_dir_str:
            stage_root = Path(stage_dir_str).resolve()
            for info, rel_content in content_entries:
                staged_target = (stage_root / rel_content).resolve()
                if not staged_target.is_relative_to(stage_root):
                    raise ValueError(f"备份包包含非法目标路径：{info.filename}")
                staged_target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src_h, staged_target.open("wb") as dst_h:
                    while True:
                        chunk = src_h.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        total_written += len(chunk)
                        if total_written > max_uncompressed_bytes:
                            raise ValueError("备份包解压总大小超过安全上限")
                        if dst_h.write(chunk) != len(chunk):
                            raise IOError("解压文件写入不完整")
                staged_files.append((staged_target, rel_content))

            if "backup_meta.json" in zf.namelist():
                meta_bytes = _read_zip_entry_capped(
                    zf,
                    zf.getinfo("backup_meta.json"),
                    MAX_BACKUP_JSON_BYTES,
                    "backup_meta.json",
                )
                try:
                    meta = json.loads(meta_bytes.decode("utf-8"))
                except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
                    raise ValueError("备份元数据 backup_meta.json 格式无效") from exc
                if meta.get("contentFiles", len(staged_files)) != len(staged_files) or meta.get("contentBytes", total_written) != total_written:
                    raise ValueError("备份文件数量或大小不符")
            from .file_commit import file_commit
            with file_commit(store, root_resolved, staged_files):
                counts = restore_backup_json(store, payload)
            restored_files = len(staged_files)

    return {
        "restored": counts,
        "restoredFiles": restored_files,
        "restoredBytes": total_written,
    }


def _validate_single_source_zip_member(info: zipfile.ZipInfo) -> str | None:
    """Strictly validate one member of a single-source offline ZIP (Zip Slip + symlink guard)."""
    mode = info.external_attr >> 16
    if stat.S_ISLNK(mode):
        raise ValueError(f"离线资料包包含不允许的符号链接：{info.filename}")

    name = info.filename
    if not name or "\x00" in name or "\\" in name or name.startswith("/"):
        raise ValueError(f"离线资料包包含非法路径：{name}")
    parts = PurePosixPath(name).parts
    if not parts or any(p in ("..", ".") or ":" in p for p in parts):
        raise ValueError(f"离线资料包包含危险路径穿越：{name}")
    if info.is_dir():
        return None
    if parts[0] == "__MACOSX" or parts[-1] == ".DS_Store":
        return None
    return "/".join(parts)


def _strip_single_root_prefix(rel_paths: dict[str, zipfile.ZipInfo]) -> tuple[str, dict[str, zipfile.ZipInfo]]:
    """Strip an optional single wrapper directory if manifest.json or README.md sits inside it."""
    if "manifest.json" in rel_paths or "README.md" in rel_paths:
        return "", rel_paths
    top_dirs = {p.split("/", 1)[0] for p in rel_paths if "/" in p}
    if len(top_dirs) == 1 and all("/" in p for p in rel_paths):
        prefix = next(iter(top_dirs)) + "/"
        stripped = {p[len(prefix):]: info for p, info in rel_paths.items()}
        if "manifest.json" in stripped or "README.md" in stripped or any(
            k.lower().endswith(".md") for k in stripped
        ):
            return prefix[:-1], stripped
    return "", rel_paths


def _infos_look_like_single_source_zip(infos: list[zipfile.ZipInfo]) -> bool:
    """Quick structural check (without skipping security validation later)."""
    file_names: list[str] = []
    for info in infos:
        if info.is_dir():
            continue
        name = (info.filename or "").replace("\\", "/").strip("/")
        if not name or name.startswith("__MACOSX/") or name.endswith("/.DS_Store") or name == ".DS_Store":
            continue
        file_names.append(name)
    if not file_names or any(n.lower() == "backup.json" for n in file_names):
        return False
    if "manifest.json" in file_names:
        return True
    # Single top-level wrapper folder containing manifest.json (never backup.json)
    top_dirs = {n.split("/", 1)[0] for n in file_names if "/" in n}
    if len(top_dirs) == 1 and all("/" in n for n in file_names):
        prefix = next(iter(top_dirs)) + "/"
        inner = {n[len(prefix):] for n in file_names}
        if any(x.lower() == "backup.json" for x in inner):
            return False
        if "manifest.json" in inner:
            return True
        if "README.md" in inner and any(x.lower().endswith(".md") and x not in ("README.md", "NOTES.md") for x in inner):
            return True
    if "README.md" in file_names and any(
        x.lower().endswith(".md") and x not in ("README.md", "NOTES.md") for x in file_names
    ):
        return True
    return False


def is_single_source_offline_zip(zip_path: Path) -> bool:
    """Return True if ``zip_path`` is a single-source offline package (not a full backup.json ZIP)."""
    try:
        with zipfile.ZipFile(zip_path, mode="r") as zf:
            return _infos_look_like_single_source_zip(zf.infolist())
    except (OSError, zipfile.BadZipFile):
        return False


def _read_zip_entry_capped(zf: zipfile.ZipFile, info: zipfile.ZipInfo, max_bytes: int, label: str) -> bytes:
    chunks: list[bytes] = []
    total = 0
    with zf.open(info, "r") as handle:
        while True:
            chunk = handle.read(CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"{label}超过安全大小上限")
            chunks.append(chunk)
    return b"".join(chunks)


def _safe_page_local_path(raw: Any, fallback_id: str) -> str:
    """Validate that a manifest page local_path stays strictly inside ``pages/``."""
    val = str(raw or "").strip().replace("\\", "/").lstrip("/")
    if not val:
        return f"pages/{fallback_id}.html"
    parts = PurePosixPath(val).parts
    if (
        "\x00" in val
        or not parts
        or any(p in ("..", ".") or ":" in p for p in parts)
        or parts[0] != "pages"
        or len(parts) < 2
    ):
        raise ValueError(f"离线资料包章节路径非法：{raw}")
    return "/".join(parts)


def _rewrite_source_id_urls(html_bytes: bytes, old_source_id: str, new_source_id: str) -> bytes:
    if not old_source_id or old_source_id == new_source_id:
        return html_bytes
    text = html_bytes.decode("utf-8", errors="replace")
    new_prefix = f"/content/{quote(new_source_id, safe='')}/"
    for old_seg in {old_source_id, quote(old_source_id, safe="")}:
        old_prefix = f"/content/{old_seg}/"
        if old_prefix in text:
            text = text.replace(old_prefix, new_prefix)
    return text.encode("utf-8")


def _allocate_single_source_id(
    store: TaskStore,
    content_root: Path,
    candidate: str | None,
    fallback_stem: str,
    *,
    preserve_source_id: bool,
    replace_source_id: str | None = None,
) -> str:
    if replace_source_id:
        return validate_safe_id(replace_source_id, "资料源 ID")
    valid_cand: str | None = None
    if candidate:
        try:
            valid_cand = validate_safe_id(candidate.strip(), "资料源 ID")
        except ValueError:
            valid_cand = None
    if valid_cand:
        if preserve_source_id:
            return valid_cand
        if store.get_source(valid_cand) is None and not (content_root / valid_cand).exists():
            return valid_cand
        return f"{valid_cand[:48]}-{uuid.uuid4().hex[:6]}"
    slug = re.sub(r"[^a-z0-9]+", "-", (fallback_stem or "").lower()).strip("-")[:32] or "source"
    sid = f"{slug}-{uuid.uuid4().hex[:8]}"
    while store.get_source(sid) is not None or (content_root / sid).exists():
        sid = f"{slug}-{uuid.uuid4().hex[:8]}"
    return sid


_SAFE_SINGLE_ZIP_ASSET_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".tif", ".tiff", ".svg",
    ".emf", ".wmf",
    ".mp4", ".m4v", ".webm", ".mov", ".ogv", ".mkv",
    ".mp3", ".m4a", ".wav", ".ogg", ".aac", ".flac", ".opus",
    ".vtt", ".srt", ".ass",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".drawio", ".pdf",
})
_MANIFEST_PAGE_REMOVED_TAGS = "script, style, link, meta, base, title, iframe, object, embed, foreignobject"
_DANGEROUS_URI_RE = re.compile(r"^(?:javascript|vbscript|data\s*:\s*text/html|data\s*:\s*application/xhtml\+xml)", re.IGNORECASE)
_URL_ATTRS = frozenset({"href", "src", "xlink:href", "poster", "action", "formaction", "data"})


def _is_dangerous_uri_value(raw: Any) -> bool:
    if not isinstance(raw, str):
        return False
    decoded = html_lib.unescape(raw)
    cleaned = re.sub(r"[\x00-\x20\x7f]+", "", decoded)
    return bool(_DANGEROUS_URI_RE.match(cleaned))


def _sanitize_manifest_page_html(raw_bytes: bytes) -> bytes:
    """Strip executable/active elements and dangerous attributes from imported manifest page HTML."""
    text = raw_bytes.decode("utf-8", errors="replace")
    soup = BeautifulSoup(text, "html.parser")
    for tag in soup.select(_MANIFEST_PAGE_REMOVED_TAGS):
        tag.decompose()
    for node in list(soup.find_all(True)):
        if not isinstance(node, Tag) or node.attrs is None:
            continue
        tname = (node.name or "").lower()
        if tname in ("animate", "animatetransform", "animatemotion", "set"):
            attr_target = html_lib.unescape(str(node.get("attributename") or node.get("attributeName") or "")).strip().lower()
            if attr_target in ("href", "xlink:href", "src", "action", "formaction") or attr_target.startswith("on"):
                node.decompose()
                continue
            bad_anim = False
            for k in ("values", "to", "from", "by", "href", "xlink:href"):
                val = node.get(k)
                if isinstance(val, str) and any(_is_dangerous_uri_value(part) for part in val.split(";")):
                    bad_anim = True
                    break
            if bad_anim:
                node.decompose()
                continue
        for attr_name in list(node.attrs.keys()):
            low = str(attr_name).strip().lower()
            if low.startswith("on"):
                node.attrs.pop(attr_name, None)
                continue
            if low in _URL_ATTRS:
                val = node.attrs.get(attr_name)
                if isinstance(val, list):
                    val_str = " ".join(str(x) for x in val)
                else:
                    val_str = str(val or "")
                if _is_dangerous_uri_value(val_str):
                    node.attrs.pop(attr_name, None)
    body = soup.body if soup.body is not None else soup
    return body.decode_contents().encode("utf-8")


def _validate_original_html_rel(raw_rel: Any, label: str = "original_html") -> str:
    """Ensure ``original_html`` / ``layout_preservation.source`` points to a single-level ``source/*.html(.htm)``."""
    if not isinstance(raw_rel, str) or not raw_rel.strip():
        raise ValueError(f"离线资料包 {label} 路径无效")
    val = raw_rel.strip().replace("\\", "/")
    if "\x00" in val or val.startswith("/") or ":" in val:
        raise ValueError(f"离线资料包 {label} 路径越界：{raw_rel}")
    parts = PurePosixPath(val).parts
    if (
        len(parts) != 2
        or parts[0] != "source"
        or parts[1] in (".", "..")
        or Path(parts[1]).suffix.lower() not in (".html", ".htm")
    ):
        raise ValueError(f"离线资料包 {label} 路径必须位于单层 source/*.html 内：{raw_rel}")
    return "/".join(parts)


def _collect_existing_source_disk_rels(source_dir: Path) -> set[str]:
    rels: set[str] = set()
    if not source_dir.is_dir():
        return rels
    for sub in ("pages", "source"):
        sub_dir = source_dir / sub
        if not sub_dir.is_dir():
            continue
        for fp in sub_dir.rglob("*"):
            if fp.is_file() and not fp.is_symlink():
                try:
                    rels.add(fp.relative_to(source_dir).as_posix())
                except ValueError:
                    continue
    return rels


def _cleanup_stale_source_disk_rels(source_dir: Path, old_rels: set[str], keep_rels: set[str]) -> None:
    resolved_root = source_dir.resolve()
    for rel in old_rels - keep_rels:
        try:
            cand = (resolved_root / rel).resolve()
            if cand.is_relative_to(resolved_root) and cand.is_file():
                cand.unlink(missing_ok=True)
        except OSError:
            pass


def _is_allowed_manifest_zip_rel(rel: str) -> bool:
    """Strict allowlist for single-source offline ZIP files.

    - ``pages/``: only ``.html`` / ``.htm`` chapter snapshots;
    - ``assets/``: only explicit static asset extensions (images, audio/video, fonts, subtitles, ``.drawio``, ``.pdf``);
      never active documents or scripts (``.html``, ``.htm``, ``.xhtml``, ``.xht``, ``.xml``, ``.js``, ``.mjs``);
    - ``source/``: only single-level ``.html`` / ``.htm`` (blocked on ``/content/`` and served only via sandboxed API).
    """
    parts = PurePosixPath(rel).parts
    if not parts:
        return False
    top = parts[0]
    ext = Path(parts[-1]).suffix.lower()
    if top == "pages" and len(parts) >= 2:
        return ext in (".html", ".htm")
    if top == "assets" and len(parts) >= 2:
        return ext in _SAFE_SINGLE_ZIP_ASSET_EXTS
    if top == "source" and len(parts) == 2:
        return ext in (".html", ".htm")
    return False


def import_single_source_zip(
    store: TaskStore,
    content_root: Path,
    zip_path: Path,
    *,
    filename: str = "offline-source.zip",
    preserve_source_id: bool = True,
    replace_source_id: str | None = None,
    max_files: int = MAX_SINGLE_SOURCE_ZIP_FILES,
    max_uncompressed_bytes: int = MAX_SINGLE_SOURCE_ZIP_BYTES,
    on_mutation: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Safely import a single-source offline ZIP (manifest.json or exported Markdown ZIP).

    Protects against Zip Slip, symlinks, duplicate/case-colliding entries, Zip Bombs (real streamed
    decompressed byte cap + file count cap), active-content XSS in ``assets/`` or ``pages/``,
    and uncontrolled ``source/`` exposure.
    Writes ``manifest.json``, ``pages/``, ``assets/``, ``sources``, ``imported_pages``,
    rebuilds FTS5 search index, and marks autoBackup dirty via ``on_mutation``.
    """
    from .file_commit import file_commit
    from .models import FILE_SOURCE_KIND, SourceConfig
    from .snapshot_files import identifier

    try:
        zf_ctx = zipfile.ZipFile(zip_path, mode="r")
    except zipfile.BadZipFile as exc:
        raise ValueError("离线资料包 ZIP 已损坏或格式无效") from exc

    root_resolved = content_root.resolve()
    root_resolved.mkdir(parents=True, exist_ok=True)
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    with zf_ctx as zf:
        infos = zf.infolist()
        if len(infos) > max_files:
            raise ValueError(f"离线资料包文件数超过 {max_files} 上限")

        raw_entries: dict[str, zipfile.ZipInfo] = {}
        seen_folded: set[str] = set()
        for info in infos:
            rel = _validate_single_source_zip_member(info)
            if rel is None:
                continue
            folded = unicodedata.normalize("NFC", rel).casefold()
            if folded in seen_folded:
                raise ValueError(f"离线资料包包含重复或大小写冲突路径：{rel}")
            seen_folded.add(folded)
            raw_entries[rel] = info

        if any(k.lower() == "backup.json" for k in raw_entries):
            raise ValueError("该文件是整库备份包，请使用「数据备份 → 从备份恢复」导入")

        wrapper_dir, entries = _strip_single_root_prefix(raw_entries)
        if any(k.lower() == "backup.json" for k in entries):
            raise ValueError("该文件是整库备份包，请使用「数据备份 → 从备份恢复」导入")
        fallback_stem = Path(filename).stem or wrapper_dir or "离线资料源"

        if "manifest.json" in entries:
            return _import_manifest_source_zip(
                zf=zf,
                entries=entries,
                store=store,
                root_resolved=root_resolved,
                fallback_stem=fallback_stem,
                preserve_source_id=preserve_source_id,
                replace_source_id=replace_source_id,
                max_uncompressed_bytes=max_uncompressed_bytes,
                now_iso=now_iso,
                on_mutation=on_mutation,
                file_commit_fn=file_commit,
                source_config_cls=SourceConfig,
                file_source_kind=FILE_SOURCE_KIND,
                identifier_fn=identifier,
            )

        md_paths = sorted(
            rel for rel in entries
            if rel.lower().endswith(".md") and rel not in ("README.md", "NOTES.md")
        )
        if md_paths or "README.md" in entries:
            return _import_markdown_package_zip(
                zf=zf,
                entries=entries,
                md_paths=md_paths,
                store=store,
                root_resolved=root_resolved,
                fallback_stem=fallback_stem,
                preserve_source_id=preserve_source_id,
                replace_source_id=replace_source_id,
                max_uncompressed_bytes=max_uncompressed_bytes,
                now_iso=now_iso,
                on_mutation=on_mutation,
                file_commit_fn=file_commit,
                source_config_cls=SourceConfig,
                file_source_kind=FILE_SOURCE_KIND,
                identifier_fn=identifier,
            )

        raise ValueError("ZIP 中未找到 manifest.json 或可导入的离线章节内容")


def _import_manifest_source_zip(
    *,
    zf: zipfile.ZipFile,
    entries: dict[str, zipfile.ZipInfo],
    store: TaskStore,
    root_resolved: Path,
    fallback_stem: str,
    preserve_source_id: bool,
    replace_source_id: str | None,
    max_uncompressed_bytes: int,
    now_iso: str,
    on_mutation: Callable[[str], None] | None,
    file_commit_fn,
    source_config_cls,
    file_source_kind: str,
    identifier_fn,
) -> dict[str, Any]:
    manifest_bytes = _read_zip_entry_capped(
        zf,
        entries["manifest.json"],
        min(MAX_BACKUP_JSON_BYTES, max_uncompressed_bytes),
        "manifest.json",
    )
    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
        raise ValueError("离线资料包中的 manifest.json 格式无效") from exc

    if not isinstance(manifest, dict) or not isinstance(manifest.get("pages"), list) or not manifest["pages"]:
        raise ValueError("离线资料包 manifest.json 缺少有效的 pages 列表")

    raw_source_meta = manifest.get("source") if isinstance(manifest.get("source"), dict) else {}
    orig_source_id = str(manifest.get("sourceId") or raw_source_meta.get("id") or "").strip()
    source_id = _allocate_single_source_id(
        store,
        root_resolved,
        orig_source_id or None,
        fallback_stem,
        preserve_source_id=preserve_source_id,
        replace_source_id=replace_source_id,
    )
    existing_source = store.get_source(source_id)
    if replace_source_id and existing_source and str(existing_source.get("name") or "").strip():
        source_name = str(existing_source["name"]).strip()[:120]
    else:
        source_name = (
            str(raw_source_meta.get("name") or manifest.get("sourceName") or "").strip()
            or (str(existing_source.get("name") or "").strip() if existing_source else "")
            or fallback_stem
        )[:120]
    source_desc = (
        str(raw_source_meta.get("description") or "").strip()
        or f"从单源离线 ZIP 导入（{len(manifest['pages'])} 篇章节）"
    )
    source_url = str(manifest.get("sourceUrl") or raw_source_meta.get("homepage") or "").strip()
    task_id = f"zip-import-{uuid.uuid4().hex[:10]}"

    total_written = len(manifest_bytes)
    if total_written > max_uncompressed_bytes:
        raise ValueError("离线资料包解压总大小超过安全上限")

    old_disk_rels = _collect_existing_source_disk_rels(root_resolved / source_id) if replace_source_id else set()

    with tempfile.TemporaryDirectory(prefix="ll-single-zip-") as stage_dir_str:
        stage_root = Path(stage_dir_str).resolve()
        staged_map: dict[str, Path] = {}
        assets_imported = 0

        for rel, info in entries.items():
            if rel == "manifest.json":
                continue
            top_dir = PurePosixPath(rel).parts[0] if PurePosixPath(rel).parts else ""
            if not _is_allowed_manifest_zip_rel(rel):
                if top_dir in ("source", "assets", "pages"):
                    raise ValueError(f"离线资料包 {top_dir}/ 目录包含不受允许的文件类型：{rel}")
                continue
            staged_target = (stage_root / rel).resolve()
            if not staged_target.is_relative_to(stage_root):
                raise ValueError(f"离线资料包包含非法目标路径：{rel}")
            staged_target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src_h, staged_target.open("wb") as dst_h:
                while True:
                    chunk = src_h.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > max_uncompressed_bytes:
                        raise ValueError("离线资料包解压总大小超过安全上限")
                    if dst_h.write(chunk) != len(chunk):
                        raise IOError("解压文件写入不完整")
            staged_map[rel] = staged_target
            if rel.startswith("assets/"):
                assets_imported += 1

        # Validate top-level layout_preservation.source if declared
        raw_lp = manifest.get("layout_preservation")
        validated_lp_source: str | None = None
        if isinstance(raw_lp, dict) and raw_lp.get("source") is not None and str(raw_lp.get("source")).strip():
            lp_cand = _validate_original_html_rel(raw_lp.get("source"), "layout_preservation.source")
            if lp_cand in staged_map:
                validated_lp_source = lp_cand

        normalized_pages: list[dict[str, Any]] = []
        seen_page_ids: set[str] = set()
        for idx, raw_page in enumerate(manifest["pages"]):
            if not isinstance(raw_page, dict):
                continue
            raw_pid = str(raw_page.get("id") or "").strip()
            pid: str | None = None
            if raw_pid:
                try:
                    pid = validate_safe_id(raw_pid, "章节 ID")
                except ValueError:
                    pid = None
            if not pid:
                pid = identifier_fn(f"zip:{source_id}:{idx}:{raw_page.get('title') or idx}")
            if pid in seen_page_ids:
                pid = f"{pid}-{idx}"
            seen_page_ids.add(pid)

            local_path = _safe_page_local_path(raw_page.get("local_path") or raw_page.get("localPath"), pid)
            if Path(local_path).suffix.lower() not in (".html", ".htm"):
                raise ValueError(f"离线资料包章节文件扩展名不受允许：{local_path}")
            if local_path not in staged_map:
                raise ValueError(f"离线资料包缺少章节快照文件：{local_path}")

            page_path = staged_map[local_path]
            page_bytes = page_path.read_bytes()
            if orig_source_id and orig_source_id != source_id:
                page_bytes = _rewrite_source_id_urls(page_bytes, orig_source_id, source_id)
            sanitized_bytes = _sanitize_manifest_page_html(page_bytes)
            if sanitized_bytes != page_path.read_bytes():
                page_path.write_bytes(sanitized_bytes)
            page_bytes = sanitized_bytes

            checksum = hashlib.sha256(page_bytes).hexdigest()
            parent_id = raw_page.get("parent_id") if "parent_id" in raw_page else raw_page.get("parentId")
            record: dict[str, Any] = {
                "id": pid,
                "source_id": source_id,
                "parent_id": str(parent_id) if isinstance(parent_id, str) and parent_id.strip() else None,
                "title": str(raw_page.get("title") or f"章节 {idx + 1}").strip()[:200],
                "slug": str(raw_page.get("slug") or pid),
                "order": raw_page.get("order", idx),
                "page_type": str(raw_page.get("page_type") or raw_page.get("pageType") or "article"),
                "original_url": str(raw_page.get("original_url") or raw_page.get("originalUrl") or ""),
                "local_path": local_path,
                "checksum": checksum,
            }
            raw_orig_html = raw_page.get("original_html") if "original_html" in raw_page else raw_page.get("originalHtml")
            if raw_orig_html is not None and str(raw_orig_html).strip():
                validated_orig = _validate_original_html_rel(raw_orig_html, "original_html")
                if validated_orig in staged_map:
                    record["original_html"] = validated_orig
                    record["has_original_html"] = True
                    if isinstance(raw_page.get("prefer_original_html"), bool):
                        record["prefer_original_html"] = raw_page["prefer_original_html"]
            raw_page_lp = raw_page.get("layout_source")
            if raw_page_lp is not None and str(raw_page_lp).strip():
                validated_page_lp = _validate_original_html_rel(raw_page_lp, "layout_source")
                if validated_page_lp in staged_map:
                    record["layout_source"] = validated_page_lp
            normalized_pages.append(record)

        if not normalized_pages:
            raise ValueError("离线资料包不包含有效章节")

        out_manifest: dict[str, Any] = {
            "sourceId": source_id,
            "sourceUrl": source_url,
            "importTaskId": task_id,
            "importAttempt": 1,
            "importedAt": now_iso,
            "pages": normalized_pages,
        }
        if validated_lp_source is not None:
            out_manifest["layout_preservation"] = {
                "track": "preserved_source",
                "source": validated_lp_source,
            }
        manifest_stage = stage_root / "manifest.json"
        manifest_stage.write_bytes(json.dumps(out_manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        staged_map["manifest.json"] = manifest_stage

        staged_files = [(path, f"{source_id}/{rel}") for rel, path in staged_map.items()]
        from .models import FILE_SOURCE_KIND, UPLOAD_SOURCE_ORIGIN, normalize_imported_kind
        existing_kind = str((existing_source or {}).get("kind") or "").strip() if replace_source_id else ""
        if existing_kind and existing_kind.lower() != FILE_SOURCE_KIND:
            resolved_kind = existing_kind
        else:
            resolved_kind = normalize_imported_kind(raw_source_meta.get("kind"), default="docs")
        source_cfg = source_config_cls(
            id=source_id,
            name=source_name,
            homepage="",
            description=source_desc,
            kind=resolved_kind,
            sourceOrigin=UPLOAD_SOURCE_ORIGIN,
        )

        with file_commit_fn(store, root_resolved, staged_files):
            with store.lock, store.db() as conn:
                now = utc_now()
                if existing_source:
                    conn.execute(
                        "UPDATE sources SET payload=?, archived=0, archived_at=NULL, updated_at=? WHERE id=?",
                        (json.dumps(source_cfg.as_dict(), ensure_ascii=False), now, source_id),
                    )
                else:
                    store.save_source(source_cfg)
                if replace_source_id:
                    old_edits = conn.execute(
                        "SELECT id, title, body, revision FROM chapter_edits WHERE source_id=?",
                        (source_id,),
                    ).fetchall()
                    for row in old_edits:
                        body = row["body"]
                        if isinstance(body, str) and body.strip():
                            conn.execute(
                                """INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
                                   VALUES(?,?,?,?,?,?,?,?)""",
                                (
                                    source_id,
                                    row["id"],
                                    row["title"] or "未命名章节",
                                    body,
                                    "replace_file",
                                    int(row["revision"] or 1),
                                    len(body),
                                    now,
                                ),
                            )
                    conn.execute("DELETE FROM chapter_edits WHERE source_id=?", (source_id,))
                conn.execute("DELETE FROM imported_pages WHERE source_id=?", (source_id,))
                for record in normalized_pages:
                    store.save_page(task_id, source_id, record)

    if replace_source_id and old_disk_rels:
        _cleanup_stale_source_disk_rels(root_resolved / source_id, old_disk_rels, set(staged_map.keys()))

    store._notify_search("rebuild_source", source_id)
    if on_mutation is not None:
        try:
            on_mutation("single_source_zip_import")
        except Exception:
            pass

    return {
        "format": "single-source-zip",
        "sourceId": source_id,
        "sourceName": source_name,
        "pagesImported": len(normalized_pages),
        "assetsImported": assets_imported,
        "restored": {
            "sources": 1,
            "chapters": len(normalized_pages),
            "notes": 0,
            "states": 0,
        },
        "restoredFiles": len(staged_files),
        "restoredBytes": total_written,
    }


def _import_markdown_package_zip(
    *,
    zf: zipfile.ZipFile,
    entries: dict[str, zipfile.ZipInfo],
    md_paths: list[str],
    store: TaskStore,
    root_resolved: Path,
    fallback_stem: str,
    preserve_source_id: bool,
    replace_source_id: str | None,
    max_uncompressed_bytes: int,
    now_iso: str,
    on_mutation: Callable[[str], None] | None,
    file_commit_fn,
    source_config_cls,
    file_source_kind: str,
    identifier_fn,
) -> dict[str, Any]:
    from .doc_converter import markdown_to_html
    from .file_import import markdown_wrapper
    from .lan_transfer import _parse_frontmatter, _parse_readme_toc, _rewrite_markdown_assets, _slugify

    total_written = 0
    readme_title = ""
    readme_desc = ""
    toc: list[tuple[str, str, int]] = []
    if "README.md" in entries:
        readme_bytes = _read_zip_entry_capped(zf, entries["README.md"], max_uncompressed_bytes, "README.md")
        total_written += len(readme_bytes)
        readme_title, readme_desc, toc = _parse_readme_toc(readme_bytes.decode("utf-8", errors="replace"))

    ordered: list[tuple[str, str, int]] = []
    seen_rel: set[str] = set()
    for item_title, rel, depth in toc:
        if rel in entries and rel not in seen_rel:
            ordered.append((item_title, rel, depth))
            seen_rel.add(rel)
    for rel in md_paths:
        if rel not in seen_rel:
            ordered.append((Path(rel).stem, rel, 0))
            seen_rel.add(rel)
    if not ordered and "README.md" in entries:
        ordered.append((readme_title or fallback_stem, "README.md", 0))

    parsed_chapters: list[tuple[str, str, int, dict[str, str], str]] = []
    orig_source_id = ""
    incoming_source_kind = ""
    for item_title, rel, depth in ordered:
        raw_bytes = _read_zip_entry_capped(zf, entries[rel], max_uncompressed_bytes - total_written, rel)
        total_written += len(raw_bytes)
        if total_written > max_uncompressed_bytes:
            raise ValueError("离线资料包解压总大小超过安全上限")
        meta, body = _parse_frontmatter(raw_bytes.decode("utf-8", errors="replace"))
        if not orig_source_id and meta.get("source_id"):
            orig_source_id = meta["source_id"].strip()
        if not incoming_source_kind and meta.get("source_kind"):
            cand_kind = meta["source_kind"].strip()
            if cand_kind and cand_kind.lower() != "file":
                incoming_source_kind = cand_kind
        parsed_chapters.append((item_title, rel, depth, meta, body))

    source_id = _allocate_single_source_id(
        store,
        root_resolved,
        orig_source_id or None,
        (readme_title or fallback_stem).strip()[:120],
        preserve_source_id=preserve_source_id,
        replace_source_id=replace_source_id,
    )
    existing_source = store.get_source(source_id)
    if replace_source_id and existing_source and str(existing_source.get("name") or "").strip():
        source_name = str(existing_source["name"]).strip()[:120]
    else:
        source_name = (readme_title or fallback_stem).strip()[:120]
    task_id = f"zip-import-{uuid.uuid4().hex[:10]}"
    old_disk_rels = _collect_existing_source_disk_rels(root_resolved / source_id) if replace_source_id else set()

    with tempfile.TemporaryDirectory(prefix="ll-single-mdzip-") as stage_dir_str:
        stage_root = Path(stage_dir_str).resolve()
        staged_map: dict[str, Path] = {}
        assets_imported = 0

        for rel, info in entries.items():
            top_dir = PurePosixPath(rel).parts[0] if PurePosixPath(rel).parts else ""
            if top_dir in ("source", "assets"):
                if not _is_allowed_manifest_zip_rel(rel):
                    raise ValueError(f"离线资料包 {top_dir}/ 目录包含不受允许的文件类型：{rel}")
            else:
                continue
            staged_target = (stage_root / rel).resolve()
            if not staged_target.is_relative_to(stage_root):
                raise ValueError(f"离线资料包包含非法目标路径：{rel}")
            staged_target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src_h, staged_target.open("wb") as dst_h:
                while True:
                    chunk = src_h.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > max_uncompressed_bytes:
                        raise ValueError("离线资料包解压总大小超过安全上限")
                    if dst_h.write(chunk) != len(chunk):
                        raise IOError("解压文件写入不完整")
            staged_map[rel] = staged_target
            if rel.startswith("assets/"):
                assets_imported += 1

        pages: list[dict[str, Any]] = []
        md_bodies: list[tuple[dict[str, Any], str, str]] = []
        depth_stack: list[tuple[int, str]] = []
        used_ids: set[str] = set()

        for idx, (toc_title, rel, depth, meta, body) in enumerate(parsed_chapters):
            title = (meta.get("title") or toc_title or Path(rel).stem or f"章节 {idx + 1}").strip()[:200]
            while depth_stack and depth_stack[-1][0] >= depth:
                depth_stack.pop()
            parent_id = depth_stack[-1][1] if depth_stack else None

            raw_pid = (meta.get("page_id") or "").strip()
            pid: str | None = None
            if raw_pid:
                try:
                    pid = validate_safe_id(raw_pid, "章节 ID")
                except ValueError:
                    pid = None
            if not pid:
                pid = identifier_fn(f"zip:{source_id}:{rel}:{idx}")
            if pid in used_ids:
                pid = f"{pid}-{idx}"
            used_ids.add(pid)
            depth_stack.append((depth, pid))

            rewritten_md = _rewrite_markdown_assets(body, rel, source_id)
            rendered_html = markdown_to_html(rewritten_md) or "<p></p>"
            wrapped_html = markdown_wrapper(rewritten_md, rendered_html)
            encoded = wrapped_html.encode("utf-8")
            checksum = hashlib.sha256(encoded).hexdigest()
            local_path = f"pages/{pid}.html"
            page_stage = stage_root / local_path
            page_stage.parent.mkdir(parents=True, exist_ok=True)
            page_stage.write_bytes(encoded)
            staged_map[local_path] = page_stage

            record = {
                "id": pid,
                "source_id": source_id,
                "parent_id": parent_id,
                "title": title,
                "slug": _slugify(title, pid),
                "order": idx,
                "page_type": "article",
                "original_url": f"zip:///{quote(source_id)}/{quote(rel)}",
                "local_path": local_path,
                "checksum": checksum,
            }
            pages.append(record)
            md_bodies.append((record, rewritten_md, rendered_html))

        out_manifest = {
            "sourceId": source_id,
            "sourceUrl": "",
            "importTaskId": task_id,
            "importAttempt": 1,
            "importedAt": now_iso,
            "pages": pages,
        }
        manifest_stage = stage_root / "manifest.json"
        manifest_stage.write_bytes(json.dumps(out_manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        staged_map["manifest.json"] = manifest_stage

        staged_files = [(path, f"{source_id}/{rel}") for rel, path in staged_map.items()]
        from .models import FILE_SOURCE_KIND, UPLOAD_SOURCE_ORIGIN, normalize_imported_kind
        existing_kind = str((existing_source or {}).get("kind") or "").strip() if replace_source_id else ""
        if existing_kind and existing_kind.lower() != FILE_SOURCE_KIND:
            resolved_kind = existing_kind
        else:
            resolved_kind = normalize_imported_kind(incoming_source_kind, default="notes")
        source_cfg = source_config_cls(
            id=source_id,
            name=source_name,
            homepage="",
            description=readme_desc or f"从离线知识包导入（{len(pages)} 篇章节）",
            kind=resolved_kind,
            sourceOrigin=UPLOAD_SOURCE_ORIGIN,
        )

        new_body_by_id = {record["id"]: markdown_wrapper(rewritten_md, rendered_html) for record, rewritten_md, rendered_html in md_bodies}
        with file_commit_fn(store, root_resolved, staged_files):
            with store.lock, store.db() as conn:
                now = utc_now()
                if existing_source:
                    conn.execute(
                        "UPDATE sources SET payload=?, archived=0, archived_at=NULL, updated_at=? WHERE id=?",
                        (json.dumps(source_cfg.as_dict(), ensure_ascii=False), now, source_id),
                    )
                else:
                    store.save_source(source_cfg)
                if replace_source_id:
                    old_edits = conn.execute(
                        "SELECT id, title, body, revision FROM chapter_edits WHERE source_id=?",
                        (source_id,),
                    ).fetchall()
                    for row in old_edits:
                        old_pid = row["id"]
                        old_body = row["body"]
                        next_body = new_body_by_id.get(old_pid)
                        if isinstance(old_body, str) and old_body.strip() and old_body != next_body:
                            conn.execute(
                                """INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
                                   VALUES(?,?,?,?,?,?,?,?)""",
                                (
                                    source_id,
                                    old_pid,
                                    row["title"] or "未命名章节",
                                    old_body,
                                    "replace_file",
                                    int(row["revision"] or 1),
                                    len(old_body),
                                    now,
                                ),
                            )
                        if old_pid not in new_body_by_id:
                            conn.execute("DELETE FROM chapter_edits WHERE source_id=? AND id=?", (source_id, old_pid))
                conn.execute("DELETE FROM imported_pages WHERE source_id=?", (source_id,))
                for record, rewritten_md, rendered_html in md_bodies:
                    body_html = new_body_by_id[record["id"]]
                    conn.execute(
                        """INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,revision,sort_order)
                           VALUES(?,?,?,?,?,0,1,?)
                           ON CONFLICT(source_id,id) DO UPDATE SET
                             title=excluded.title,parent_id=excluded.parent_id,body=excluded.body,
                             deleted=0,revision=chapter_edits.revision+1,sort_order=excluded.sort_order""",
                        (source_id, record["id"], record["title"], record["parent_id"], body_html, record["order"]),
                    )
                for record in pages:
                    store.save_page(task_id, source_id, record)

    if replace_source_id and old_disk_rels:
        _cleanup_stale_source_disk_rels(root_resolved / source_id, old_disk_rels, set(staged_map.keys()))

    store._notify_search("rebuild_source", source_id)
    if on_mutation is not None:
        try:
            on_mutation("single_source_zip_import")
        except Exception:
            pass

    return {
        "format": "single-source-zip",
        "sourceId": source_id,
        "sourceName": source_name,
        "pagesImported": len(pages),
        "assetsImported": assets_imported,
        "restored": {
            "sources": 1,
            "chapters": len(pages),
            "notes": 0,
            "states": 0,
        },
        "restoredFiles": len(staged_files),
        "restoredBytes": total_written,
    }
