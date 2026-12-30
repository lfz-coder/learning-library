"""Personal edits overlay published manifests so another import preserves the user's work."""
from __future__ import annotations

import json
import re
import shutil
import uuid
from pathlib import Path
from urllib.parse import unquote

from . import snapshot_files
from .task_store import TaskStore, compute_plan_progress, normalize_plan_items, utc_now
from .text_encoding import (
    decode_text_bytes,
    detect_rich_html_hint,
    normalize_html_charset_for_utf8,
    strip_meta_refresh,
)

_ASSET_REF_RE = re.compile(r"(?:\.\./|\./|/)?(assets/[^\s\"'<>()#?]+)")


class ChapterConflict(Exception):
    pass


class Chapters:
    HISTORY_LIMIT = 20

    def __init__(self, store: TaskStore, root: Path):
        self.store = store
        self.root = root
        self._prefer_original_cache: dict[str, tuple[int, int, bool]] = {}

    def _detect_prefer_original_cached(self, resolved: Path) -> bool:
        try:
            st = resolved.stat()
        except OSError:
            return False
        key = str(resolved)
        cached = self._prefer_original_cache.get(key)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2]
        try:
            text = decode_text_bytes(resolved.read_bytes(), is_html=True)
            result = detect_rich_html_hint(text)
        except OSError:
            return False
        if len(self._prefer_original_cache) >= 512:
            self._prefer_original_cache.pop(next(iter(self._prefer_original_cache)))
        self._prefer_original_cache[key] = (st.st_mtime_ns, st.st_size, result)
        return result

    def catalog(self, source_id, conn):
        folder = source_id
        manifest = self.root / folder / "manifest.json"
        if source_id == "d2l-zh" and not manifest.is_file():
            folder = "d2l"
            manifest = self.root / folder / "manifest.json"
        pages = {}
        manifest_preservation_source: str | None = None
        if manifest.is_file():
            manifest_data = json.loads(manifest.read_text())
            preservation = manifest_data.get("layout_preservation")
            if isinstance(preservation, dict) and isinstance(preservation.get("source"), str):
                manifest_preservation_source = preservation["source"]
            for order, item in enumerate(manifest_data["pages"]):
                entry = dict(id=item["id"], title=item["title"], order=item.get("order", order),
                    sourceId=source_id, snapshotFolder=folder, parentId=item.get("parent_id", item.get("parentId")),
                    localPath=item.get("local_path", item.get("localPath")), slug=item.get("slug", ""),
                    originalUrl=item.get("original_url", item.get("originalUrl", "")),
                    pageType=item.get("page_type", item.get("pageType", "article")),
                    _fromManifest=True)
                if isinstance(item.get("original_html"), str) and item["original_html"]:
                    entry["_originalHtmlRel"] = item["original_html"]
                if isinstance(item.get("layout_source"), str) and item["layout_source"]:
                    entry["_layoutSourceRel"] = item["layout_source"]
                if isinstance(item.get("prefer_original_html"), bool):
                    entry["_preferOriginalHtml"] = item["prefer_original_html"]
                pages[item["id"]] = entry
        else:
            # Stream already-completed pages live while a brand-new source is still importing.
            for order, row in enumerate(conn.execute(
                """SELECT id,parent_id,title,slug,page_type,original_url,local_path,catalog_order
                   FROM imported_pages WHERE source_id=? AND status IN ('succeeded','completed')
                   ORDER BY catalog_order IS NULL, catalog_order, rowid""",
                (source_id,),
            )):
                pages[row["id"]] = dict(
                    id=row["id"], title=row["title"], order=row["catalog_order"] if row["catalog_order"] is not None else order,
                    sourceId=source_id, snapshotFolder=folder, parentId=row["parent_id"],
                    localPath=row["local_path"], slug=row["slug"],
                    originalUrl=row["original_url"], pageType=row["page_type"],
                )
        for row in conn.execute("""SELECT id,title,parent_id,deleted,deleted_at,revision,sort_order,explicit_parent,body IS NOT NULL AS edited
                                   FROM chapter_edits WHERE source_id=? ORDER BY rowid""", (source_id,)):
            page = pages.setdefault(row["id"], dict(id=row["id"], order=len(pages), sourceId=source_id,
                                                    slug="", originalUrl="", pageType="article"))
            page.update(
                revision=row["revision"],
                title=row["title"],
                parentId=row["parent_id"],
                edited=bool(row["edited"]),
                deleted=bool(row["deleted"]),
                explicitParent=bool(row["explicit_parent"]),
            )
            if row["deleted"] and row["deleted_at"]:
                page["deletedAt"] = row["deleted_at"]
            else:
                page.pop("deletedAt", None)
            if row["sort_order"] is not None:
                page["order"] = row["sort_order"]
        history_counts = {
            row["page_id"]: int(row["cnt"] or 0)
            for row in conn.execute(
                "SELECT page_id, COUNT(*) AS cnt FROM chapter_edit_history WHERE source_id=? GROUP BY page_id",
                (source_id,),
            )
        }
        for pid, page in pages.items():
            page["historyCount"] = history_counts.get(pid, 0)
        source_dir = (self.root / folder / "source").resolve()
        if source_dir.is_dir():
            page_count = len(pages)
            for pid, page in pages.items():
                resolved = self._resolve_original_html_path(
                    source_dir,
                    page,
                    manifest_preservation_source=manifest_preservation_source,
                    single_page=(page_count == 1),
                )
                if resolved is not None:
                    page["hasOriginalHtml"] = True
                    if page.get("edited"):
                        page["preferOriginalHtml"] = False
                    elif "_preferOriginalHtml" in page:
                        page["preferOriginalHtml"] = bool(page["_preferOriginalHtml"])
                    else:
                        page["preferOriginalHtml"] = self._detect_prefer_original_cached(resolved)
        return pages

    @staticmethod
    def _validate_path_id(value: str, label: str) -> str:
        cleaned = (value or "").strip()
        if not cleaned or "/" in cleaned or "\\" in cleaned or ".." in cleaned or "\x00" in cleaned:
            raise ValueError(f"无效的{label}")
        return cleaned

    @staticmethod
    def _resolve_original_html_path(
        source_dir: Path,
        page: dict,
        *,
        manifest_preservation_source: str | None = None,
        single_page: bool = False,
    ) -> Path | None:
        """Strictly resolve an original HTML file inside ``<source>/source/`` with path-traversal protection."""
        candidates: list[str] = []
        for key in ("_originalHtmlRel", "_layoutSourceRel"):
            rel = page.get(key)
            if isinstance(rel, str) and rel.strip():
                candidates.append(rel.strip())
        pid = str(page.get("id") or "").strip()
        if pid and "/" not in pid and "\\" not in pid and ".." not in pid:
            candidates.extend([f"source/{pid}.html", f"source/{pid}.htm"])
        if manifest_preservation_source:
            if single_page and (page.get("_fromManifest") or page.get("localPath") or page.get("originalUrl")):
                candidates.append(manifest_preservation_source)
            else:
                orig_url = str(page.get("originalUrl") or "")
                if orig_url.startswith("file:///"):
                    url_name = Path(unquote(orig_url[8:])).name
                    if url_name and url_name == Path(manifest_preservation_source).name:
                        candidates.append(manifest_preservation_source)
        orig_url = str(page.get("originalUrl") or "")
        if orig_url.startswith("file:///"):
            url_name = Path(unquote(orig_url[8:])).name
            if url_name and Path(url_name).suffix.lower() in (".html", ".htm"):
                candidates.append(f"source/{url_name}")

        folder_root = source_dir.parent.resolve()
        for rel in candidates:
            clean_rel = rel.lstrip("/")
            if not clean_rel or "\\" in clean_rel or "\x00" in clean_rel:
                continue
            rel_parts = [p for p in clean_rel.split("/") if p]
            if not rel_parts or any(p in (".", "..") for p in rel_parts):
                continue
            candidate_path = (folder_root / Path(*rel_parts)) if rel_parts[0] == "source" else (source_dir / Path(*rel_parts))
            try:
                resolved = candidate_path.resolve()
            except OSError:
                continue
            if not resolved.is_relative_to(source_dir):
                continue
            if resolved.suffix.lower() not in (".html", ".htm"):
                continue
            if resolved.is_file():
                return resolved
        return None

    def read_original_html(self, source_id: str, page_id: str) -> bytes:
        """Return UTF-8 encoded original HTML bytes for a chapter's safe sandbox view."""
        sid = self._validate_path_id(source_id, "资料源 ID")
        pid = self._validate_path_id(page_id, "章节 ID")
        if not self.store.get_source(sid) or self.store.is_archived(sid):
            raise LookupError("资料源不存在或已移入回收站")
        with self.store.db() as conn:
            pages = self.catalog(sid, conn)
        page = pages.get(pid)
        if not page or page.get("deleted"):
            raise LookupError("章节不存在或已删除")
        folder = str(page.get("snapshotFolder") or sid)
        source_dir = (self.root / folder / "source").resolve()
        if not source_dir.is_dir():
            raise LookupError("该章节没有保存原版 HTML 文件")
        manifest_source: str | None = None
        manifest = self.root / folder / "manifest.json"
        if manifest.is_file():
            try:
                m_data = json.loads(manifest.read_text(encoding="utf-8"))
                pres = m_data.get("layout_preservation")
                if isinstance(pres, dict) and isinstance(pres.get("source"), str):
                    manifest_source = pres["source"]
            except (OSError, ValueError):
                manifest_source = None
        resolved = self._resolve_original_html_path(
            source_dir,
            page,
            manifest_preservation_source=manifest_source,
            single_page=(len(pages) == 1),
        )
        if resolved is None:
            raise LookupError("该章节没有保存原版 HTML 文件")
        raw = resolved.read_bytes()
        decoded = decode_text_bytes(raw, is_html=True)
        normalized = strip_meta_refresh(normalize_html_charset_for_utf8(decoded))
        return normalized.encode("utf-8")

    def list(self, source_id):
        with self.store.db() as conn:
            pages = self.catalog(source_id, conn)
        # Removing a folder promotes its children; restoring it restores the original tree.
        visible, trash = [], []
        for page in pages.values():
            clean = {k: v for k, v in page.items() if not k.startswith("_")}
            if clean.get("deleted"):
                trash.append(clean)
                continue
            parent = clean["parentId"]
            seen = {clean["id"]}
            while parent in pages and pages[parent].get("deleted") and parent not in seen:
                seen.add(parent)
                parent = pages[parent]["parentId"]
            visible.append({**clean, "parentId": parent if parent in pages and parent not in seen else None})
        visible.sort(key=lambda item: (float(item.get("order", 0)), item["id"]))
        return {"pages": visible, "trash": trash}

    def require_visible(self, source_id, page_id):
        if not self.store.get_source(source_id) or self.store.is_archived(source_id):
            raise ChapterConflict("资料源已删除，请先恢复资料源")
        with self.store.db() as conn:
            row = conn.execute("SELECT deleted FROM chapter_edits WHERE source_id=? AND id=?",(source_id,page_id)).fetchone()
            if row and row[0]:
                raise ChapterConflict("章节已删除，请先恢复章节")

    @staticmethod
    def _decode_plan_json(raw: str | None) -> list[dict]:
        if not raw:
            return []
        try:
            return normalize_plan_items(raw)
        except ValueError:
            return []

    def reading_state(self, source_id, page_id, changes=None):
        note_changed = changes is not None and "note" in changes
        with self.store.lock, self.store.db() as conn:
            if changes is not None:
                self.require_visible(source_id, page_id)
                if not changes or changes.keys() - {"note", "progress", "bookmarked", "review_flag", "plan"}:
                    raise ValueError("无效的阅读记录")
                if "note" in changes and not isinstance(changes["note"], str):
                    raise ValueError("笔记应为文本")
                if "progress" in changes and (type(changes["progress"]) is not int or not 0 <= changes["progress"] <= 100):
                    raise ValueError("进度应介于 0 和 100 之间")
                for flag_key in ("bookmarked", "review_flag"):
                    if flag_key in changes and not isinstance(changes[flag_key], (bool, int)):
                        raise ValueError(f"{flag_key} 应为布尔值")
                normalized_plan: list[dict] | None = None
                if "plan" in changes:
                    normalized_plan = normalize_plan_items(changes["plan"])

                conn.execute("INSERT OR IGNORE INTO reading_states(source_id,page_id) VALUES(?,?)", (source_id, page_id))

                existing_plan_row = conn.execute(
                    "SELECT plan_json FROM reading_states WHERE source_id=? AND page_id=?",
                    (source_id, page_id),
                ).fetchone()
                previous_plan = self._decode_plan_json(existing_plan_row["plan_json"] if existing_plan_row else None)

                if normalized_plan is not None:
                    prev_by_id = {item["id"]: item for item in previous_plan}
                    now_ts = utc_now()
                    for item in normalized_plan:
                        if item["done"]:
                            if not item.get("completedAt"):
                                prev = prev_by_id.get(item["id"])
                                if prev and prev.get("done") and prev.get("completedAt"):
                                    item["completedAt"] = prev["completedAt"]
                                else:
                                    item["completedAt"] = now_ts
                        else:
                            item["completedAt"] = None
                    effective_plan = normalized_plan
                    conn.execute(
                        "UPDATE reading_states SET plan_json=? WHERE source_id=? AND page_id=?",
                        (json.dumps(normalized_plan, ensure_ascii=False), source_id, page_id),
                    )
                else:
                    effective_plan = previous_plan

                for key, value in changes.items():
                    if key in ("plan", "progress"):
                        continue
                    db_val = int(bool(value)) if key in ("bookmarked", "review_flag") else value
                    conn.execute(f"UPDATE reading_states SET {key}=? WHERE source_id=? AND page_id=?", (db_val, source_id, page_id))

                if effective_plan:
                    computed_progress, _ = compute_plan_progress(effective_plan)
                    conn.execute(
                        "UPDATE reading_states SET progress=? WHERE source_id=? AND page_id=?",
                        (computed_progress, source_id, page_id),
                    )
                elif "progress" in changes:
                    conn.execute(
                        "UPDATE reading_states SET progress=? WHERE source_id=? AND page_id=?",
                        (changes["progress"], source_id, page_id),
                    )

                if "review_flag" in changes and not bool(changes["review_flag"]):
                    conn.execute(
                        "DELETE FROM review_schedules WHERE item_type='chapter' AND item_id=?",
                        (f"{source_id}:{page_id}",),
                    )
            row = conn.execute(
                "SELECT note,progress,bookmarked,review_flag,plan_json FROM reading_states WHERE source_id=? AND page_id=?",
                (source_id, page_id),
            ).fetchone()
            if not row:
                result = {"state": None}
            else:
                plan_items = self._decode_plan_json(row["plan_json"])
                _, plan_summary = compute_plan_progress(plan_items)
                result = {
                    "state": {
                        "note": row["note"],
                        "progress": row["progress"],
                        "bookmarked": bool(row["bookmarked"]),
                        "review_flag": bool(row["review_flag"]),
                        "plan": plan_items,
                        "planSummary": plan_summary,
                    }
                }
        if note_changed:
            self.store._notify_search("sync_page_note", source_id, page_id)
        return result

    def list_reading_states(self, source_id):
        with self.store.db() as conn:
            rows = conn.execute(
                "SELECT page_id, note, progress, bookmarked, review_flag, plan_json FROM reading_states WHERE source_id=?",
                (source_id,),
            ).fetchall()
        states = []
        for row in rows:
            plan_items = self._decode_plan_json(row["plan_json"])
            _, plan_summary = compute_plan_progress(plan_items)
            states.append(
                {
                    "pageId": row["page_id"],
                    "note": row["note"],
                    "progress": row["progress"],
                    "bookmarked": bool(row["bookmarked"]),
                    "review_flag": bool(row["review_flag"]),
                    "plan": plan_items,
                    "planSummary": plan_summary,
                }
            )
        return {"states": states}

    def body(self, source_id, page_id):
        with self.store.db() as conn:
            row = conn.execute("SELECT body FROM chapter_edits WHERE source_id=? AND id=? AND deleted=0",
                               (source_id,page_id)).fetchone()
        if not row or row[0] is None:
            raise LookupError("没有个人编辑的正文")
        return {"body":row[0]}

    def _read_imported_html(self, source_id: str, page: dict) -> str:
        local_path = page.get("localPath")
        if not local_path:
            return ""
        folder = page.get("snapshotFolder") or source_id
        folder_dir = (self.root / folder).resolve()
        target = (folder_dir / local_path).resolve()
        if target.is_relative_to(folder_dir) and target.is_file():
            try:
                return target.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                return ""
        return ""

    def _record_history(
        self,
        conn,
        source_id: str,
        page_id: str,
        title: str,
        body: str,
        *,
        origin: str = "manual",
        revision: int = 1,
        created_at: str | None = None,
    ) -> int:
        ts = created_at or utc_now()
        safe_body = body if isinstance(body, str) else ""
        safe_title = (title or "").strip() or "未命名章节"
        cur = conn.execute(
            """INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
               VALUES(?,?,?,?,?,?,?,?)""",
            (source_id, page_id, safe_title, safe_body, origin or "manual", int(revision), len(safe_body), ts),
        )
        history_id = int(cur.lastrowid or 0)
        conn.execute(
            """DELETE FROM chapter_edit_history
               WHERE source_id=? AND page_id=?
                 AND id NOT IN (
                   SELECT id FROM chapter_edit_history
                   WHERE source_id=? AND page_id=?
                   ORDER BY id DESC
                   LIMIT ?
                 )""",
            (source_id, page_id, source_id, page_id, self.HISTORY_LIMIT),
        )
        return history_id

    def list_history(self, source_id: str, page_id: str) -> dict:
        with self.store.db() as conn:
            rows = conn.execute(
                """SELECT id, source_id, page_id, title, origin, revision, char_count, created_at
                   FROM chapter_edit_history
                   WHERE source_id=? AND page_id=?
                   ORDER BY id DESC""",
                (source_id, page_id),
            ).fetchall()
        return {
            "items": [
                {
                    "id": int(r["id"]),
                    "sourceId": r["source_id"],
                    "pageId": r["page_id"],
                    "title": r["title"],
                    "origin": r["origin"],
                    "revision": int(r["revision"] or 0),
                    "charCount": int(r["char_count"] or 0),
                    "createdAt": r["created_at"],
                }
                for r in rows
            ]
        }

    def get_history_entry(self, source_id: str, page_id: str, history_id: int) -> dict:
        with self.store.db() as conn:
            row = conn.execute(
                """SELECT id, source_id, page_id, title, body, origin, revision, char_count, created_at
                   FROM chapter_edit_history
                   WHERE source_id=? AND page_id=? AND id=?""",
                (source_id, page_id, int(history_id)),
            ).fetchone()
        if not row:
            raise LookupError("历史版本不存在")
        return {
            "id": int(row["id"]),
            "sourceId": row["source_id"],
            "pageId": row["page_id"],
            "title": row["title"],
            "body": row["body"],
            "origin": row["origin"],
            "revision": int(row["revision"] or 0),
            "charCount": int(row["char_count"] or 0),
            "createdAt": row["created_at"],
        }

    def delete_history_entry(self, source_id: str, page_id: str, history_id: int) -> dict:
        with self.store.lock, self.store.db() as conn:
            cur = conn.execute(
                "DELETE FROM chapter_edit_history WHERE source_id=? AND page_id=? AND id=?",
                (source_id, page_id, int(history_id)),
            )
            if cur.rowcount == 0:
                raise LookupError("历史版本不存在")
            row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM chapter_edit_history WHERE source_id=? AND page_id=?",
                (source_id, page_id),
            ).fetchone()
            remaining = int(row["cnt"] or 0) if row else 0
        return {
            "ok": True,
            "deletedId": int(history_id),
            "historyCount": remaining,
        }

    def clear_history(self, source_id: str, page_id: str) -> dict:
        with self.store.lock, self.store.db() as conn:
            cur = conn.execute(
                "DELETE FROM chapter_edit_history WHERE source_id=? AND page_id=?",
                (source_id, page_id),
            )
            deleted_count = int(cur.rowcount or 0)
        return {
            "ok": True,
            "deletedCount": deleted_count,
            "historyCount": 0,
        }

    def restore_history(
        self,
        source_id: str,
        page_id: str,
        history_id: int,
        *,
        expected_revision: int | None = None,
    ) -> dict:
        from .exporter import invalidate_source_frameworks_cache

        with self.store.lock, self.store.db() as conn:
            pages = self.catalog(source_id, conn)
            page = pages.get(page_id)
            if not page or page.get("deleted"):
                raise LookupError("章节不存在或已删除")
            if expected_revision is not None and expected_revision != page.get("revision", 0):
                raise ChapterConflict("章节已在其他窗口修改。请刷新后再恢复历史版本。")

            target = conn.execute(
                """SELECT id, title, body, origin, revision
                   FROM chapter_edit_history
                   WHERE source_id=? AND page_id=? AND id=?""",
                (source_id, page_id, int(history_id)),
            ).fetchone()
            if not target:
                raise LookupError("历史版本不存在")

            existing = conn.execute(
                "SELECT title, parent_id, body, revision, sort_order, explicit_parent FROM chapter_edits WHERE source_id=? AND id=?",
                (source_id, page_id),
            ).fetchone()
            cur_title = existing["title"] if existing else page["title"]
            cur_body = existing["body"] if (existing and existing["body"] is not None) else self._read_imported_html(source_id, page)
            cur_rev = int(existing["revision"]) if existing else int(page.get("revision", 0))

            # Always snapshot current version before restoring so the rollback itself is undoable.
            self._record_history(
                conn,
                source_id,
                page_id,
                cur_title,
                cur_body,
                origin="restore_history",
                revision=cur_rev,
            )

            next_parent = existing["parent_id"] if existing else page.get("parentId")
            next_sort = existing["sort_order"] if existing else None
            next_explicit = int(existing["explicit_parent"]) if existing else 0
            conn.execute(
                """INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,deleted_at,sort_order,explicit_parent)
                   VALUES(?,?,?,?,?,0,NULL,?,?)
                   ON CONFLICT(source_id,id) DO UPDATE SET
                     title=excluded.title,
                     body=excluded.body,
                     deleted=0,
                     deleted_at=NULL,
                     revision=chapter_edits.revision+1""",
                (source_id, page_id, target["title"], next_parent, target["body"], next_sort, next_explicit),
            )
            new_row = conn.execute(
                "SELECT revision FROM chapter_edits WHERE source_id=? AND id=?",
                (source_id, page_id),
            ).fetchone()
            new_rev = int(new_row["revision"]) if new_row else cur_rev + 1

        invalidate_source_frameworks_cache(source_id)
        self.store._notify_search("sync_chapter", source_id, page_id)
        return {
            "id": page_id,
            "sourceId": source_id,
            "historyId": int(history_id),
            "title": target["title"],
            "revision": new_rev,
        }

    def change(self, source_id, page_id, action, data, *, origin: str = "manual"):
        with self.store.lock, self.store.db() as conn:
            pages = self.catalog(source_id, conn)
            if action == "create":
                page_id = "page-" + str(uuid.uuid4())
                page = {"title":"", "parentId":None}
            else:
                page = pages.get(page_id)
                if not page or bool(page.get("deleted")) != (action == "restore"):
                    raise LookupError("章节不存在或状态已改变")
            if "revision" in data and data["revision"] != page.get("revision",0):
                raise ChapterConflict("章节已在其他窗口修改。请复制草稿，刷新并对照最新版后保存。")
            if action == "restore":
                conn.execute("UPDATE chapter_edits SET deleted=0,deleted_at=NULL,revision=revision+1 WHERE source_id=? AND id=?", (source_id,page_id))
            else:
                title = data.get("title", page["title"])
                if not isinstance(title,str) or not title.strip():
                    raise ValueError("请输入章节标题")
                parent = data.get("parentId", page["parentId"])
                if "parentId" in data and parent is not None and (parent not in pages or pages[parent].get("deleted")):
                    raise ValueError("上级目录不存在")
                cursor, seen = parent, {page_id}
                while cursor in pages:
                    if cursor in seen:
                        raise ValueError("章节不能移动到自己或自己的子目录")
                    seen.add(cursor)
                    cursor = pages[cursor]["parentId"]
                body = data.get("body", "" if action == "create" else None)
                if body is not None and not isinstance(body,str):
                    raise ValueError("章节正文格式无效")
                if action == "update":
                    existing_edit = conn.execute(
                        "SELECT title, body, revision FROM chapter_edits WHERE source_id=? AND id=?",
                        (source_id, page_id),
                    ).fetchone()
                    old_title = existing_edit["title"] if existing_edit else page["title"]
                    old_body = existing_edit["body"] if existing_edit else None
                    old_rev = int(existing_edit["revision"]) if existing_edit else 0
                    clean_title = title.strip()
                    title_changed = clean_title != old_title
                    if old_body is None:
                        baseline_html = self._read_imported_html(source_id, page)
                        body_changed = body is not None and body != baseline_html
                        if title_changed or body_changed:
                            self._record_history(
                                conn,
                                source_id,
                                page_id,
                                old_title,
                                baseline_html,
                                origin="import_baseline",
                                revision=0,
                            )
                    else:
                        body_changed = body is not None and body != old_body
                        if title_changed or body_changed:
                            self._record_history(
                                conn,
                                source_id,
                                page_id,
                                old_title,
                                old_body,
                                origin=origin or "manual",
                                revision=old_rev,
                            )
                sort_order = None
                before_id = data.get("beforeId")
                anchor_id = before_id or data.get("afterId")
                if anchor_id and anchor_id in pages and anchor_id != page_id:
                    anchor_order = float(pages[anchor_id].get("order", 0))
                    sibling_orders = sorted(
                        float(p.get("order", 0))
                        for p in pages.values()
                        if not p.get("deleted") and p["id"] != page_id and p.get("parentId") == parent
                    )
                    if before_id:
                        previous = [o for o in sibling_orders if o < anchor_order]
                        sort_order = (anchor_order + previous[-1]) / 2.0 if previous else anchor_order - 0.5
                    else:
                        following = [o for o in sibling_orders if o > anchor_order]
                        sort_order = (anchor_order + following[0]) / 2.0 if following else anchor_order + 0.5
                deleted_flag = int(action == "delete")
                deleted_at = utc_now() if deleted_flag else None
                explicit_parent = 1 if ("parentId" in data and action != "delete") else 0
                conn.execute("""INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,deleted_at,sort_order,explicit_parent) VALUES(?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(source_id,id) DO UPDATE SET title=excluded.title,parent_id=excluded.parent_id,
                    body=COALESCE(excluded.body,chapter_edits.body),deleted=excluded.deleted,deleted_at=excluded.deleted_at,
                    sort_order=COALESCE(excluded.sort_order,chapter_edits.sort_order),
                    explicit_parent=MAX(chapter_edits.explicit_parent,excluded.explicit_parent),
                    revision=chapter_edits.revision+1""",
                    (source_id,page_id,title.strip(),parent,body,deleted_flag,deleted_at,sort_order,explicit_parent))
        if action == "delete":
            self.store._notify_search("delete_chapter", source_id, page_id)
        elif action == "restore":
            self.store._notify_search("sync_chapter", source_id, page_id, include_children_docs=True)
        else:
            self.store._notify_search("sync_chapter", source_id, page_id)
        return {"id":page_id}

    def reorder(self, source_id: str, page_id: str, parent_id: str | None, sibling_ids: list[str] | None = None) -> dict:
        if not isinstance(page_id, str) or not page_id.strip():
            raise ValueError("请提供要移动的章节 ID")
        page_id = page_id.strip()
        if parent_id is not None:
            if not isinstance(parent_id, str):
                raise ValueError("上级目录 ID 应为文本或空")
            parent_id = parent_id.strip() or None
        if sibling_ids is not None and (not isinstance(sibling_ids, list) or not all(isinstance(s, str) for s in sibling_ids)):
            raise ValueError("siblingIds 应为章节 ID 列表")

        with self.store.lock, self.store.db() as conn:
            pages = self.catalog(source_id, conn)
            page = pages.get(page_id)
            if not page or page.get("deleted"):
                raise LookupError("章节不存在或已删除")
            if parent_id is not None and (parent_id not in pages or pages[parent_id].get("deleted")):
                raise ValueError("上级目录不存在")

            # Cycle check helper: target parent cannot be self or any descendant of node_id.
            def _assert_no_cycle(node_id: str, target_parent: str | None) -> None:
                cursor, seen = target_parent, {node_id}
                while cursor in pages:
                    if cursor in seen:
                        raise ValueError("章节不能移动到自己或自己的子目录")
                    seen.add(cursor)
                    cursor = pages[cursor]["parentId"]

            _assert_no_cycle(page_id, parent_id)

            # Build normalized ordered sibling list (ignore cross-parent IDs so other parents stay intact).
            ordered_siblings: list[str] = []
            seen_sibs: set[str] = set()
            if sibling_ids is not None:
                for sid in sibling_ids:
                    candidate = pages.get(sid)
                    if not candidate or candidate.get("deleted") or sid in seen_sibs:
                        continue
                    cand_parent = candidate.get("parentId")
                    same_parent = cand_parent == parent_id
                    adoptable_root = parent_id is not None and cand_parent is None
                    if sid != page_id and not same_parent and not adoptable_root:
                        continue
                    ordered_siblings.append(sid)
                    seen_sibs.add(sid)
            if page_id not in seen_sibs:
                ordered_siblings.append(page_id)
                seen_sibs.add(page_id)

            # Append any existing non-deleted siblings under parent_id that weren't in sibling_ids.
            existing_siblings = sorted(
                (
                    p for p in pages.values()
                    if not p.get("deleted") and p["id"] not in seen_sibs and p.get("parentId") == parent_id
                ),
                key=lambda item: (float(item.get("order", 0)), item["id"]),
            )
            for p in existing_siblings:
                ordered_siblings.append(p["id"])
                seen_sibs.add(p["id"])

            # Single-transaction integer-step rebalance (1000, 2000, 3000, ...) preserving body=NULL for imported pages.
            updated_parents: list[tuple[str, str]] = []
            for idx, sid in enumerate(ordered_siblings):
                item = pages[sid]
                next_order = float((idx + 1) * 1000)
                if sid == page_id:
                    next_parent = parent_id
                    explicit_flag = 1
                else:
                    # Preserve existing parentId unless it's an inferred child being explicitly ordered under parent_id.
                    if parent_id is not None and item.get("parentId") is None:
                        _assert_no_cycle(sid, parent_id)
                        next_parent = parent_id
                        explicit_flag = 1
                    else:
                        next_parent = item.get("parentId")
                        explicit_flag = 1 if item.get("explicitParent") else 0
                conn.execute(
                    """INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,deleted_at,sort_order,explicit_parent)
                       VALUES(?,?,?,?,NULL,0,NULL,?,?)
                       ON CONFLICT(source_id,id) DO UPDATE SET
                         parent_id=excluded.parent_id,
                         sort_order=excluded.sort_order,
                         explicit_parent=MAX(chapter_edits.explicit_parent,excluded.explicit_parent),
                         revision=chapter_edits.revision+1""",
                    (source_id, sid, item["title"], next_parent, next_order, explicit_flag),
                )
                if next_parent != item.get("parentId"):
                    updated_parents.append((sid, next_parent or ""))

        for sid, new_parent in updated_parents:
            self.store._notify_search("sync_chapter_parent", source_id, sid, new_parent)
        return {"id": page_id, "parentId": parent_id, "siblingIds": ordered_siblings}

    @staticmethod
    def _extract_asset_refs(text: str | None) -> set[str]:
        if not text:
            return set()
        refs: set[str] = set()
        for match in _ASSET_REF_RE.findall(text):
            cleaned = unquote(match).lstrip("/")
            if cleaned.startswith("assets/"):
                refs.add(cleaned)
        return refs

    def purge(self, source_id: str, page_id: str) -> dict:
        from .exporter import invalidate_source_frameworks_cache
        from .trash import dir_size, source_content_dir, validate_safe_id

        validate_safe_id(source_id, "资料源 ID")
        validate_safe_id(page_id, "章节 ID")
        source_dir = source_content_dir(self.root, source_id)

        with self.store.lock:
            if not self.store.get_source(source_id) or self.store.is_archived(source_id):
                raise LookupError("资料源不存在或已移入回收站")

            local_path: str | None = None
            orphan_assets: set[str] = set()

            with self.store.db() as conn:
                row = conn.execute(
                    "SELECT id, parent_id, body, deleted FROM chapter_edits WHERE source_id=? AND id=?",
                    (source_id, page_id),
                ).fetchone()
                if not row or not row["deleted"]:
                    raise LookupError("已删除章节不存在")

                new_parent_id = row["parent_id"]
                old_body = row["body"] or ""

                imp_row = conn.execute(
                    "SELECT local_path, asset_refs FROM imported_pages WHERE source_id=? AND id=?",
                    (source_id, page_id),
                ).fetchone()
                candidate_assets: set[str] = set()
                if imp_row:
                    local_path = imp_row["local_path"]
                    if imp_row["asset_refs"]:
                        try:
                            parsed_refs = json.loads(imp_row["asset_refs"])
                            if isinstance(parsed_refs, list):
                                for ref in parsed_refs:
                                    if isinstance(ref, str):
                                        norm = ref.strip()
                                        while norm.startswith(("../", "./", "/")):
                                            if norm.startswith("../"):
                                                norm = norm[3:]
                                            elif norm.startswith("./"):
                                                norm = norm[2:]
                                            else:
                                                norm = norm[1:]
                                        if norm.startswith("assets/"):
                                            candidate_assets.add(norm)
                        except ValueError:
                            pass
                candidate_assets |= self._extract_asset_refs(old_body)

                # Promote direct children in DB tables to preserve tree structure.
                conn.execute(
                    "UPDATE chapter_edits SET parent_id=? WHERE source_id=? AND parent_id=?",
                    (new_parent_id, source_id, page_id),
                )
                conn.execute(
                    "UPDATE imported_pages SET parent_id=? WHERE source_id=? AND parent_id=?",
                    (new_parent_id, source_id, page_id),
                )

                # Remove from source's own manifest.json (never mutate bundled d2l/ demo).
                manifest_pages: list[dict] = []
                purged_source_rels: set[str] = set()
                remaining_source_rels: set[str] = set()
                manifest_path = (source_dir / "manifest.json") if source_dir else None
                if manifest_path and manifest_path.is_file():
                    manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
                    original_pages = manifest_data.get("pages") or []
                    updated_pages = []
                    changed = False
                    for item in original_pages:
                        if item.get("id") == page_id:
                            changed = True
                            if not local_path:
                                local_path = item.get("local_path") or item.get("localPath")
                            for key in ("original_html", "layout_source"):
                                val = item.get(key)
                                if isinstance(val, str) and val.strip():
                                    purged_source_rels.add(val.strip())
                            continue
                        for key in ("original_html", "layout_source"):
                            val = item.get(key)
                            if isinstance(val, str) and val.strip():
                                remaining_source_rels.add(val.strip())
                        if item.get("parent_id") == page_id:
                            item["parent_id"] = new_parent_id
                            changed = True
                        if item.get("parentId") == page_id:
                            item["parentId"] = new_parent_id
                            changed = True
                        updated_pages.append(item)
                    manifest_pages = updated_pages
                    if changed:
                        manifest_data["pages"] = updated_pages
                        pres = manifest_data.get("layout_preservation")
                        if (
                            isinstance(pres, dict)
                            and isinstance(pres.get("source"), str)
                            and pres["source"]
                            and (pres["source"] in purged_source_rels or not updated_pages)
                            and pres["source"] not in remaining_source_rels
                        ):
                            purged_source_rels.add(pres["source"])
                            pres["source"] = None
                        snapshot_files.publish(
                            manifest_path,
                            json.dumps(manifest_data, ensure_ascii=False, indent=2).encode("utf-8"),
                        )

                if local_path and source_dir:
                    target_html = (source_dir / local_path).resolve()
                    if target_html.is_relative_to(source_dir) and target_html.is_file():
                        try:
                            candidate_assets |= self._extract_asset_refs(target_html.read_text(encoding="utf-8", errors="ignore"))
                        except OSError:
                            pass

                # Atomically delete all DB records for this chapter (preserving vocabulary with cleared jump refs).
                conn.execute(
                    "DELETE FROM review_schedules WHERE item_type='cloze' AND item_id IN (SELECT id FROM notes WHERE source_id=? AND page_id=?)",
                    (source_id, page_id),
                )
                conn.execute(
                    "DELETE FROM review_schedules WHERE item_type='chapter' AND item_id=?",
                    (f"{source_id}:{page_id}",),
                )
                conn.execute(
                    "UPDATE vocabulary SET source_id=NULL, page_id=NULL WHERE source_id=? AND page_id=?",
                    (source_id, page_id),
                )
                conn.execute("DELETE FROM chapter_edits WHERE source_id=? AND id=?", (source_id, page_id))
                conn.execute("DELETE FROM chapter_edit_history WHERE source_id=? AND page_id=?", (source_id, page_id))
                conn.execute("DELETE FROM notes WHERE source_id=? AND page_id=?", (source_id, page_id))
                conn.execute("DELETE FROM reading_states WHERE source_id=? AND page_id=?", (source_id, page_id))
                conn.execute("DELETE FROM imported_pages WHERE source_id=? AND id=?", (source_id, page_id))
                conn.execute("DELETE FROM page_versions WHERE source_id=? AND page_id=?", (source_id, page_id))

                if candidate_assets and source_dir:
                    from .media_gc import _resolve_folder, _scan_text_refs

                    still_referenced: set[str] = set()
                    scanned_paths: set[str] = set()
                    ref_media: set[str] = set()
                    ref_assets_full: set[str] = set()
                    target_folders = {source_id, source_dir.name}

                    for r in conn.execute(
                        "SELECT local_path, asset_refs FROM imported_pages WHERE source_id=?",
                        (source_id,),
                    ):
                        lp = r["local_path"]
                        if r["asset_refs"]:
                            try:
                                refs = json.loads(r["asset_refs"])
                                if isinstance(refs, list):
                                    for ref in refs:
                                        if isinstance(ref, str):
                                            norm = ref.strip()
                                            while norm.startswith(("../", "./", "/")):
                                                if norm.startswith("../"):
                                                    norm = norm[3:]
                                                elif norm.startswith("./"):
                                                    norm = norm[2:]
                                                else:
                                                    norm = norm[1:]
                                            if norm.startswith("assets/"):
                                                still_referenced.add(norm)
                                    if lp:
                                        scanned_paths.add(lp)
                                    continue
                            except ValueError:
                                pass
                        if lp and lp not in scanned_paths:
                            scanned_paths.add(lp)
                            p = (source_dir / lp).resolve()
                            if p.is_relative_to(source_dir) and p.is_file():
                                try:
                                    still_referenced |= self._extract_asset_refs(p.read_text(encoding="utf-8", errors="ignore"))
                                except OSError:
                                    pass
                    for r in conn.execute(
                        "SELECT source_id, body FROM chapter_edits WHERE body IS NOT NULL",
                    ):
                        folder = _resolve_folder(self.root, r["source_id"])
                        _scan_text_refs(r["body"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets_full)
                    for r in conn.execute(
                        "SELECT source_id, body FROM chapter_edit_history WHERE body IS NOT NULL",
                    ):
                        folder = _resolve_folder(self.root, r["source_id"])
                        _scan_text_refs(r["body"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets_full)
                    for r in conn.execute(
                        "SELECT source_id, quote, content FROM notes",
                    ):
                        folder = _resolve_folder(self.root, r["source_id"])
                        _scan_text_refs(r["quote"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets_full)
                        _scan_text_refs(r["content"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets_full)
                    for r in conn.execute(
                        "SELECT source_id, note, plan_json FROM reading_states "
                        "WHERE note != '' OR (plan_json IS NOT NULL AND plan_json != '' AND plan_json != '[]')",
                    ):
                        folder = _resolve_folder(self.root, r["source_id"])
                        _scan_text_refs(r["note"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets_full)
                        _scan_text_refs(r["plan_json"], default_folder=folder, ref_media=ref_media, ref_assets=ref_assets_full)
                    for full_ref in ref_assets_full:
                        sid_part, sep, asset_part = full_ref.partition("/")
                        if sep and sid_part in target_folders and asset_part.startswith("assets/"):
                            still_referenced.add(asset_part)
                    for item in manifest_pages:
                        lp = item.get("local_path") or item.get("localPath")
                        if lp and lp not in scanned_paths:
                            scanned_paths.add(lp)
                            p = (source_dir / lp).resolve()
                            if p.is_relative_to(source_dir) and p.is_file():
                                try:
                                    still_referenced |= self._extract_asset_refs(p.read_text(encoding="utf-8", errors="ignore"))
                                except OSError:
                                    pass

                    orphan_assets = candidate_assets - still_referenced
                    for rel_asset in orphan_assets:
                        conn.execute(
                            "DELETE FROM imported_assets WHERE source_id=? AND local_path=?",
                            (source_id, rel_asset),
                        )

            freed_bytes = 0
            if source_dir and source_dir.is_dir():
                if local_path:
                    target_file = (source_dir / local_path).resolve()
                    if target_file.is_relative_to(source_dir) and target_file.is_file():
                        try:
                            freed_bytes += target_file.stat().st_size
                            target_file.unlink(missing_ok=True)
                        except OSError:
                            pass
                versions_root = (source_dir / "versions").resolve()
                version_dir = (versions_root / page_id).resolve()
                if version_dir.parent == versions_root and version_dir.is_dir():
                    freed_bytes += dir_size(version_dir)
                    shutil.rmtree(version_dir, ignore_errors=True)
                orig_source_root = (source_dir / "source").resolve()
                if orig_source_root.is_dir():
                    source_candidates: list[Path] = [
                        orig_source_root / f"{page_id}.html",
                        orig_source_root / f"{page_id}.htm",
                    ]
                    for rel_src in purged_source_rels - remaining_source_rels:
                        clean_rel = rel_src.lstrip("/")
                        if clean_rel and "\\" not in clean_rel and ".." not in clean_rel.split("/"):
                            cand = (source_dir / clean_rel) if clean_rel.startswith("source/") else (orig_source_root / clean_rel)
                            source_candidates.append(cand)
                    seen_src_files: set[Path] = set()
                    for cand in source_candidates:
                        try:
                            resolved_src = cand.resolve()
                        except OSError:
                            continue
                        if resolved_src in seen_src_files or not resolved_src.is_relative_to(orig_source_root):
                            continue
                        seen_src_files.add(resolved_src)
                        if resolved_src.is_file():
                            try:
                                freed_bytes += resolved_src.stat().st_size
                                resolved_src.unlink(missing_ok=True)
                                self._prefer_original_cache.pop(str(resolved_src), None)
                            except OSError:
                                pass
                assets_root = (source_dir / "assets").resolve()
                for rel_asset in orphan_assets:
                    asset_file = (source_dir / rel_asset).resolve()
                    if asset_file.is_relative_to(assets_root) and asset_file.is_file():
                        try:
                            freed_bytes += asset_file.stat().st_size
                            asset_file.unlink(missing_ok=True)
                        except OSError:
                            pass

            invalidate_source_frameworks_cache(source_id)
            self.store._notify_search("delete_chapter", source_id, page_id)
            return {"id": page_id, "sourceId": source_id, "freedBytes": freed_bytes}

    def _cleanup_unreferenced_assets(self, conn, source_id: str, folder: str, candidate_rels: set[str]) -> list[str]:
        """Remove asset files in ``candidate_rels`` if no chapter/edit/history/snapshot still references them."""
        if not candidate_rels:
            return []
        source_dir = (self.root / folder).resolve()
        assets_root = (source_dir / "assets").resolve()
        still_referenced: set[str] = set()

        for row in conn.execute("SELECT body FROM chapter_edits WHERE source_id=? AND body IS NOT NULL", (source_id,)):
            still_referenced |= self._extract_asset_refs(row["body"])
        try:
            for row in conn.execute("SELECT body FROM chapter_edit_history WHERE source_id=? AND body IS NOT NULL", (source_id,)):
                still_referenced |= self._extract_asset_refs(row["body"])
        except Exception:
            pass
        for row in conn.execute("SELECT asset_refs FROM imported_pages WHERE source_id=? AND asset_refs IS NOT NULL", (source_id,)):
            try:
                refs = json.loads(row["asset_refs"])
            except ValueError:
                continue
            if isinstance(refs, list):
                for item in refs:
                    if isinstance(item, str):
                        cleaned = unquote(item).lstrip("/")
                        while cleaned.startswith(("../", "./")):
                            cleaned = cleaned[3:] if cleaned.startswith("../") else cleaned[2:]
                        if cleaned.startswith("assets/"):
                            still_referenced.add(cleaned)
        if source_dir.is_dir():
            for html_file in source_dir.rglob("*.html"):
                try:
                    if html_file.is_relative_to(assets_root):
                        continue
                    still_referenced |= self._extract_asset_refs(html_file.read_text(encoding="utf-8", errors="ignore"))
                except OSError:
                    pass

        removed: list[str] = []
        for rel in sorted(candidate_rels - still_referenced):
            if not rel.startswith("assets/"):
                continue
            target = (source_dir / rel).resolve()
            if target.is_relative_to(assets_root) and target.is_file():
                try:
                    target.unlink(missing_ok=True)
                except OSError:
                    pass
            removed.append(rel)
        if removed:
            for rel in removed:
                conn.execute("DELETE FROM imported_assets WHERE source_id=? AND local_path=?", (source_id, rel))
        return removed

    def _update_imported_asset_refs(
        self,
        conn,
        source_id: str,
        page_id: str,
        *,
        add_rels: list[str] = (),
        remove_rels: list[str] = (),
    ) -> None:
        row = conn.execute(
            "SELECT asset_refs FROM imported_pages WHERE source_id=? AND id=?",
            (source_id, page_id),
        ).fetchone()
        if not row:
            return
        try:
            refs = json.loads(row["asset_refs"]) if row["asset_refs"] else []
        except ValueError:
            refs = []
        if not isinstance(refs, list):
            refs = []
        remove_set = set(remove_rels)
        next_refs = [r for r in refs if isinstance(r, str) and r not in remove_set]
        for rel in add_rels:
            if rel and rel not in next_refs:
                next_refs.append(rel)
        conn.execute(
            "UPDATE imported_pages SET asset_refs=? WHERE source_id=? AND id=?",
            (json.dumps(next_refs, ensure_ascii=False), source_id, page_id),
        )

    def set_chapter_subtitles(
        self,
        source_id: str,
        page_id: str,
        *,
        content: str | bytes,
        filename: str = "subtitles.srt",
        label: str = "",
        srclang: str = "zh",
    ) -> dict:
        """Import and attach a normalized .vtt subtitle track to a video chapter."""
        import hashlib
        from .snapshot_files import publish
        from .subtitles import cues_to_vtt, inject_subtitle_track, parse_subtitle_content
        from .trash import validate_safe_id

        validate_safe_id(source_id, "资料源 ID")
        validate_safe_id(page_id, "章节 ID")

        cues = parse_subtitle_content(content, filename)
        if not cues:
            raise ValueError("未能从字幕文件中解析出有效的时间轴字幕，请确认文件为有效的 .srt 或 .vtt 格式")

        vtt_text = cues_to_vtt(cues)
        vtt_bytes = vtt_text.encode("utf-8")
        checksum = hashlib.sha256(vtt_bytes).hexdigest()
        asset_rel = f"assets/sub-{checksum[:16]}.vtt"
        resolved_label = (label or "").strip() or Path(filename or "字幕").stem or "字幕"
        resolved_lang = (srclang or "zh").strip() or "zh"

        with self.store.lock, self.store.db() as conn:
            if not self.store.get_source(source_id) or self.store.is_archived(source_id):
                raise LookupError("资料源不存在或已移入回收站")
            pages = self.catalog(source_id, conn)
            page = pages.get(page_id)
            if not page or page.get("deleted"):
                raise LookupError("章节不存在")

            folder = page.get("snapshotFolder") or source_id
            source_dir = (self.root / folder).resolve()

            edit_row = conn.execute(
                "SELECT body, revision FROM chapter_edits WHERE source_id=? AND id=? AND deleted=0",
                (source_id, page_id),
            ).fetchone()
            use_edit_body = bool(edit_row and edit_row["body"] is not None)
            if use_edit_body:
                raw_html = str(edit_row["body"])
                track_src = f"/content/{folder}/{asset_rel}"
            else:
                raw_html = self._read_imported_html(source_id, page)
                if not raw_html:
                    raise LookupError("章节内容不存在")
                local_path = str(page.get("localPath") or "")
                depth = max(0, len(Path(local_path).parts) - 1)
                prefix = "../" * depth
                track_src = f"{prefix}{asset_rel}" if prefix else asset_rel

            updated_html, replaced_rels = inject_subtitle_track(
                raw_html,
                track_src,
                srclang=resolved_lang,
                label=resolved_label,
                replace_existing=True,
            )

            # Write .vtt file into <folder>/assets/
            dest_vtt = (source_dir / asset_rel).resolve()
            if not dest_vtt.is_relative_to((source_dir / "assets").resolve()):
                raise ValueError("无效的字幕保存路径")
            publish(dest_vtt, vtt_bytes)

            if use_edit_body:
                next_rev = int(edit_row["revision"] or 1) + 1
                conn.execute(
                    "UPDATE chapter_edits SET body=?, revision=? WHERE source_id=? AND id=?",
                    (updated_html, next_rev, source_id, page_id),
                )
            else:
                local_path = str(page.get("localPath") or "")
                target_html = (source_dir / local_path).resolve()
                if not target_html.is_relative_to(source_dir):
                    raise ValueError("无效的章节快照路径")
                publish(target_html, updated_html.encode("utf-8"))

            self._update_imported_asset_refs(
                conn,
                source_id,
                page_id,
                add_rels=[asset_rel],
                remove_rels=[r for r in replaced_rels if r != asset_rel],
            )
            conn.execute(
                """INSERT INTO imported_assets(id,task_id,source_id,original_url,local_path,content_type,size,checksum,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(source_id,id) DO UPDATE SET
                     local_path=excluded.local_path, content_type=excluded.content_type,
                     size=excluded.size, checksum=excluded.checksum, updated_at=excluded.updated_at""",
                (f"sub-{checksum[:16]}", "manual-subtitle", source_id, asset_rel, asset_rel, "text/vtt", len(vtt_bytes), checksum, utc_now()),
            )
            self._cleanup_unreferenced_assets(conn, source_id, folder, {r for r in replaced_rels if r != asset_rel})

        self.store._notify_search("sync_chapter", source_id, page_id)
        return {
            "track": {
                "src": f"/content/{folder}/{asset_rel}",
                "relPath": asset_rel,
                "srclang": resolved_lang,
                "label": resolved_label,
                "default": True,
            },
            "cues": cues,
            "cueCount": len(cues),
        }

    def clear_chapter_subtitles(self, source_id: str, page_id: str) -> dict:
        """Remove subtitle tracks from a chapter and clean up unreferenced .vtt assets."""
        from .snapshot_files import publish
        from .subtitles import remove_subtitle_tracks
        from .trash import validate_safe_id

        validate_safe_id(source_id, "资料源 ID")
        validate_safe_id(page_id, "章节 ID")

        with self.store.lock, self.store.db() as conn:
            if not self.store.get_source(source_id) or self.store.is_archived(source_id):
                raise LookupError("资料源不存在或已移入回收站")
            pages = self.catalog(source_id, conn)
            page = pages.get(page_id)
            if not page or page.get("deleted"):
                raise LookupError("章节不存在")

            folder = page.get("snapshotFolder") or source_id
            source_dir = (self.root / folder).resolve()

            edit_row = conn.execute(
                "SELECT body, revision FROM chapter_edits WHERE source_id=? AND id=? AND deleted=0",
                (source_id, page_id),
            ).fetchone()
            use_edit_body = bool(edit_row and edit_row["body"] is not None)
            if use_edit_body:
                raw_html = str(edit_row["body"])
            else:
                raw_html = self._read_imported_html(source_id, page)
                if not raw_html:
                    raise LookupError("章节内容不存在")

            updated_html, removed_rels = remove_subtitle_tracks(raw_html)
            if use_edit_body:
                next_rev = int(edit_row["revision"] or 1) + 1
                conn.execute(
                    "UPDATE chapter_edits SET body=?, revision=? WHERE source_id=? AND id=?",
                    (updated_html, next_rev, source_id, page_id),
                )
            else:
                local_path = str(page.get("localPath") or "")
                target_html = (source_dir / local_path).resolve()
                if not target_html.is_relative_to(source_dir):
                    raise ValueError("无效的章节快照路径")
                publish(target_html, updated_html.encode("utf-8"))

            self._update_imported_asset_refs(conn, source_id, page_id, remove_rels=removed_rels)
            cleaned_files = self._cleanup_unreferenced_assets(conn, source_id, folder, set(removed_rels))

        self.store._notify_search("sync_chapter", source_id, page_id)
        return {
            "removed": True,
            "removedTracks": removed_rels,
            "cleanedAssets": cleaned_files,
        }
