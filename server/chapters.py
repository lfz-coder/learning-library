"""Personal edits overlay published manifests so another import preserves the user's work."""
import json
import uuid
from pathlib import Path

from .task_store import TaskStore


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
        for row in conn.execute("""SELECT id,title,parent_id,deleted,revision,sort_order,body IS NOT NULL AS edited
                                   FROM chapter_edits WHERE source_id=? ORDER BY rowid""", (source_id,)):
            page = pages.setdefault(row["id"], dict(id=row["id"], order=len(pages), sourceId=source_id,
                                                    slug="", originalUrl="", pageType="article"))
            page.update(revision=row["revision"], title=row["title"], parentId=row["parent_id"], edited=bool(row["edited"]), deleted=bool(row["deleted"]))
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
                self.require_visible(source_id,page_id)
                if not changes or changes.keys() - {"note","progress"}:
                    raise ValueError("无效的阅读记录")
                if "note" in changes and not isinstance(changes["note"], str):
                    raise ValueError("笔记应为文本")
                if "progress" in changes and (type(changes["progress"]) is not int or not 0 <= changes["progress"] <= 100):
                    raise ValueError("进度应介于 0 和 100 之间")
                conn.execute("INSERT OR IGNORE INTO reading_states(source_id,page_id) VALUES(?,?)",(source_id,page_id))
                for key,value in changes.items():
                    conn.execute(f"UPDATE reading_states SET {key}=? WHERE source_id=? AND page_id=?", (value,source_id,page_id))
            row = conn.execute("SELECT note,progress FROM reading_states WHERE source_id=? AND page_id=?",(source_id,page_id)).fetchone()
            return {"state":dict(row) if row else None}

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
                conn.execute("UPDATE chapter_edits SET deleted=0,revision=revision+1 WHERE source_id=? AND id=?", (source_id,page_id))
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
            conn.execute("""INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,sort_order) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(source_id,id) DO UPDATE SET title=excluded.title,parent_id=excluded.parent_id,
                body=COALESCE(excluded.body,chapter_edits.body),deleted=excluded.deleted,
                sort_order=COALESCE(excluded.sort_order,chapter_edits.sort_order),revision=chapter_edits.revision+1""",
                (source_id,page_id,title.strip(),parent,body,int(action=="delete"),sort_order))
            return {"id":page_id}
