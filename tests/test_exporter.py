import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from server.chapters import Chapters
from server.exporter import (export_chapter_markdown, export_source_markdown, export_source_zip,
                              resolve_local_asset)
from server.models import SourceConfig
from server.task_store import TaskStore


class ExporterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = TaskStore(self.root / "tasks.sqlite")
        self.content = self.root / "content"
        self.chapters = Chapters(self.store, self.content)

        self.store.save_source(SourceConfig(
            id="ml-book",
            name="机器学习笔记",
            kind="book",
            homepage="",
            description="离线知识库测试",
        ))
        src_dir = self.content / "ml-book"
        (src_dir / "pages").mkdir(parents=True)
        (src_dir / "assets").mkdir(parents=True)
        (src_dir / "assets" / "curve.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        (src_dir / "pages" / "ch1.html").write_text(
            '<h1>第一章 导论</h1><p>误差上界 <span class="math inline" data-tex="\\sigma/\\sqrt{n}">\\(\\sigma/\\sqrt{n}\\)</span></p>'
            '<pre><code class="language-python">import torch\nx = torch.ones(2)\n</code></pre>'
            '<figure><img src="/content/ml-book/assets/curve.png" alt="损失曲线" /><figcaption>训练曲线</figcaption></figure>',
            encoding="utf-8",
        )
        (src_dir / "pages" / "ch1_1.html").write_text(
            '<h2>1.1 梯度下降</h2><p>核心更新规则。</p>',
            encoding="utf-8",
        )
        (src_dir / "manifest.json").write_text(
            json.dumps({
                "pages": [
                    {"id": "ch1", "title": "第一章 导论", "order": 0, "parentId": None, "localPath": "pages/ch1.html"},
                    {"id": "ch1_1", "title": "1.1 梯度下降", "order": 1, "parentId": "ch1", "localPath": "pages/ch1_1.html"},
                ]
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        self.chapters.reading_state("ml-book", "ch1", {"note": "重点理解 $\\sqrt{n}$ 的收敛阶", "progress": 80})
        self.store.save_note({
            "id": "n1",
            "source_id": "ml-book",
            "page_id": "ch1",
            "page_title": "第一章 导论",
            "quote": "误差上界",
            "content": "来自 Hoeffding 不等式",
            "anchor": {"start": 0, "exact": "误差上界", "prefix": "", "suffix": ""},
            "created_at": "2026-12-07T00:00:00Z",
            "updated_at": "2026-12-07T00:00:00Z",
        })

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_export_chapter_markdown(self) -> None:
        filename, md = export_chapter_markdown(self.store, self.chapters, "ml-book", "ch1")
        self.assertTrue(filename.endswith(".md"))
        self.assertIn("progress: 80%", md)
        self.assertIn("$\\sigma/\\sqrt{n}$", md)
        self.assertIn("```python\nimport torch", md)
        self.assertIn("## 我的学习笔记", md)
        self.assertIn("## 原文便利贴", md)
        self.assertIn("Hoeffding 不等式", md)

    def test_export_source_zip_preserves_hierarchy_assets_and_notes(self) -> None:
        filename, raw_zip = export_source_zip(self.store, self.chapters, "ml-book")
        self.assertEqual(filename, "机器学习笔记.zip")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            names = set(zf.namelist())
            self.assertIn("README.md", names)
            self.assertIn("NOTES.md", names)
            self.assertIn("assets/curve.png", names)
            self.assertIn("01-第一章 导论/README.md", names)
            self.assertIn("01-第一章 导论/01-1.1 梯度下降.md", names)
            ch1_md = zf.read("01-第一章 导论/README.md").decode("utf-8")
            self.assertIn("![损失曲线](../assets/curve.png)", ch1_md)
            self.assertIn("$\\sigma/\\sqrt{n}$", ch1_md)

    def test_export_source_combined_markdown(self) -> None:
        filename, md = export_source_markdown(self.store, self.chapters, "ml-book")
        self.assertEqual(filename, "机器学习笔记.md")
        self.assertIn("## 目录", md)
        self.assertIn("第一章 导论", md)
        self.assertIn("1.1 梯度下降", md)

    def test_markdown_chapter_images_are_bundled_and_relinked(self) -> None:
        body = ('<div class="personal-markdown" data-markdown="# 第一章 导论&#10;&#10;'
                '![损失曲线](/content/ml-book/assets/curve.png)">'
                '<h1>第一章 导论</h1><p><img src="/content/ml-book/assets/curve.png" alt="损失曲线"></p></div>')
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                "INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,revision,sort_order)"
                " VALUES(?,?,?,?,?,0,1,NULL)",
                ("ml-book", "ch1", "第一章 导论", None, body),
            )
        _, raw_zip = export_source_zip(self.store, self.chapters, "ml-book")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            self.assertIn("assets/curve.png", zf.namelist())
            ch1_md = zf.read("01-第一章 导论/README.md").decode("utf-8")
        self.assertIn("![损失曲线](../assets/curve.png)", ch1_md)

    def test_source_relative_asset_urls_still_resolve(self) -> None:
        page = {"localPath": "pages/ch1.html", "snapshotFolder": "ml-book"}
        self.assertIsNotNone(resolve_local_asset(self.chapters, "ml-book", page, "assets/curve.png"))
        self.assertIsNotNone(resolve_local_asset(self.chapters, "ml-book", page, "../assets/curve.png"))
        self.assertIsNone(resolve_local_asset(self.chapters, "ml-book", page, "assets/missing.png"))


if __name__ == "__main__":
    unittest.main()
