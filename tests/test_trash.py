import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from server.chapters import Chapters
from server.import_queue import ImportQueue
from server.models import ImportProgress, SourceConfig
from server.task_store import TaskStore, utc_now
from server.trash import empty_trash, list_source_trash, purge_expired_trash


class TrashManagementTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.data_dir = self.base / "data"
        self.content_root = self.base / "content"
        self.content_root.mkdir(parents=True, exist_ok=True)
        self.store = TaskStore(self.data_dir / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.content_root)
        self.imports = ImportQueue(self.store, self.content_root, workers=1)

    def tearDown(self):
        self.tmp.cleanup()

    def test_purge_source_clears_db_content_and_managed_profile_but_keeps_external_profile(self):
        external_profile = self.base / "external-user-profile"
        external_profile.mkdir(parents=True)
        ext_marker = external_profile / "Cookies"
        ext_marker.write_text("user-session")

        src = SourceConfig(
            "source-purge-1",
            "待清理资料",
            "https://example.org",
            browserProfile=str(external_profile),
        )
        self.store.save_source(src)

        # Populate content dir and managed browser-profiles dir
        src_dir = self.content_root / src.id
        (src_dir / "pages").mkdir(parents=True)
        (src_dir / "pages" / "p1.html").write_text("<main>hello world</main>")
        managed_profile = self.data_dir / "browser-profiles" / src.id
        managed_profile.mkdir(parents=True)
        (managed_profile / "state.bin").write_bytes(b"x" * 2048)

        # Populate DB tables + ImportQueue history
        task = ImportProgress("task-p1", source_id=src.id, status="succeeded", progress=100)
        self.store.save(task)
        self.imports.recover()
        self.store.add_diagnostic(task.task_id, "info", "done", "ok")
        self.store.save_page(
            task.task_id,
            src.id,
            {
                "id": "p1",
                "title": "P1",
                "slug": "p1",
                "page_type": "article",
                "original_url": "https://example.org/p1",
                "local_path": "pages/p1.html",
                "checksum": "abc",
            },
        )
        self.store.save_asset(
            task.task_id,
            src.id,
            {
                "id": "a1",
                "original_url": "https://example.org/a1.png",
                "local_path": "assets/a1.png",
                "size": 100,
                "checksum": "c1",
            },
        )
        self.chapters.change(src.id, None, "create", {"title": "自定义", "body": "内容"})
        self.chapters.reading_state(src.id, "p1", {"progress": 50, "note": "note"})
        self.store.save_note(
            {
                "id": "n1",
                "source_id": src.id,
                "page_id": "p1",
                "page_title": "P1",
                "quote": "q",
                "content": "c",
                "created_at": utc_now(),
                "updated_at": utc_now(),
            }
        )

        # Cannot purge while active
        with self.assertRaises(ValueError):
            self.imports.purge_source(src.id)

        # Archive and inspect trash metadata
        self.imports.archive_source(src.id)
        trash_list = list_source_trash(self.store, self.content_root, self.data_dir)
        entry = next(item for item in trash_list if item["id"] == src.id)
        self.assertTrue(entry.get("archivedAt"))
        self.assertGreater(entry["diskBytes"], 2048)
        self.assertEqual(entry["retentionDays"], 30)

        # Purge source
        result = self.imports.purge_source(src.id)
        self.assertEqual(result["id"], src.id)
        self.assertGreater(result["freedBytes"], 2048)

        # Disk assertions
        self.assertFalse(src_dir.exists())
        self.assertFalse(managed_profile.exists())
        self.assertTrue(ext_marker.is_file(), "External custom browserProfile must never be deleted")

        # DB & ImportQueue history assertions
        self.assertIsNone(self.store.get_source(src.id))
        with self.assertRaises(LookupError):
            self.imports.get(task.task_id)
        with self.store.db() as conn:
            for table, col in (
                ("import_tasks", "source_id"),
                ("chapter_edits", "source_id"),
                ("notes", "source_id"),
                ("reading_states", "source_id"),
                ("imported_pages", "source_id"),
                ("page_versions", "source_id"),
                ("imported_assets", "source_id"),
            ):
                count = conn.execute(f"SELECT count(*) FROM {table} WHERE {col}=?", (src.id,)).fetchone()[0]
                self.assertEqual(count, 0, f"{table} should be empty for purged source")
            diag_count = conn.execute("SELECT count(*) FROM diagnostics WHERE task_id=?", (task.task_id,)).fetchone()[0]
            self.assertEqual(diag_count, 0)

        # Path traversal & reserved dir rejected
        for bad_id in ("_media", "..", "../escape", "a/b"):
            with self.assertRaises(ValueError):
                self.imports.purge_source(bad_id)

    def test_purge_chapter_prevents_manifest_resurrection_and_preserves_shared_assets(self):
        src = SourceConfig("source-ch-1", "章节测试", "https://example.org")
        self.store.save_source(src)

        src_dir = self.content_root / src.id
        (src_dir / "pages").mkdir(parents=True)
        (src_dir / "versions" / "p1").mkdir(parents=True)
        (src_dir / "assets").mkdir(parents=True)

        shared_img = src_dir / "assets" / "shared.png"
        orphan_img = src_dir / "assets" / "orphan.png"
        shared_img.write_bytes(b"shared-image-bytes")
        orphan_img.write_bytes(b"orphan-image-bytes")

        (src_dir / "pages" / "p1.html").write_text(
            '<main><img src="../assets/shared.png"><img src="../assets/orphan.png"></main>'
        )
        (src_dir / "pages" / "p2.html").write_text('<main><img src="../assets/shared.png"></main>')
        (src_dir / "versions" / "p1" / "v1.html").write_text("<main>old</main>")

        manifest_path = src_dir / "manifest.json"
        manifest_path.write_text(
            json.dumps(
                {
                    "pages": [
                        {"id": "p1", "title": "父章节", "local_path": "pages/p1.html"},
                        {"id": "p2", "title": "子章节", "parent_id": "p1", "local_path": "pages/p2.html"},
                    ]
                }
            )
        )

        self.store.save_page(
            "t1",
            src.id,
            {
                "id": "p1",
                "title": "父章节",
                "slug": "p1",
                "page_type": "article",
                "original_url": "https://example.org/p1",
                "local_path": "pages/p1.html",
                "checksum": "k1",
            },
            asset_refs=["assets/shared.png", "assets/orphan.png"],
        )
        self.store.save_page(
            "t1",
            src.id,
            {
                "id": "p2",
                "parent_id": "p1",
                "title": "子章节",
                "slug": "p2",
                "page_type": "article",
                "original_url": "https://example.org/p2",
                "local_path": "pages/p2.html",
                "checksum": "k2",
            },
            asset_refs=["assets/shared.png"],
        )
        self.store.save_assets(
            "t1",
            src.id,
            [
                {"id": "a-shared", "original_url": "https://example.org/s.png", "local_path": "assets/shared.png", "size": 18, "checksum": "cs"},
                {"id": "a-orphan", "original_url": "https://example.org/o.png", "local_path": "assets/orphan.png", "size": 18, "checksum": "co"},
            ],
        )

        # Cannot purge active chapter
        with self.assertRaises(LookupError):
            self.chapters.purge(src.id, "p1")

        # Soft delete p1
        self.chapters.change(src.id, "p1", "delete", {})
        listing = self.chapters.list(src.id)
        self.assertEqual(len(listing["trash"]), 1)
        self.assertTrue(listing["trash"][0].get("deletedAt"))

        # Purge p1
        res = self.chapters.purge(src.id, "p1")
        self.assertEqual(res["id"], "p1")
        self.assertGreater(res["freedBytes"], 0)

        # Reload catalog: p1 must NOT resurrect from manifest.json, and p2's parentId must be promoted to None
        reloaded = self.chapters.list(src.id)
        self.assertEqual([p["id"] for p in reloaded["pages"]], ["p2"])
        self.assertIsNone(reloaded["pages"][0]["parentId"])
        self.assertEqual(reloaded["trash"], [])

        # Manifest file updated atomically
        manifest_pages = json.loads(manifest_path.read_text())["pages"]
        self.assertEqual([p["id"] for p in manifest_pages], ["p2"])
        self.assertIsNone(manifest_pages[0].get("parent_id"))

        # Disk checks: p1 html, versions/p1, and orphan.png removed; shared.png preserved!
        self.assertFalse((src_dir / "pages" / "p1.html").exists())
        self.assertFalse((src_dir / "versions" / "p1").exists())
        self.assertFalse(orphan_img.exists())
        self.assertTrue(shared_img.is_file(), "Shared image referenced by active chapter must NOT be deleted")

    def test_empty_trash_clears_archived_sources_and_current_source_chapters_only(self):
        s_arch = SourceConfig("s-arch", "已归档", "https://example.org/a")
        s_curr = SourceConfig("s-curr", "当前源", "https://example.org/c")
        s_other = SourceConfig("s-other", "其他源", "https://example.org/o")
        for s in (s_arch, s_curr, s_other):
            self.store.save_source(s)

        self.imports.archive_source(s_arch.id)
        ch_curr = self.chapters.change(s_curr.id, None, "create", {"title": "当前删章", "body": "a"})["id"]
        self.chapters.change(s_curr.id, ch_curr, "delete", {})
        ch_other = self.chapters.change(s_other.id, None, "create", {"title": "其他删章", "body": "b"})["id"]
        self.chapters.change(s_other.id, ch_other, "delete", {})

        res = empty_trash(self.store, self.chapters, self.imports, source_id=s_curr.id)
        self.assertEqual(res["purgedSources"], 1)
        self.assertEqual(res["purgedChapters"], 1)
        self.assertEqual(res["skipped"], [])
        self.assertIsNone(self.store.get_source(s_arch.id))
        self.assertEqual(self.chapters.list(s_curr.id)["trash"], [])
        # Other active source's deleted chapter remains untouched
        self.assertEqual(len(self.chapters.list(s_other.id)["trash"]), 1)

    def test_auto_purge_30_day_expiry_and_legacy_grace_period(self):
        # Simulate a legacy DB without archived_at / deleted_at columns
        legacy_db = self.base / "legacy.sqlite"
        with sqlite3.connect(legacy_db) as conn:
            conn.executescript(
                """
                CREATE TABLE sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE chapter_edits (source_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, parent_id TEXT, body TEXT, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source_id, id));
                """
            )
            old_ts = (datetime.now(timezone.utc) - timedelta(days=90)).isoformat()
            conn.execute(
                "INSERT INTO sources(id, payload, created_at, updated_at, archived) VALUES(?,?,?,?,1)",
                ("legacy-arch", json.dumps(SourceConfig("legacy-arch", "历史归档", "https://e.org").as_dict()), old_ts, old_ts),
            )
            conn.execute(
                "INSERT INTO sources(id, payload, created_at, updated_at, archived) VALUES(?,?,?,?,0)",
                ("legacy-active", json.dumps(SourceConfig("legacy-active", "历史活跃", "https://e.org").as_dict()), old_ts, old_ts),
            )
            conn.execute(
                "INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted) VALUES(?,?,?,?,?,1)",
                ("legacy-active", "legacy-ch", "历史已删章节", None, "正文"),
            )

        store = TaskStore(legacy_db)
        chapters = Chapters(store, self.content_root)
        imports = ImportQueue(store, self.content_root, workers=1)

        # Immediately running auto-purge must NOT delete legacy items because migration backfilled them with now()
        res_now = purge_expired_trash(store, chapters, imports, retention_days=30)
        self.assertEqual(res_now["purgedSources"], 0)
        self.assertEqual(res_now["purgedChapters"], 0)
        self.assertIsNotNone(store.get_source("legacy-arch"))
        self.assertEqual(len(chapters.list("legacy-active")["trash"]), 1)

        # Backdate archived_at and deleted_at to 31 days ago -> auto-purge cleans both and writes diagnostic
        expired_ts = (datetime.now(timezone.utc) - timedelta(days=31)).isoformat()
        with store.db() as conn:
            conn.execute("UPDATE sources SET archived_at=? WHERE id=?", (expired_ts, "legacy-arch"))
            conn.execute("UPDATE chapter_edits SET deleted_at=? WHERE source_id=? AND id=?", (expired_ts, "legacy-active", "legacy-ch"))

        res_expired = purge_expired_trash(store, chapters, imports, retention_days=30)
        self.assertEqual(res_expired["purgedSources"], 1)
        self.assertEqual(res_expired["purgedChapters"], 1)
        self.assertIsNone(store.get_source("legacy-arch"))
        self.assertEqual(chapters.list("legacy-active")["trash"], [])
        diags = store.list_diagnostics()
        self.assertTrue(any(d["code"] == "trash_auto_purge" for d in diags))

    def test_d2l_zh_purge_does_not_resurrect_on_restart_and_preserves_bundled_d2l_dir(self):
        bundled_d2l = self.content_root / "d2l"
        bundled_d2l.mkdir(parents=True)
        (bundled_d2l / "manifest.json").write_text('{"pages": []}')
        custom_d2l = self.content_root / "d2l-zh"
        custom_d2l.mkdir(parents=True)
        (custom_d2l / "manifest.json").write_text('{"pages": []}')

        self.imports.archive_source("d2l-zh")
        self.imports.purge_source("d2l-zh")

        self.assertFalse(custom_d2l.exists())
        self.assertTrue((bundled_d2l / "manifest.json").is_file(), "Bundled public/content/d2l/ must not be deleted")

        # Reopen store (simulating server restart): d2l-zh must NOT reappear
        reopened = TaskStore(self.store.path)
        self.assertIsNone(reopened.get_source("d2l-zh"))
        self.assertEqual(reopened.list_sources(archived=False), [])
        self.assertEqual(reopened.list_sources(archived=True), [])

    def test_purge_chapter_preserves_assets_referenced_by_plan_notes_and_history(self):
        src_id = "shared-assets-book"
        self.imports.save_source(SourceConfig(src_id, "共用图片测试", ""), edit=False)
        assets_dir = self.content_root / src_id / "assets"
        assets_dir.mkdir(parents=True, exist_ok=True)
        for name in ("plan_img.png", "note_img.png", "hist_img.png", "orphan.png"):
            (assets_dir / name).write_bytes(b"\x89PNG\r\n\x1a\n" + name.encode("utf-8"))

        # Chapter 1 references all 4 assets in its body
        p1 = self.chapters.change(
            src_id,
            None,
            "create",
            {
                "title": "将被彻底删除的章节",
                "body": (
                    f'<p><img src="/content/{src_id}/assets/plan_img.png">'
                    f'<img src="/content/{src_id}/assets/note_img.png">'
                    f'<img src="/content/{src_id}/assets/hist_img.png">'
                    f'<img src="/content/{src_id}/assets/orphan.png"></p>'
                ),
            },
        )["id"]

        # Chapter 2 initially references hist_img.png, then edits it away (leaving it ONLY in history)
        p2 = self.chapters.change(
            src_id,
            None,
            "create",
            {
                "title": "保留章节",
                "body": f'<p><img src="/content/{src_id}/assets/hist_img.png"></p>',
            },
        )["id"]
        self.chapters.change(src_id, p2, "update", {"title": "保留章节", "body": "<p>已移除旧图</p>"})

        # Chapter 2 learning plan references plan_img.png
        self.chapters.reading_state(
            src_id,
            p2,
            {
                "plan": [
                    {
                        "id": "plan-1",
                        "title": "核对实验图",
                        "priority": "core",
                        "done": False,
                        "evidence": [{"kind": "image", "url": f"/content/{src_id}/assets/plan_img.png"}],
                    }
                ]
            },
        )
        # Chapter 2 annotation note references note_img.png
        self.store.save_note(
            {
                "id": "note-shared-img",
                "source_id": src_id,
                "page_id": p2,
                "page_title": "保留章节",
                "quote": "关键图",
                "content": f"![引用](/content/{src_id}/assets/note_img.png)",
            }
        )

        # Soft-delete and purge Chapter 1
        self.chapters.change(src_id, p1, "delete", {})
        self.chapters.purge(src_id, p1)

        # Assets still referenced by p2's plan, note, or edit history MUST survive; orphan MUST be removed
        self.assertTrue((assets_dir / "plan_img.png").is_file())
        self.assertTrue((assets_dir / "note_img.png").is_file())
        self.assertTrue((assets_dir / "hist_img.png").is_file())
        self.assertFalse((assets_dir / "orphan.png").exists())


if __name__ == "__main__":
    unittest.main()
