"""Full library backup (JSON + streaming ZIP) and hardened restore."""
from __future__ import annotations

import json
import os
import shutil
import stat
import tempfile
import time
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

from .task_store import (
    TaskStore,
    normalize_note_color,
    normalize_note_style,
    normalize_note_tags,
    normalize_plan_items,
    utc_now,
)
from .trash import validate_safe_id

BACKUP_FORMAT_VERSION = 2
DEFAULT_MAX_BACKUP_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB upload cap
MAX_ZIP_FILES = 50_000
MAX_ZIP_UNCOMPRESSED_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB decompression cap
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
)


def get_max_backup_bytes() -> int:
    raw = os.environ.get("LEARNING_BACKUP_MAX_BYTES")
    if raw is None:
        return DEFAULT_MAX_BACKUP_BYTES
    try:
        return max(1024 * 1024, int(raw))
    except ValueError:
        return DEFAULT_MAX_BACKUP_BYTES


def build_backup_payload(store: TaskStore) -> dict[str, Any]:
    """Export all user & library business tables (excluding FTS5, diagnostics, tasks, and mcp_token)."""
    with store.lock, store.db() as conn:
        conn.execute("BEGIN")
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

    return {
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


def _safe_folder_name(folder: str) -> str:
    if folder in ("_media", "d2l"):
        return folder
    return validate_safe_id(folder, "内容目录")


def _select_source_folders(content_root: Path, source_ids: list[str]) -> list[str]:
    folders: list[str] = []
    seen: set[str] = set()
    for sid in source_ids:
        try:
            validate_safe_id(sid, "资料源 ID")
        except ValueError:
            continue
        folder = sid
        if sid == "d2l-zh":
            if (content_root / "d2l-zh").is_dir():
                folder = "d2l-zh"
            elif (content_root / "d2l").is_dir():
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
    all_source_ids = [
        str(s["id"])
        for s in (*(payload.get("sources") or []), *(payload.get("archivedSources") or []))
        if isinstance(s, dict) and s.get("id")
    ]
    source_folders = _select_source_folders(root_resolved, all_source_ids)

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


def restore_backup_json(store: TaskStore, data: Any) -> dict[str, int]:
    """Validate and merge-restore JSON backup payload in a single atomic SQLite transaction."""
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
    }
    now = utc_now()

    with store.lock, store.db() as conn:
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
                clean = {
                    k: v
                    for k, v in src.items()
                    if k not in (
                        "imported", "archivedAt", "archived_at", "diskBytes", "retentionDays",
                        "groupId", "group_id", "pinned", "pinnedAt", "pinned_at",
                    )
                }
                archived_at = (src.get("archivedAt") or src.get("archived_at") or now) if archived_flag else None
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
                        archived_flag,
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
            anchor = note.get("anchor")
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
            try:
                tags_json = json.dumps(normalize_note_tags(note.get("tags")), ensure_ascii=False)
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
        if len({i.filename for i in infos}) != len(infos):
            raise ValueError("备份包含重复路径")
        if len(infos) > max_files:
            raise ValueError(f"备份包文件数超过 {max_files} 上限")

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
                if zf.getinfo("backup_meta.json").file_size > MAX_BACKUP_JSON_BYTES:
                    raise ValueError("备份元数据过大")
                meta = json.loads(zf.read("backup_meta.json"))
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
