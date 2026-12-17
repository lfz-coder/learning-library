"""Personal edits overlay published manifests so another import preserves the user's work."""
import json
import re
import shutil
import uuid
from pathlib import Path
from urllib.parse import unquote

from . import snapshot_files
from .task_store import TaskStore, utc_now

_ASSET_REF_RE = re.compile(r"(?:\.\./|\./|/)?(assets/[^\s\"'<>()#?]+)")


class ChapterConflict(Exception):
    pass


class Chapters:
    def __init__(self, store: TaskStore, root: Path):
        self.store = store
        self.root = root

    def catalog(self, source_id, conn):
        folder = source_id
        manifest = self.root / folder / "manifest.json"
        if source_id == "d2l-zh" and not manifest.is_file():
            folder = "d2l"
            manifest = self.root / folder / "manifest.json"
        pages = {}
        if manifest.is_file():
            for order, item in enumerate(json.loads(manifest.read_text())["pages"]):
                pages[item["id"]] = dict(id=item["id"], title=item["title"], order=item.get("order", order),
                    sourceId=source_id, snapshotFolder=folder, parentId=item.get("parent_id", item.get("parentId")),
                    localPath=item.get("local_path", item.get("localPath")), slug=item.get("slug", ""),
                    originalUrl=item.get("original_url", item.get("originalUrl", "")),
                    pageType=item.get("page_type", item.get("pageType", "article")))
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
        for row in conn.execute("""SELECT id,title,parent_id,deleted,deleted_at,revision,sort_order,body IS NOT NULL AS edited
                                   FROM chapter_edits WHERE source_id=? ORDER BY rowid""", (source_id,)):
            page = pages.setdefault(row["id"], dict(id=row["id"], order=len(pages), sourceId=source_id,
                                                    slug="", originalUrl="", pageType="article"))
            page.update(revision=row["revision"], title=row["title"], parentId=row["parent_id"], edited=bool(row["edited"]), deleted=bool(row["deleted"]))
            if row["deleted"] and row["deleted_at"]:
                page["deletedAt"] = row["deleted_at"]
            else:
                page.pop("deletedAt", None)
            if row["sort_order"] is not None:
                page["order"] = row["sort_order"]
        return pages

    def list(self, source_id):
        with self.store.db() as conn:
            pages = self.catalog(source_id, conn)
        # Removing a folder promotes its children; restoring it restores the original tree.
        visible, trash = [], []
        for page in pages.values():
            if page.get("deleted"):
                trash.append(page)
                continue
            parent = page["parentId"]
            seen = {page["id"]}
            while parent in pages and pages[parent].get("deleted") and parent not in seen:
                seen.add(parent)
                parent = pages[parent]["parentId"]
            visible.append({**page, "parentId": parent if parent in pages and parent not in seen else None})
        visible.sort(key=lambda item: (float(item.get("order", 0)), item["id"]))
        return {"pages": visible, "trash": trash}

    def require_visible(self, source_id, page_id):
        if not self.store.get_source(source_id) or self.store.is_archived(source_id):
            raise ChapterConflict("资料源已删除，请先恢复资料源")
        with self.store.db() as conn:
            row = conn.execute("SELECT deleted FROM chapter_edits WHERE source_id=? AND id=?",(source_id,page_id)).fetchone()
            if row and row[0]:
                raise ChapterConflict("章节已删除，请先恢复章节")

    def reading_state(self, source_id, page_id, changes=None):
        with self.store.lock, self.store.db() as conn:
            if changes is not None:
                self.require_visible(source_id, page_id)
                if not changes or changes.keys() - {"note", "progress", "bookmarked", "review_flag"}:
                    raise ValueError("无效的阅读记录")
                if "note" in changes and not isinstance(changes["note"], str):
                    raise ValueError("笔记应为文本")
                if "progress" in changes and (type(changes["progress"]) is not int or not 0 <= changes["progress"] <= 100):
                    raise ValueError("进度应介于 0 和 100 之间")
                for flag_key in ("bookmarked", "review_flag"):
                    if flag_key in changes and not isinstance(changes[flag_key], (bool, int)):
                        raise ValueError(f"{flag_key} 应为布尔值")
                conn.execute("INSERT OR IGNORE INTO reading_states(source_id,page_id) VALUES(?,?)", (source_id, page_id))
                for key, value in changes.items():
                    db_val = int(bool(value)) if key in ("bookmarked", "review_flag") else value
                    conn.execute(f"UPDATE reading_states SET {key}=? WHERE source_id=? AND page_id=?", (db_val, source_id, page_id))
            row = conn.execute(
                "SELECT note,progress,bookmarked,review_flag FROM reading_states WHERE source_id=? AND page_id=?",
                (source_id, page_id),
            ).fetchone()
            if not row:
                return {"state": None}
            return {
                "state": {
                    "note": row["note"],
                    "progress": row["progress"],
                    "bookmarked": bool(row["bookmarked"]),
                    "review_flag": bool(row["review_flag"]),
                }
            }

    def list_reading_states(self, source_id):
        with self.store.db() as conn:
            rows = conn.execute(
                "SELECT page_id, note, progress, bookmarked, review_flag FROM reading_states WHERE source_id=?",
                (source_id,),
            ).fetchall()
        return {
            "states": [
                {
                    "pageId": row["page_id"],
                    "note": row["note"],
                    "progress": row["progress"],
                    "bookmarked": bool(row["bookmarked"]),
                    "review_flag": bool(row["review_flag"]),
                }
                for row in rows
            ]
        }

    def body(self, source_id, page_id):
        with self.store.db() as conn:
            row = conn.execute("SELECT body FROM chapter_edits WHERE source_id=? AND id=? AND deleted=0",
                               (source_id,page_id)).fetchone()
        if not row or row[0] is None:
            raise LookupError("没有个人编辑的正文")
        return {"body":row[0]}

    def change(self, source_id, page_id, action, data):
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
                return {"id":page_id}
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
            sort_order = None
            after_id = data.get("afterId")
            if after_id and after_id in pages and after_id != page_id:
                anchor_order = float(pages[after_id].get("order", 0))
                sibling_orders = sorted(
                    float(p.get("order", 0))
                    for p in pages.values()
                    if not p.get("deleted") and p["id"] != page_id and p.get("parentId") == parent
                )
                following = [o for o in sibling_orders if o > anchor_order]
                sort_order = (anchor_order + following[0]) / 2.0 if following else anchor_order + 0.5
            deleted_flag = int(action == "delete")
            deleted_at = utc_now() if deleted_flag else None
            conn.execute("""INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,deleted_at,sort_order) VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(source_id,id) DO UPDATE SET title=excluded.title,parent_id=excluded.parent_id,
                body=COALESCE(excluded.body,chapter_edits.body),deleted=excluded.deleted,deleted_at=excluded.deleted_at,
                sort_order=COALESCE(excluded.sort_order,chapter_edits.sort_order),revision=chapter_edits.revision+1""",
                (source_id,page_id,title.strip(),parent,body,deleted_flag,deleted_at,sort_order))
            return {"id":page_id}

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
                                    if isinstance(ref, str) and ref.startswith("assets/"):
                                        candidate_assets.add(ref)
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
                            continue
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

                # Atomically delete all DB records for this chapter.
                conn.execute("DELETE FROM chapter_edits WHERE source_id=? AND id=?", (source_id, page_id))
                conn.execute("DELETE FROM notes WHERE source_id=? AND page_id=?", (source_id, page_id))
                conn.execute("DELETE FROM reading_states WHERE source_id=? AND page_id=?", (source_id, page_id))
                conn.execute("DELETE FROM imported_pages WHERE source_id=? AND id=?", (source_id, page_id))
                conn.execute("DELETE FROM page_versions WHERE source_id=? AND page_id=?", (source_id, page_id))

                if candidate_assets and source_dir:
                    still_referenced: set[str] = set()
                    scanned_paths: set[str] = set()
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
                                        if isinstance(ref, str) and ref.startswith("assets/"):
                                            still_referenced.add(ref)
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
                        "SELECT body FROM chapter_edits WHERE source_id=? AND body IS NOT NULL",
                        (source_id,),
                    ):
                        still_referenced |= self._extract_asset_refs(r["body"])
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
            return {"id": page_id, "sourceId": source_id, "freedBytes": freed_bytes}
