import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from server.backup import (
    build_backup_payload,
    create_backup_zip,
    restore_backup_json,
    restore_backup_zip,
)
from server.chapters import Chapters
from server.import_queue import ImportQueue
from server.mcp_server import TOOL_MAP, McpRuntime, handle_mcp_jsonrpc
from server.models import SourceConfig
from server.task_store import (
    MAX_PLAN_ITEMS,
    TaskStore,
    compute_plan_progress,
    normalize_plan_items,
)


def _rpc(rt: McpRuntime, tool_name: str, arguments: dict) -> dict:
    status, resp = handle_mcp_jsonrpc(
        rt,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments},
        },
    )
    assert status == 200 and resp is not None
    result = resp["result"]
    assert not result.get("isError"), f"Tool {tool_name} failed: {result}"
    return json.loads(result["content"][0]["text"])


class ReadingPlanUnitTests(unittest.TestCase):
    def test_normalize_and_compute_weights(self):
        raw = [
            {"id": "p1", "title": "  手推反向传播  ", "priority": "core", "done": True},
            {"id": "p1", "title": "实现优化器", "priority": "invalid-prio", "done": 0},
            {"title": "   ", "priority": "core", "done": True},
            {"title": "浏览附录", "priority": "optional", "done": False},
            "not-a-dict",
        ]
        items = normalize_plan_items(raw)
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["id"], "p1")
        self.assertEqual(items[0]["title"], "手推反向传播")
        self.assertEqual(items[0]["priority"], "core")
        self.assertTrue(items[0]["done"])

        # Duplicate id regenerated, invalid priority defaults to important
        self.assertNotEqual(items[1]["id"], "p1")
        self.assertTrue(items[1]["id"].startswith("plan-"))
        self.assertEqual(items[1]["priority"], "important")
        self.assertFalse(items[1]["done"])

        self.assertEqual(items[2]["priority"], "optional")

        # Weights: core(3 done) + important(2 undone) + optional(1 undone) = 3/6 = 50%
        pct, summary = compute_plan_progress(items)
        self.assertEqual(pct, 50)
        self.assertEqual(summary["total"], 3)
        self.assertEqual(summary["done"], 1)
        self.assertEqual(summary["totalWeight"], 6)
        self.assertEqual(summary["doneWeight"], 3)
        self.assertEqual(summary["byPriority"]["core"], {"total": 1, "done": 1})
        self.assertEqual(summary["byPriority"]["important"], {"total": 1, "done": 0})
        self.assertEqual(summary["byPriority"]["optional"], {"total": 1, "done": 0})

        # Mark optional done -> (3+1)/6 = 67%
        items[2]["done"] = True
        pct2, _ = compute_plan_progress(items)
        self.assertEqual(pct2, 67)

    def test_max_plan_items_cap(self):
        raw = [{"title": f"目标 {i}", "priority": "optional", "done": False} for i in range(80)]
        items = normalize_plan_items(raw)
        self.assertEqual(len(items), MAX_PLAN_ITEMS)

    def test_legacy_db_migration_adds_plan_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "legacy.sqlite"
            conn = sqlite3.connect(db_path)
            conn.execute(
                """CREATE TABLE reading_states(
                    source_id TEXT NOT NULL,
                    page_id TEXT NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    progress INTEGER NOT NULL DEFAULT 0,
                    bookmarked INTEGER NOT NULL DEFAULT 0,
                    review_flag INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(source_id, page_id)
                )"""
            )
            conn.execute(
                "INSERT INTO reading_states(source_id, page_id, note, progress) VALUES('d2l-zh', 'ch1', 'legacy note', 30)"
            )
            conn.commit()
            conn.close()

            store = TaskStore(db_path)
            chapters = Chapters(store, Path(tmp))
            res = chapters.reading_state("d2l-zh", "ch1")
            self.assertEqual(res["state"]["progress"], 30)
            self.assertEqual(res["state"]["plan"], [])
            self.assertEqual(res["state"]["planSummary"]["total"], 0)

    def test_chapters_reading_state_auto_scoring_and_clear(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = TaskStore(root / "tasks.sqlite")
            store.save_source(SourceConfig("book-1", "测试书", "", kind="book"))
            chapters = Chapters(store, root)
            ch = chapters.change("book-1", None, "create", {"title": "第一章", "body": "<p>hi</p>"})
            pid = ch["id"]

            # 1. Manual 4-stage progress when plan is empty
            st = chapters.reading_state("book-1", pid, {"progress": 70})["state"]
            self.assertEqual(st["progress"], 70)
            self.assertEqual(st["plan"], [])

            # 2. Setting non-empty plan overrides manual progress with weighted score
            plan = [
                {"title": "推导梯度", "priority": "core", "done": True},
                {"title": "写代码验证", "priority": "important", "done": False},
                {"title": "看参考文献", "priority": "optional", "done": False},
            ]
            st2 = chapters.reading_state("book-1", pid, {"plan": plan, "progress": 10})["state"]
            self.assertEqual(st2["progress"], 50)
            self.assertEqual(len(st2["plan"]), 3)
            self.assertEqual(st2["planSummary"]["doneWeight"], 3)
            self.assertEqual(st2["planSummary"]["totalWeight"], 6)

            # 3. Updating note while plan exists preserves weighted progress
            st3 = chapters.reading_state("book-1", pid, {"note": "核心公式已掌握", "progress": 99})["state"]
            self.assertEqual(st3["progress"], 50)
            self.assertEqual(st3["note"], "核心公式已掌握")

            # 4. list_reading_states includes plan & planSummary
            listed = chapters.list_reading_states("book-1")["states"]
            self.assertEqual(len(listed), 1)
            self.assertEqual(listed[0]["progress"], 50)
            self.assertEqual(len(listed[0]["plan"]), 3)
            self.assertEqual(listed[0]["planSummary"]["done"], 1)

            # 5. Clearing plan restores free manual progress
            st4 = chapters.reading_state("book-1", pid, {"plan": [], "progress": 30})["state"]
            self.assertEqual(st4["plan"], [])
            self.assertEqual(st4["progress"], 30)

    def test_backup_json_and_zip_preserve_plan_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_store = TaskStore(root / "src.sqlite")
            src_store.save_source(SourceConfig("book-b", "备份测试书", "", kind="book"))
            src_chapters = Chapters(src_store, root / "content")
            pid = src_chapters.change("book-b", None, "create", {"title": "第一节", "body": "<p>ok</p>"})["id"]
            src_chapters.reading_state(
                "book-b",
                pid,
                {
                    "note": "带计划备份",
                    "plan": [
                        {"id": "p-core", "title": "核心推导", "priority": "core", "done": True},
                        {"id": "p-opt", "title": "延伸阅读", "priority": "optional", "done": False},
                    ],
                },
            )

            # JSON backup & restore
            payload = build_backup_payload(src_store)
            dst_store = TaskStore(root / "dst.sqlite")
            restore_backup_json(dst_store, payload)
            dst_chapters = Chapters(dst_store, root / "content")
            restored = dst_chapters.reading_state("book-b", pid)["state"]
            self.assertEqual(restored["progress"], 75)
            self.assertEqual(len(restored["plan"]), 2)
            self.assertEqual(restored["plan"][0]["id"], "p-core")
            self.assertEqual(restored["plan"][0]["priority"], "core")

            # Legacy JSON backup without plan_json restores cleanly
            legacy_payload = json.loads(json.dumps(payload))
            for st in legacy_payload["readingStates"]:
                st.pop("plan_json", None)
            legacy_store = TaskStore(root / "legacy_dst.sqlite")
            restore_backup_json(legacy_store, legacy_payload)
            legacy_restored = Chapters(legacy_store, root / "content").reading_state("book-b", pid)["state"]
            self.assertEqual(legacy_restored["plan"], [])
            self.assertEqual(legacy_restored["progress"], 75)

            # ZIP backup & restore
            (root / "content").mkdir(parents=True, exist_ok=True)
            zip_path, _, _ = create_backup_zip(src_store, root / "content")
            try:
                zip_store = TaskStore(root / "zip_dst.sqlite")
                restore_backup_zip(zip_store, root / "zip_content", zip_path)
                zip_restored = Chapters(zip_store, root / "zip_content").reading_state("book-b", pid)["state"]
                self.assertEqual(zip_restored["progress"], 75)
                self.assertEqual(len(zip_restored["plan"]), 2)
            finally:
                zip_path.unlink(missing_ok=True)

    def test_mcp_reading_state_plan_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = TaskStore(root / "mcp.sqlite")
            chapters = Chapters(store, root / "content")
            imports = ImportQueue(store, root / "content")
            rt = McpRuntime(store=store, chapters=chapters, imports=imports, root=root / "content")

            # Verify schema exposes plan
            self.assertIn("plan", TOOL_MAP["update_reading_state"].input_schema["properties"])

            _rpc(rt, "create_source", {"id": "mcp-plan-book", "name": "MCP 计划测试书"})
            ch = _rpc(rt, "create_chapter", {"source_id": "mcp-plan-book", "title": "注意力机制", "content": "内容"})
            pid = ch["id"]

            updated = _rpc(
                rt,
                "update_reading_state",
                {
                    "source_id": "mcp-plan-book",
                    "page_id": pid,
                    "plan": [
                        {"title": "手推 Scaled Dot-Product Attention", "priority": "core", "done": True},
                        {"title": "理解 Multi-Head 维度切分", "priority": "important", "done": False},
                        {"title": "了解 FlashAttention 思路", "priority": "optional", "done": False},
                    ],
                },
            )
            self.assertEqual(updated["state"]["progress"], 50)
            self.assertEqual(updated["state"]["planSummary"]["totalWeight"], 6)
            self.assertEqual(updated["state"]["planSummary"]["doneWeight"], 3)

            fetched_single = _rpc(rt, "get_reading_state", {"source_id": "mcp-plan-book", "page_id": pid})
            self.assertEqual(fetched_single["state"]["progress"], 50)
            self.assertEqual(len(fetched_single["state"]["plan"]), 3)

            fetched_all = _rpc(rt, "get_reading_state", {"source_id": "mcp-plan-book"})
            self.assertEqual(len(fetched_all["states"]), 1)
            self.assertEqual(fetched_all["states"][0]["planSummary"]["done"], 1)

            cleared = _rpc(
                rt,
                "update_reading_state",
                {"source_id": "mcp-plan-book", "page_id": pid, "plan": [], "progress": 70},
            )
            self.assertEqual(cleared["state"]["plan"], [])
            self.assertEqual(cleared["state"]["progress"], 70)


if __name__ == "__main__":
    unittest.main()
