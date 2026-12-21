"""Tests for Mainline 4: Review SRS scheduling, vocabulary book, cascade safety & backup conflict merge."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from server.backup import build_backup_payload, create_backup_zip, restore_backup_json, restore_backup_zip
from server.chapters import Chapters
from server.models import SourceConfig
from server.review_service import ReviewService, compute_next_schedule
from server.task_store import TaskStore


class ReviewSrsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "content"
        self.root.mkdir(parents=True)
        self.store = TaskStore(self.base / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.review = ReviewService(self.store, self.chapters, dictionary=None)

        self.store.save_source(SourceConfig("book-1", "深度学习实战", "", kind="book"))
        self.store.save_source(SourceConfig("book-2", "编译原理笔记", "", kind="book"))
        self.ch1 = self.chapters.change("book-1", None, "create", {"title": "第一章 梯度下降", "body": "<p>梯度下降与学习率</p>"})["id"]
        self.ch2 = self.chapters.change("book-2", None, "create", {"title": "词法分析", "body": "<p>正则表达式与自动机</p>"})["id"]

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_sm2_three_grade_progression_and_lapse(self) -> None:
        t0 = datetime(2026, 6, 1, 10, 0, 0, tzinfo=timezone.utc)
        # First good -> 1 day, reps=1, ef=2.55
        s1 = compute_next_schedule(None, "good", now=t0)
        self.assertEqual(s1["reps"], 1)
        self.assertEqual(s1["intervalDays"], 1.0)
        self.assertEqual(s1["easeFactor"], 2.55)
        self.assertEqual(s1["dueAt"], (t0 + timedelta(days=1)).isoformat())

        # Second good -> 3 days, reps=2, ef=2.60
        s2 = compute_next_schedule(s1, "good", now=t0 + timedelta(days=1))
        self.assertEqual(s2["reps"], 2)
        self.assertEqual(s2["intervalDays"], 3.0)
        self.assertEqual(s2["easeFactor"], 2.6)

        # Third good -> round(3.0 * 2.65, 1) = 7.9 days
        s3 = compute_next_schedule(s2, "good", now=t0 + timedelta(days=4))
        self.assertEqual(s3["reps"], 3)
        self.assertEqual(s3["intervalDays"], 7.9)

        # Hard -> round(7.9 * 1.2, 1) = 9.5, ef - 0.15
        s4 = compute_next_schedule(s3, "hard", now=t0 + timedelta(days=12))
        self.assertEqual(s4["reps"], 4)
        self.assertEqual(s4["intervalDays"], 9.5)
        self.assertEqual(s4["easeFactor"], 2.5)

        # Again -> reps=0, lapses=1, due in 10 minutes
        t_again = t0 + timedelta(days=22)
        s5 = compute_next_schedule(s4, "again", now=t_again)
        self.assertEqual(s5["reps"], 0)
        self.assertEqual(s5["lapses"], 1)
        self.assertEqual(s5["intervalDays"], 0.0)
        self.assertEqual(s5["dueAt"], (t_again + timedelta(minutes=10)).isoformat())

    def test_lazy_queue_submit_reset_and_cascade_cleanup(self) -> None:
        # 1. Create cloze note, review chapter, and vocabulary item
        note = self.store.save_note({
            "id": "cloze-1",
            "source_id": "book-1",
            "page_id": self.ch1,
            "page_title": "第一章 梯度下降",
            "quote": "学习率决定更新步长",
            "content": "过大易发散",
            "cloze": True,
        })
        self.chapters.reading_state("book-1", self.ch1, {"review_flag": True, "note": "重点推导收敛性", "progress": 70})
        vocab = self.review.save_vocabulary(
            "Gradient",
            phonetic="ˈɡreɪdiənt",
            meanings=[{"pos": "n.", "text": "梯度；坡度"}],
            source_id="book-1",
            page_id=self.ch1,
            page_title="第一章 梯度下降",
            context_snippet="Compute the gradient with respect to weights.",
        )["item"]

        # All 3 are immediately due via lazy scheduling
        q = self.review.list_queue(due_only=True)
        self.assertEqual(q["summary"]["dueTotal"], 3)
        self.assertEqual(q["summary"]["dueCloze"], 1)
        self.assertEqual(q["summary"]["dueChapter"], 1)
        self.assertEqual(q["summary"]["dueVocab"], 1)

        # Submit 'good' on cloze -> leaves today's due queue, still visible in due_only=False
        self.review.submit_review("cloze", note["id"], "good")
        q_after = self.review.list_queue(due_only=True)
        self.assertEqual(q_after["summary"]["dueCloze"], 0)
        self.assertEqual(q_after["summary"]["dueTotal"], 2)
        q_all = self.review.list_queue(types=["cloze"], due_only=False)
        self.assertEqual(q_all["count"], 1)
        self.assertFalse(q_all["items"][0]["isDue"])

        # Reset cloze -> immediately due again
        self.review.reset_review("cloze", note["id"])
        self.assertEqual(self.review.get_summary()["dueCloze"], 1)

        # Turning off cloze or review_flag cleans up review_schedules automatically
        self.review.submit_review("cloze", note["id"], "good")
        self.review.submit_review("chapter", f"book-1:{self.ch1}", "good")
        self.store.update_note(note["id"], {"cloze": False})
        self.chapters.reading_state("book-1", self.ch1, {"review_flag": False})
        with self.store.db() as conn:
            cnt = conn.execute(
                "SELECT COUNT(*) FROM review_schedules WHERE item_type IN ('cloze','chapter')"
            ).fetchone()[0]
        self.assertEqual(cnt, 0)

        # Mastering vocab removes it from due queue; unmastering restores it
        self.review.update_vocabulary(vocab["id"], {"mastered": True})
        self.assertEqual(self.review.get_summary()["dueVocab"], 0)
        self.review.update_vocabulary(vocab["id"], {"mastered": False})
        self.assertEqual(self.review.get_summary()["dueVocab"], 1)

    def test_vocab_dedup_and_safe_preservation_on_chapter_and_source_purge(self) -> None:
        r1 = self.review.save_vocabulary(
            "  Tokenization!! ",
            phonetic="ˌtoʊkənaɪˈzeɪʃən",
            meanings=[{"pos": "n.", "text": "分词；词元化"}],
            source_id="book-1",
            page_id=self.ch1,
            page_title="第一章 梯度下降",
            context_snippet="Tokenization splits text into subwords.",
        )
        self.assertTrue(r1["created"])
        self.assertEqual(r1["item"]["lookupCount"], 1)

        # Same word in different case deduplicates and increments lookupCount
        r2 = self.review.save_vocabulary("tokenization", source_id="book-1", page_id=self.ch1)
        self.assertFalse(r2["created"])
        self.assertEqual(r2["item"]["id"], r1["item"]["id"])
        self.assertEqual(r2["item"]["lookupCount"], 2)
        self.assertTrue(r2["item"]["canJump"])

        # Add a second vocab linked to book-2
        v2 = self.review.save_vocabulary(
            "automaton",
            meanings=[{"pos": "n.", "text": "自动机"}],
            source_id="book-2",
            page_id=self.ch2,
            page_title="词法分析",
        )["item"]

        # Purge chapter in book-1 -> vocab MUST survive, with source_id/page_id cleared and canJump=False
        self.chapters.change("book-1", self.ch1, "delete", {})
        self.chapters.purge("book-1", self.ch1)
        status1 = self.review.lookup_status("tokenization")
        self.assertTrue(status1["saved"])
        self.assertIsNone(status1["item"]["sourceId"])
        self.assertIsNone(status1["item"]["pageId"])
        self.assertFalse(status1["item"]["canJump"])
        self.assertEqual(status1["item"]["contextSnippet"], "Tokenization splits text into subwords.")

        # Archive & purge book-2 -> vocab v2 MUST survive, with jump refs cleared
        self.store.set_archived("book-2", True)
        self.store.purge_source_records("book-2")
        status2 = self.review.lookup_status("automaton")
        self.assertTrue(status2["saved"])
        self.assertIsNone(status2["item"]["sourceId"])
        self.assertIsNone(status2["item"]["pageId"])
        self.assertFalse(status2["item"]["canJump"])

    def test_backup_json_and_zip_roundtrip_with_word_lower_conflict_merge_and_schedule_remap(self) -> None:
        self.store.save_note({
            "id": "cloze-b1",
            "source_id": "book-1",
            "page_id": self.ch1,
            "page_title": "第一章 梯度下降",
            "quote": "反向传播",
            "content": "链式法则",
            "cloze": True,
        })
        self.review.submit_review("cloze", "cloze-b1", "good")
        saved_v = self.review.save_vocabulary(
            "regularization",
            phonetic="ˌreɡjələraɪˈzeɪʃən",
            meanings=[{"pos": "n.", "text": "正则化"}],
            source_id="book-1",
            page_id=self.ch1,
        )["item"]
        self.review.submit_review("vocab", saved_v["id"], "good")

        # Export ZIP & JSON from store1
        payload = build_backup_payload(self.store)
        self.assertEqual(len(payload["vocabulary"]), 1)
        self.assertEqual(len(payload["reviewSchedules"]), 2)
        zip_path, _, meta = create_backup_zip(self.store, self.root)
        self.assertEqual(meta["counts"]["vocabulary"], 1)
        self.assertEqual(meta["counts"]["reviewSchedules"], 2)

        try:
            # Create store2 that ALREADY has 'regularization' under a DIFFERENT vocab id
            root2 = self.base / "content2"
            root2.mkdir(parents=True)
            store2 = TaskStore(self.base / "tasks2.sqlite")
            chapters2 = Chapters(store2, root2)
            review2 = ReviewService(store2, chapters2, dictionary=None)
            local_v = review2.save_vocabulary(
                "Regularization",
                meanings=[{"pos": "n.", "text": "旧释义"}],
            )["item"]
            self.assertNotEqual(local_v["id"], saved_v["id"])

            # Restore ZIP into store2 -> must NOT fail UNIQUE(word_lower) and must remap vocab schedule to local_v['id']
            res = restore_backup_zip(store2, root2, zip_path)
            self.assertEqual(res["restored"]["vocabulary"], 1)
            self.assertEqual(res["restored"]["reviewSchedules"], 2)

            st_after = review2.lookup_status("regularization")
            self.assertTrue(st_after["saved"])
            self.assertEqual(st_after["item"]["id"], local_v["id"])
            self.assertEqual(st_after["item"]["schedule"]["reps"], 1)
            self.assertFalse(st_after["item"]["isDue"])

            # Verify JSON backward compatibility when vocabulary/reviewSchedules keys are absent
            legacy = {k: v for k, v in payload.items() if k in ("sources", "notes")}
            legacy_counts = restore_backup_json(store2, legacy)
            self.assertEqual(legacy_counts["vocabulary"], 0)
            self.assertEqual(legacy_counts["reviewSchedules"], 0)

            # Verify vocabulary ID collision with a DIFFERENT local word remaps to a fresh ID without overwriting
            colliding_backup = {
                "vocabulary": [
                    {
                        "id": local_v["id"],
                        "word": "eigenvalue",
                        "word_lower": "eigenvalue",
                        "meanings": [{"pos": "n.", "text": "特征值"}],
                    }
                ],
                "reviewSchedules": [
                    {
                        "item_type": "vocab",
                        "item_id": local_v["id"],
                        "interval_days": 3.0,
                        "ease_factor": 2.55,
                        "reps": 2,
                        "lapses": 0,
                        "due_at": "2099-01-01T00:00:00+00:00",
                    }
                ],
            }
            restore_backup_json(store2, colliding_backup)
            orig_word = review2.lookup_status("regularization")
            new_word = review2.lookup_status("eigenvalue")
            self.assertTrue(orig_word["saved"])
            self.assertEqual(orig_word["item"]["id"], local_v["id"])
            self.assertEqual(orig_word["item"]["schedule"]["reps"], 1)
            self.assertTrue(new_word["saved"])
            self.assertNotEqual(new_word["item"]["id"], local_v["id"])
            self.assertEqual(new_word["item"]["schedule"]["reps"], 2)
        finally:
            zip_path.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
