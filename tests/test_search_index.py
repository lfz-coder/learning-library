"""Comprehensive tests for SQLite FTS5 SearchIndex, all 8 sync points, and REST /api/search."""
from __future__ import annotations

import base64
import http.client
import json
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from server import import_server
from server.chapters import Chapters
from server.file_import import DocumentPublisher, FileImportService, markdown_wrapper
from server.import_queue import ImportQueue
from server.models import SourceConfig
from server.search_index import (
    SearchIndex,
    build_fts_query,
    build_snippet,
    extract_searchable_text,
    tokenize_for_fts,
)
from server.task_store import TaskStore


class SearchTokenizerAndSnippetTests(unittest.TestCase):
    def test_tokenize_and_query_builder_handles_cjk_symbols_and_reserved_words(self) -> None:
        self.assertEqual(tokenize_for_fts("PyTorch矩阵乘法 C++17"), "PyTorch 矩 阵 乘 法 C++17")
        self.assertEqual(build_fts_query("矩阵"), '"矩 阵"')
        self.assertEqual(build_fts_query("矩"), '"矩"')
        self.assertEqual(build_fts_query("Qt"), '"Qt"*')
        self.assertEqual(build_fts_query("C++"), '"C++"*')
        self.assertEqual(build_fts_query("PyTorch矩阵"), '"PyTorch"* "矩 阵"')
        self.assertEqual(build_fts_query("PyTorch 矩阵"), '"PyTorch"* "矩 阵"')
        # FTS5 reserved keywords & syntax-breaking punctuation must be quoted or stripped safely
        self.assertEqual(build_fts_query("AND OR NOT NEAR"), '"AND"* "OR"* "NOT"* "NEAR"*')
        self.assertEqual(build_fts_query('*** "" () : - ^ /'), "")
        self.assertEqual(build_fts_query('foo"bar:baz(1)'), '"foo"* "bar"* "baz"* "1"*')

    def test_extract_searchable_text_markdown_and_html(self) -> None:
        md = "# 矩阵分解\n\n![架构图](data:image/png;base64,AAAA1234==)\n\n`torch.matmul` 计算 $QK^T$。\n"
        wrapped = markdown_wrapper(md, "<p>fallback</p>")
        cleaned_md = extract_searchable_text(wrapped)
        self.assertIn("矩阵分解", cleaned_md)
        self.assertIn("架构图", cleaned_md)
        self.assertIn("torch.matmul", cleaned_md)
        self.assertNotIn("base64", cleaned_md)
        self.assertNotIn("AAAA1234", cleaned_md)

        raw_html = (
            "<style>.a{color:red}</style><script>alert(1)</script>"
            '<p>使用 <span class="katex-mathml"><math><semantics><mrow>x</mrow>'
            '<annotation encoding="application/x-tex">\\nabla L</annotation></semantics></math></span>'
            '<span class="katex-html">∇L</span> 求解</p>'
            '<svg><path d="M0 0 L10 10"/><text>节点A</text></svg>'
            '<table><tr><td>Qt6</td><td>C++20</td></tr></table>'
        )
        cleaned_html = extract_searchable_text(raw_html)
        self.assertIn("\\nabla L", cleaned_html)
        self.assertIn("节点A", cleaned_html)
        self.assertIn("Qt6", cleaned_html)
        self.assertIn("C++20", cleaned_html)
        self.assertNotIn("alert(1)", cleaned_html)
        self.assertNotIn("color:red", cleaned_html)

    def test_build_snippet_merges_highlights_and_bounds_window(self) -> None:
        body = "前文" * 30 + "这里介绍 PyTorch 矩阵乘法与张量广播机制的底层实现细节。" + "后文" * 40
        res = build_snippet(body, "PyTorch 矩阵")
        snippet = res["snippet"]
        self.assertLessEqual(len(snippet), 150)
        self.assertTrue(snippet.startswith("…"))
        self.assertTrue(snippet.endswith("…"))
        highlighted = [snippet[s:e] for s, e in res["highlights"]]
        self.assertIn("PyTorch", highlighted)
        self.assertIn("矩阵", highlighted)


class SearchIndexCoreAndSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.root.mkdir(parents=True, exist_ok=True)
        self.store = TaskStore(Path(self.tmp.name) / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.index = SearchIndex(self.store, self.chapters, self.root)
        self.store.search_index = self.index
        self.index.rebuild_all()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _add_source(self, sid: str, name: str, *, group_id: str | None = None) -> None:
        self.store.save_source(SourceConfig(sid, name, "", kind="book"))
        if group_id:
            self.store.set_source_group(sid, group_id)

    def test_contentless_delete_repeated_crud_and_bm25_no_ghost_hits(self) -> None:
        self._add_source("book-a", "深度学习笔记")
        ch = self.chapters.change(
            "book-a",
            None,
            "create",
            {"title": "线性代数基础", "body": "<p>矩阵乘法是神经网络的核心运算。</p>"},
        )
        pid = ch["id"]
        # Repeated updates & deletes must not leave ghost FTS rows
        for i in range(5):
            token = f"uniqueToken{i}"
            self.chapters.change(
                "book-a",
                pid,
                "update",
                {"title": f"线性代数 {token}", "body": f"<p>内容版本 {token} 与矩阵</p>"},
            )
            hit_now = self.index.search(token)
            self.assertEqual(hit_now["total"], 1)
            if i > 0:
                old_hit = self.index.search(f"uniqueToken{i - 1}")
                self.assertEqual(old_hit["total"], 0)

        # Delete chapter -> 0 hits
        self.chapters.change("book-a", pid, "delete", {})
        self.assertEqual(self.index.search("uniqueToken4")["total"], 0)
        self.assertEqual(self.index.search("矩阵")["total"], 0)

        # Restore chapter -> 1 hit again
        self.chapters.change("book-a", pid, "restore", {})
        self.assertEqual(self.index.search("uniqueToken4")["total"], 1)

    def test_cjk_short_english_symbols_bm25_and_like_fallback(self) -> None:
        self._add_source("book-cpp", "C++ 与 Qt 实战")
        self._add_source("book-ai", "PyTorch 指南")

        # Title match should outrank body-only match via BM25(5.0, 1.0)
        p_body = self.chapters.change(
            "book-ai",
            None,
            "create",
            {"title": "张量入门", "body": "<p>本文顺便提到 PyTorch 矩阵计算和 torch_matmul_op 算子。</p>"},
        )["id"]
        p_title = self.chapters.change(
            "book-ai",
            None,
            "create",
            {"title": "PyTorch 矩阵优化", "body": "<p>详解 GPU 加速。</p>"},
        )["id"]
        p_cpp = self.chapters.change(
            "book-cpp",
            None,
            "create",
            {"title": "Qt 信号槽与 C++ 模板", "body": "<p>使用 Qt 和 C++ 编写高性能桌面程序。</p>"},
        )["id"]

        # 1-char & 2-char CJK
        self.assertGreaterEqual(self.index.search("矩")["total"], 2)
        res_mix = self.index.search("PyTorch 矩阵")
        self.assertEqual([item["pageId"] for item in res_mix["items"]], [p_title, p_body])

        # 2-char English & C++
        self.assertEqual(self.index.search("Qt")["items"][0]["pageId"], p_cpp)
        self.assertEqual(self.index.search("C++")["items"][0]["pageId"], p_cpp)

        # Mid-word ASCII LIKE fallback (matmul inside torch_matmul_op)
        res_like = self.index.search("matmul")
        self.assertEqual(res_like["total"], 1)
        self.assertEqual(res_like["items"][0]["pageId"], p_body)
        # Filter still enforced on LIKE fallback
        self.assertEqual(self.index.search("matmul", source_id="book-cpp")["total"], 0)

        # Malicious / FTS5 syntax chars never crash
        for weird in ('"unclosed', "AND OR NOT NEAR", "a:b (c) * - ^ /", "***"):
            out = self.index.search(weird)
            self.assertIsInstance(out["items"], list)

    def test_chapter_edits_priority_and_title_only_fallback_to_disk(self) -> None:
        self._add_source("disk-book", "离线教材")
        folder = self.root / "disk-book"
        (folder / "pages").mkdir(parents=True, exist_ok=True)
        (folder / "pages" / "ch1.html").write_text("<main><p>磁盘原文包含反向传播算法推导。</p></main>", encoding="utf-8")
        (folder / "manifest.json").write_text(
            json.dumps({"pages": [{"id": "ch1", "title": "旧标题", "local_path": "pages/ch1.html"}]}),
            encoding="utf-8",
        )
        self.index.rebuild_source("disk-book")
        self.assertEqual(self.index.search("反向传播")["total"], 1)

        # Title-only edit (body=None) must preserve disk body in search index
        self.chapters.change("disk-book", "ch1", "update", {"title": "新标题：梯度计算"})
        self.assertEqual(self.index.search("梯度计算")["total"], 1)
        self.assertEqual(self.index.search("反向传播")["total"], 1)

        # Body edit overrides disk body
        self.chapters.change("disk-book", "ch1", "update", {"title": "新标题：梯度计算", "body": "<p>个人重写为注意力机制。</p>"})
        self.assertEqual(self.index.search("注意力机制")["total"], 1)
        self.assertEqual(self.index.search("反向传播")["total"], 0)

    def test_sync_notes_page_notes_delete_restore_purge_and_source_lifecycle(self) -> None:
        grp = self.store.create_source_group("AI 书架")
        self._add_source("s1", "原书名", group_id=grp["id"])
        pid = self.chapters.change("s1", None, "create", {"title": "第一章", "body": "<p>卷积神经网络基础</p>"})["id"]

        # Note sync (save / update / delete)
        note = self.store.save_note({
            "id": "n-1",
            "source_id": "s1",
            "page_id": pid,
            "page_title": "第一章",
            "quote": "卷积核参数共享",
            "content": "重点理解感受野",
            "color": "rose",
            "tags": ["核心", "CNN"],
            "cloze": True,
        })
        res_note = self.index.search("感受野", types=["note"], cloze_only=True, tag="核心", color="rose", group_id=grp["id"])
        self.assertEqual(res_note["total"], 1)
        self.assertEqual(res_note["items"][0]["itemId"], note["id"])

        self.store.update_note("n-1", {"content": "已更新为深度可分离卷积"})
        self.assertEqual(self.index.search("感受野", types=["note"])["total"], 0)
        self.assertEqual(self.index.search("深度可分离卷积", types=["note"])["total"], 1)

        # Page study note sync
        self.chapters.reading_state("s1", pid, {"note": "本章总结：残差连接缓解梯度消失"})
        self.assertEqual(self.index.search("残差连接", types=["page_note"])["total"], 1)

        # Soft-delete chapter removes chapter + note + page_note; restore brings all 3 back
        self.chapters.change("s1", pid, "delete", {})
        self.assertEqual(self.index.search("卷积")["total"], 0)
        self.assertEqual(self.index.search("残差连接")["total"], 0)

        self.chapters.change("s1", pid, "restore", {})
        self.assertEqual(self.index.search("卷积神经网络", types=["chapter"])["total"], 1)
        self.assertEqual(self.index.search("深度可分离卷积", types=["note"])["total"], 1)
        self.assertEqual(self.index.search("残差连接", types=["page_note"])["total"], 1)

        # Source rename & group delete sync
        self.store.save_source(SourceConfig("s1", "新书名", "", kind="book"))
        self.assertEqual(self.index.search("卷积神经网络")["items"][0]["sourceName"], "新书名")
        self.store.delete_source_group(grp["id"])
        self.assertEqual(self.index.search("卷积神经网络", group_id="ungrouped")["total"], 1)

        # Source archive hides all docs; restore rebuilds them
        self.store.set_archived("s1", True)
        self.assertEqual(self.index.search("卷积")["total"], 0)
        self.store.set_archived("s1", False)
        self.assertEqual(self.index.search("卷积神经网络", types=["chapter"])["total"], 1)

        # Clear page_note & delete note
        self.chapters.reading_state("s1", pid, {"note": ""})
        self.assertEqual(self.index.search("残差连接", types=["page_note"])["total"], 0)
        self.store.delete_note("n-1")
        self.assertEqual(self.index.search("深度可分离卷积", types=["note"])["total"], 0)

        # Purge chapter
        self.chapters.change("s1", pid, "delete", {})
        self.chapters.purge("s1", pid)
        self.assertEqual(self.index.search("卷积")["total"], 0)

    def test_document_publisher_and_chapter_file_import_sync(self) -> None:
        src = SourceConfig("file-book", "本地文档", "", kind="file")
        self.store.save_source(src)
        pub = DocumentPublisher(self.root, self.store)
        pub.publish(
            task_id="t-1",
            source=src,
            filename="intro.html",
            html="<html><body><h1>贝叶斯推断</h1><p>后验概率正比于先验与似然的乘积。</p></body></html>",
            title="贝叶斯推断",
        )
        self.assertEqual(self.index.search("后验概率")["total"], 1)

        imports = ImportQueue(self.store, self.root)
        file_svc = FileImportService(self.store, self.root, imports)
        md_bytes = "# 信息熵\n\n香农熵衡量随机变量的不确定性。\n".encode("utf-8")
        file_svc.import_chapter(
            "file-book",
            {"filename": "entropy.md", "data": base64.b64encode(md_bytes).decode("ascii")},
            self.chapters,
        )
        self.assertEqual(self.index.search("香农熵")["total"], 1)


class SearchRestApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name) / "content"
        root.mkdir(parents=True, exist_ok=True)
        self.orig = (
            import_server.ROOT,
            import_server.STORE,
            import_server.CHAPTERS,
            import_server.IMPORTS,
            import_server.SEARCH,
        )
        store = TaskStore(Path(self.tmp.name) / "tasks.sqlite")
        chapters = Chapters(store, root)
        imports = ImportQueue(store, root)
        search = SearchIndex(store, chapters, root)
        store.search_index = search
        search.rebuild_all()

        import_server.ROOT = root
        import_server.STORE = store
        import_server.CHAPTERS = chapters
        import_server.IMPORTS = imports
        import_server.SEARCH = search

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        (
            import_server.ROOT,
            import_server.STORE,
            import_server.CHAPTERS,
            import_server.IMPORTS,
            import_server.SEARCH,
        ) = self.orig
        self.tmp.cleanup()

    def _req(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {"Content-Type": "application/json"} if body is not None else {}
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        conn.close()
        return resp.status, (json.loads(raw) if raw else {})

    def test_search_status_query_and_backup_restore_rebuild(self) -> None:
        status, st = self._req("GET", "/api/search/status")
        self.assertEqual(status, 200)
        self.assertTrue(st["ready"])
        self.assertFalse(st["building"])

        # Invalid type -> 400
        bad_status, _ = self._req("GET", "/api/search?q=test&types=invalid")
        self.assertEqual(bad_status, 400)

        # Backup restore triggers full search index rebuild
        restore_payload = {
            "sources": [{"id": "restored-book", "name": "恢复的书", "homepage": "", "kind": "book"}],
            "chapterEdits": [
                {
                    "source_id": "restored-book",
                    "id": "p-restore",
                    "title": "Transformer 架构",
                    "body": "<p>多头自注意力机制详解。</p>",
                    "deleted": 0,
                    "revision": 1,
                }
            ],
            "readingStates": [
                {"source_id": "restored-book", "page_id": "p-restore", "note": "位置编码很重要", "progress": 50}
            ],
            "notes": [
                {
                    "id": "n-restore",
                    "source_id": "restored-book",
                    "page_id": "p-restore",
                    "page_title": "Transformer 架构",
                    "quote": "多头自注意力",
                    "content": "并行投影",
                    "color": "sky",
                    "tags": ["核心"],
                    "cloze": 1,
                }
            ],
        }
        r_status, _ = self._req("POST", "/api/backup/restore", restore_payload)
        self.assertEqual(r_status, 200)

        s1, data1 = self._req("GET", "/api/search?q=%E5%A4%9A%E5%A4%B4")
        self.assertEqual(s1, 200)
        self.assertEqual(data1["counts"]["chapter"], 1)
        self.assertEqual(data1["counts"]["note"], 1)
        self.assertEqual(data1["total"], 2)

        s2, data2 = self._req("GET", "/api/search?q=%E5%A4%9A%E5%A4%B4&types=note&clozeOnly=1&color=sky&tag=%E6%A0%B8%E5%BF%83")
        self.assertEqual(s2, 200)
        self.assertEqual(data2["total"], 1)
        self.assertEqual(data2["items"][0]["docType"], "note")

        s3, data3 = self._req("GET", "/api/search?q=%E4%BD%8D%E7%BD%AE%E7%BC%96%E7%A0%81&types=page_note")
        self.assertEqual(s3, 200)
        self.assertEqual(data3["total"], 1)
        self.assertEqual(data3["items"][0]["docType"], "page_note")


if __name__ == "__main__":
    unittest.main()
