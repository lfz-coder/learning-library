"""Tests for Mainline 3 Module 3: Orphan media scanner & double-checked cleanup."""
from __future__ import annotations

import os
import tempfile
import time
import unittest
from pathlib import Path

from server.chapters import Chapters
from server.media_gc import clean_orphan_media, scan_orphan_media
from server.models import SourceConfig
from server.task_store import TaskStore


class MediaGcTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.data = Path(self.tmp.name) / "data"
        self.root.mkdir(parents=True)
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.store.save_source(SourceConfig("book-gc", "清理测试书", "", kind="book"))
        self.old_ts = time.time() - 3600  # 1 hour ago (past 10-min grace window)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _touch(self, rel: str, payload: bytes = b"1234567890", *, mtime: float | None = None) -> Path:
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(payload)
        ts = self.old_ts if mtime is None else mtime
        os.utime(p, (ts, ts))
        return p

    def test_protects_all_seven_reference_sources_and_guardrails(self) -> None:
        # 1. Active chapter reference (with query string & URL-encoded Chinese)
        self._touch("book-gc/assets/active.png")
        self._touch("book-gc/assets/中文图.png")
        ch = self.chapters.change(
            "book-gc",
            None,
            "create",
            {"title": "主章", "body": "<p><img src='/content/book-gc/assets/active.png?v=2'/><img src='assets/%E4%B8%AD%E6%96%87%E5%9B%BE.png'/></p>"},
        )
        pid = ch["id"]

        # 2. History snapshot reference: edit chapter to remove hist.png -> hist.png is ONLY in chapter_edit_history!
        self._touch("book-gc/assets/hist.png")
        self.chapters.change("book-gc", pid, "update", {"title": "主章", "body": "<p><img src='/content/book-gc/assets/hist.png'/></p>"})
        self.chapters.change(
            "book-gc",
            pid,
            "update",
            {"title": "主章", "body": "<p><img src='/content/book-gc/assets/active.png?v=2'/><img src='assets/%E4%B8%AD%E6%96%87%E5%9B%BE.png'/></p>"},
        )

        # 3. Soft-deleted trash chapter reference
        self._touch("book-gc/assets/trash_img.png")
        ch_del = self.chapters.change("book-gc", None, "create", {"title": "待删章", "body": "<p><img src='assets/trash_img.png'/></p>"})
        self.chapters.change("book-gc", ch_del["id"], "delete", {})

        # 4. Notes & reading_states reference (_media/)
        self._touch("_media/media-note.png")
        self._touch("_media/media-state.png")
        self.store.save_note({
            "id": "n1",
            "source_id": "book-gc",
            "page_id": pid,
            "page_title": "主章",
            "quote": "q",
            "content": "![](/content/_media/media-note.png)",
        })
        self.chapters.reading_state("book-gc", pid, {"note": "笔记附图 /content/_media/media-state.png"})

        # 5. Bundled d2l/ demo protection
        self._touch("d2l/assets/demo_unreferenced.png")

        # 6. Recent upload grace window protection (mtime = now)
        self._touch("book-gc/assets/recent_draft.png", mtime=time.time())

        # 7. Active import source protection
        self._touch("importing-src/assets/new_dl.png")

        # 8. Genuine orphans (old, completely unreferenced)
        self._touch("book-gc/assets/real_orphan.png", b"x" * 1024)
        self._touch("_media/media-orphan.png", b"y" * 512)
        self.store.save_media({
            "id": "media-orphan",
            "filename": "orphan.png",
            "content_type": "image/png",
            "local_path": "_media/media-orphan.png",
            "size": 512,
            "checksum": "deadbeef",
            "created_at": "2026-01-01T00:00:00Z",
        })

        scan = scan_orphan_media(self.store, self.root, active_import_source_ids={"importing-src"}, grace_seconds=600)
        found_paths = {f["relPath"] for g in scan["groups"] for f in g["files"]}

        self.assertEqual(found_paths, {"book-gc/assets/real_orphan.png", "_media/media-orphan.png"})
        self.assertEqual(scan["orphanBytes"], 1536)
        self.assertEqual(scan["protected"]["recentFiles"], 1)
        self.assertEqual(scan["protected"]["activeSources"], ["importing-src"])

    def test_interrupted_unlink_is_safe_to_retry(self):
        from unittest.mock import patch
        rel = "_media/retry.png"
        orphan = self._touch(rel)
        with patch.object(Path, "unlink", side_effect=InterruptedError):
            self.assertEqual(clean_orphan_media(self.store, self.root, [rel])["skippedCount"], 1)
        self.assertTrue(orphan.exists())
        self.assertEqual(clean_orphan_media(self.store, self.root, [rel])["deletedCount"], 1)
        self.assertEqual(clean_orphan_media(self.store, self.root, [rel])["deletedCount"], 0)

    def test_clean_double_checks_before_deleting_and_syncs_media_table(self) -> None:
        orphan1 = self._touch("book-gc/assets/o1.png", b"a" * 200)
        orphan2 = self._touch("book-gc/assets/o2.png", b"b" * 300)
        orphan_m = self._touch("_media/media-o3.png", b"c" * 400)
        self.store.save_media({
            "id": "media-o3",
            "filename": "o3.png",
            "content_type": "image/png",
            "local_path": "_media/media-o3.png",
            "size": 400,
            "checksum": "ccc",
            "created_at": "2026-01-01T00:00:00Z",
        })

        # Simulate user saving a chapter that references o2.png BETWEEN scan and clean!
        self.chapters.change("book-gc", None, "create", {"title": "救回", "body": "<p><img src='assets/o2.png'/></p>"})

        res = clean_orphan_media(
            self.store,
            self.root,
            ["book-gc/assets/o1.png", "book-gc/assets/o2.png", "_media/media-o3.png", "../evil.png"],
            grace_seconds=600,
        )
        self.assertEqual(res["deletedCount"], 2)
        self.assertEqual(res["freedBytes"], 600)
        self.assertEqual(res["skippedCount"], 2)  # o2.png saved + ../evil.png rejected
        self.assertFalse(orphan1.exists())
        self.assertTrue(orphan2.exists())  # Protected by double-check!
        self.assertFalse(orphan_m.exists())

        with self.store.db() as conn:
            row = conn.execute("SELECT 1 FROM media WHERE local_path=?", ("_media/media-o3.png",)).fetchone()
            self.assertIsNone(row)

    def test_protects_plan_evidence_images_and_releases_after_removal(self) -> None:
        ch = self.chapters.change("book-gc", None, "create", {"title": "计划证据章", "body": "<p>正文</p>"})
        pid = ch["id"]

        ev_media = self._touch("_media/plan-ev-1.png", b"m" * 256)
        ev_asset = self._touch("book-gc/assets/plan-ev-2.png", b"a" * 384)
        self.store.save_media({
            "id": "plan-ev-1",
            "filename": "plan-ev-1.png",
            "content_type": "image/png",
            "local_path": "_media/plan-ev-1.png",
            "size": 256,
            "checksum": "111",
            "created_at": "2026-01-01T00:00:00Z",
        })

        # Attach both images as learning plan item evidence
        self.chapters.reading_state(
            "book-gc",
            pid,
            {
                "plan": [
                    {
                        "id": "p1",
                        "title": "手推公式并截图留档",
                        "priority": "core",
                        "done": True,
                        "note": "公式已验证",
                        "evidence": [
                            {"kind": "image", "url": "/content/_media/plan-ev-1.png", "caption": "笔记图"},
                            {"kind": "image", "url": "/content/book-gc/assets/plan-ev-2.png", "caption": "章节图"},
                        ],
                    }
                ]
            },
        )

        # While referenced in plan_json, neither file is flagged as orphan
        scan_protected = scan_orphan_media(self.store, self.root, grace_seconds=600)
        found_protected = {f["relPath"] for g in scan_protected["groups"] for f in g["files"]}
        self.assertNotIn("_media/plan-ev-1.png", found_protected)
        self.assertNotIn("book-gc/assets/plan-ev-2.png", found_protected)

        # Remove evidence from plan item -> both files immediately become eligible orphans
        self.chapters.reading_state(
            "book-gc",
            pid,
            {
                "plan": [
                    {
                        "id": "p1",
                        "title": "手推公式并截图留档",
                        "priority": "core",
                        "done": True,
                        "note": "公式已验证",
                        "evidence": [],
                    }
                ]
            },
        )

        scan_released = scan_orphan_media(self.store, self.root, grace_seconds=600)
        found_released = {f["relPath"] for g in scan_released["groups"] for f in g["files"]}
        self.assertIn("_media/plan-ev-1.png", found_released)
        self.assertIn("book-gc/assets/plan-ev-2.png", found_released)

        # Confirm clean removes both
        res = clean_orphan_media(
            self.store,
            self.root,
            ["_media/plan-ev-1.png", "book-gc/assets/plan-ev-2.png"],
            grace_seconds=600,
        )
        self.assertEqual(res["deletedCount"], 2)
        self.assertFalse(ev_media.exists())
        self.assertFalse(ev_asset.exists())


if __name__ == "__main__":
    unittest.main()
