"""Tests for PyMuPDF/pymupdf4llm-backed PDF import (bitmaps, vectors, Form XObjects, and fallback)."""
from __future__ import annotations

import base64
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pymupdf
from bs4 import BeautifulSoup

from server import convert_formats, pdf_import
from server.chapters import Chapters
from server.file_import import FileImportService
from server.import_queue import ImportQueue
from server.models import SourceConfig
from server.task_store import TaskStore
from tests.test_file_import import FAKE_CLI


def _build_rich_pdf_bytes() -> bytes:
    """Create a real PDF containing a bitmap, a pure vector diagram, and a vector Form XObject."""
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 64), "Chapter 1: Vector and Bitmap Figures", fontsize=16)

        # Tiny decorative header rule + tiny dot (should not pollute output).
        page.draw_line((72, 76), (520, 76), color=(0, 0, 0), width=0.5)
        page.draw_rect(pymupdf.Rect(72, 84, 75, 87), color=(0, 0, 0), fill=(0, 0, 0))

        # 1. Pure vector diagram (rectangles, circle, diagonal line).
        shape = page.new_shape()
        shape.draw_rect(pymupdf.Rect(72, 110, 272, 230))
        shape.draw_circle((172, 170), 42)
        shape.draw_line((72, 110), (272, 230))
        shape.finish(color=(0.1, 0.3, 0.7), fill=(0.9, 0.95, 1.0), width=2)
        shape.commit()
        page.insert_text((72, 250), "Figure 1: Pure Vector Diagram", fontsize=11)

        # 2. Standard bitmap image.
        pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 80), 0)
        pix.clear_with(160)
        page.insert_image(pymupdf.Rect(72, 275, 222, 375), pixmap=pix)
        page.insert_text((72, 395), "Figure 2: Standard Bitmap", fontsize=11)

        # 3. Pure vector Form XObject embedded via show_pdf_page.
        sub = pymupdf.open()
        try:
            sub_page = sub.new_page(width=200, height=120)
            sub_shape = sub_page.new_shape()
            sub_shape.draw_rect(pymupdf.Rect(10, 10, 190, 110))
            sub_shape.draw_oval(pymupdf.Rect(30, 20, 170, 100))
            sub_shape.finish(color=(0.8, 0.2, 0.2), fill=(1.0, 0.92, 0.92), width=2)
            sub_shape.commit()
            page.show_pdf_page(pymupdf.Rect(72, 425, 272, 545), sub, 0)
        finally:
            sub.close()
        page.insert_text((72, 565), "Figure 3: Vector Form XObject", fontsize=11)

        return doc.tobytes()
    finally:
        doc.close()


def _build_blank_pdf_bytes() -> bytes:
    """Create a 1-page PDF with no extractable text or images."""
    doc = pymupdf.open()
    try:
        doc.new_page(width=595, height=842)
        return doc.tobytes()
    finally:
        doc.close()


class PdfImportUnitTests(unittest.TestCase):
    def test_decorative_image_filter_thresholds(self):
        # Hairlines, thin border rules, tiny dots, and zero-sized images are dropped.
        self.assertTrue(pdf_import.is_decorative_image(0, 100))
        self.assertTrue(pdf_import.is_decorative_image(900, 4))
        self.assertTrue(pdf_import.is_decorative_image(6, 400))
        self.assertTrue(pdf_import.is_decorative_image(12, 12))
        self.assertTrue(pdf_import.is_decorative_image(600, 12))

        # Formulas, QR codes, charts, and diagrams are preserved.
        self.assertFalse(pdf_import.is_decorative_image(200, 24))
        self.assertFalse(pdf_import.is_decorative_image(80, 18))
        self.assertFalse(pdf_import.is_decorative_image(40, 40))
        self.assertFalse(pdf_import.is_decorative_image(73, 74))
        self.assertFalse(pdf_import.is_decorative_image(426, 310))

    def test_convert_pdf_extracts_bitmap_vector_and_form_xobject_with_chinese_filename(self):
        pdf_bytes = _build_rich_pdf_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "统计至简 样章 (1).pdf"
            pdf_path.write_bytes(pdf_bytes)
            seen_progress: list[float] = []
            result = pdf_import.convert_pdf_to_markdown(pdf_path, on_progress=seen_progress.append)

        self.assertGreaterEqual(len(result.resources), 3)
        self.assertEqual(result.metadata.get("pdf_engine"), "pymupdf4llm")
        self.assertEqual(result.metadata.get("page_count"), 1)
        self.assertTrue(seen_progress and seen_progress[-1] == 1.0)
        for key, blob in result.resources.items():
            self.assertTrue(key.startswith("pdf_assets/img_"), key)
            self.assertTrue(blob.startswith(b"\x89PNG\r\n\x1a\n"), key)
            self.assertIn(f"({key})", result.markdown)
        self.assertNotIn("pymupdf-img-", result.markdown)
        self.assertIn("Figure 1: Pure Vector Diagram", result.markdown)
        self.assertIn("Figure 2: Standard Bitmap", result.markdown)
        self.assertIn("Figure 3: Vector Form XObject", result.markdown)

    def test_blank_pdf_falls_back_to_page_render(self):
        pdf_bytes = _build_blank_pdf_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "blank.pdf"
            pdf_path.write_bytes(pdf_bytes)
            result = pdf_import.convert_pdf_to_markdown(pdf_path)

        self.assertIn("pdf_assets/page_0001.png", result.resources)
        self.assertTrue(result.resources["pdf_assets/page_0001.png"].startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertIn("pdf_assets/page_0001.png", result.markdown)

    def test_repeated_header_footer_redacted_and_cross_page_sentence_merged(self):
        doc = pymupdf.open()
        try:
            body_pages = [
                "The history of numbers began with",
                "clay tablets and counting stones. Complete sentence ends here.",
                "Another independent paragraph on page three.",
                "Final page closing paragraph.",
            ]
            for idx, body_text in enumerate(body_pages, start=1):
                page = doc.new_page(width=595, height=842)
                # Repeated top header (within top 10%)
                page.insert_text((72, 38), f"Page {idx} | Book 5 | Draft Header", fontsize=9)
                # Main body
                page.insert_text((72, 160), body_text, fontsize=12)
                # Repeated bottom copyright block (within bottom 14%)
                page.insert_text((72, 785), "Copyright 2026 Draft Notice All Rights Reserved", fontsize=9)
                page.insert_text((72, 800), "Do not redistribute without permission.", fontsize=9)
            pdf_bytes = doc.tobytes()
        finally:
            doc.close()

        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "multipage.pdf"
            pdf_path.write_bytes(pdf_bytes)
            result = pdf_import.convert_pdf_to_markdown(pdf_path)

        self.assertNotIn("Draft Header", result.markdown)
        self.assertNotIn("Copyright 2026 Draft Notice", result.markdown)
        self.assertNotIn("Do not redistribute", result.markdown)
        self.assertIn("The history of numbers began with clay tablets and counting stones.", result.markdown)

    def test_merge_cross_page_paragraphs_cjk_and_boundaries(self):
        merged = pdf_import.merge_cross_page_paragraphs([
            "人类文明的记录不断发展。从甲",
            "骨、泥板、石板开始延续至今。",
            "## 下一节标题\n\n新章节内容。",
        ])
        self.assertIn("人类文明的记录不断发展。从甲骨、泥板、石板开始延续至今。", merged)
        self.assertIn("。\n\n## 下一节标题", merged)

        # Must not merge when previous page ends with sentence-ending punctuation or next is a list/image.
        kept_separate = pdf_import.merge_cross_page_paragraphs([
            "这一页以句号结尾。",
            "下一页是新的自然段。",
            "- 列表项不合并",
            "![图](pdf_assets/img_0001.png)",
        ])
        self.assertIn("这一页以句号结尾。\n\n下一页是新的自然段。", kept_separate)
        self.assertIn("下一页是新的自然段。\n\n- 列表项不合并", kept_separate)
        self.assertIn("- 列表项不合并\n\n![图](pdf_assets/img_0001.png)", kept_separate)

    def test_strip_picture_text_blocks_and_clean_markdown_artifacts(self):
        raw = (
            "![](pdf_assets/img_0001.png)\n\n"
            "<!-- Start of picture text -->\n"
            "乱序 碎片 文字 A B C\n"
            "图 2. 《统计至简》板块布局\n"
            "<!-- End of picture text -->\n\n"
            "<!-- Start of picture text -->\n"
            "图 1. 已有图题\n"
            "<!-- End of picture text -->\n\n"
            "图 1. 已有图题\n\n"
            "兼顾理论和实 ==践；在编程中学习数学== 。\n\n"
            "==◄ https://space.bilibili.com/513194466==\n"
            "▪ 联系邮箱 author@example.com 获取资料\n"
            "已有链接 [官网](https://example.com) 保持不变。\n\n"
            "知 识 孤 岛 与 根 基 ，人 类 持续 了 第 4 、 5 两章。\n\n"
            "```python\n"
            "if x == y:\n"
            "    url = 'https://raw.example.com'\n"
            "    s = '孤 岛'\n"
            "```\n"
            "行内代码 `a == b` 不应被修改。\n"
        )
        cleaned = pdf_import.clean_markdown_artifacts(pdf_import.strip_picture_text_blocks(raw))

        self.assertNotIn("Start of picture text", cleaned)
        self.assertNotIn("乱序", cleaned)
        self.assertIn("图 2. 《统计至简》板块布局", cleaned)
        self.assertEqual(cleaned.count("图 1. 已有图题"), 1)

        self.assertNotIn("==", cleaned.split("```python")[0])
        self.assertIn("if x == y:", cleaned)
        self.assertIn("`a == b`", cleaned)
        self.assertIn("- [https://space.bilibili.com/513194466](https://space.bilibili.com/513194466)", cleaned)
        self.assertIn("- 联系邮箱 [author@example.com](mailto:author@example.com) 获取资料", cleaned)
        self.assertIn("[官网](https://example.com)", cleaned)
        self.assertNotIn("[官网]([https://example.com]", cleaned)
        self.assertIn("知识孤岛与根基，人类持续了", cleaned)
        self.assertIn("s = '孤 岛'", cleaned)

    def test_sup_sub_restored_from_span_coordinates(self):
        doc = pymupdf.open()
        try:
            page = doc.new_page(width=595, height=842)
            # Normal baseline y=150, fontsize=12
            page.insert_text((72, 150), "Formula x", fontsize=12)
            # Superscript '2' smaller and raised
            page.insert_text((126, 144), "2", fontsize=7.5)
            page.insert_text((134, 150), " plus a", fontsize=12)
            # Subscript 'i' smaller and lowered
            page.insert_text((174, 154), "i", fontsize=7.5)
            page.insert_text((180, 150), " equals note", fontsize=12)
            # Superscript citation '[1]'
            page.insert_text((248, 144), "[1]", fontsize=7.5)
            page.insert_text((262, 150), " end.", fontsize=12)
            pdf_bytes = doc.tobytes()
        finally:
            doc.close()

        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "supsub.pdf"
            pdf_path.write_bytes(pdf_bytes)
            result = pdf_import.convert_pdf_to_markdown(pdf_path)

        self.assertIn("x<sup>2</sup>", result.markdown)
        self.assertIn("a<sub>i</sub>", result.markdown)
        self.assertIn("note<sup>[1]</sup>", result.markdown)

    def test_normalize_markdown_headings(self):
        raw = (
            "## 前言\n\n"
            "#### 感谢\n\n"
            "#### 本系列丛书提供的配套资源有以下几个，欢迎大家收藏使用：\n\n"
            "```markdown\n"
            "#### 代码块里的标题不动：\n"
            "```\n"
        )
        normalized = pdf_import.normalize_markdown_headings(raw)
        self.assertIn("## 前言", normalized)
        self.assertIn("### 感谢", normalized)
        self.assertNotIn("#### 本系列丛书", normalized)
        self.assertIn("本系列丛书提供的配套资源有以下几个，欢迎大家收藏使用：", normalized)
        self.assertIn("#### 代码块里的标题不动：", normalized)

    def test_late_h1_does_not_override_chapter_title(self):
        long_preface = ("这是一段很长的前言正文内容，用来模拟多页文档的开头部分。" * 30) + "\n\n"
        md_with_late_h1 = long_preface + "# 0.1 本册在全套丛书的定位\n\n正文。"
        title = FileImportService._extract_chapter_title(
            None,
            "Book5_Ch00_正文前__统计至简__鸢尾花书__从加减乘除到机器学习.pdf",
            markdown=md_with_late_h1,
        )
        self.assertEqual(title, "Book5 Ch00 正文前")

        # When an early h2 appears at the very start before a late h1, prefer the early h2.
        md_with_early_h2 = "Preface\n\n## 前言\n\n" + long_preface + "# 0.1 本册在全套丛书的定位\n"
        title_h2 = FileImportService._extract_chapter_title(
            None,
            "Book5_Ch00_正文前__统计至简.pdf",
            markdown=md_with_early_h2,
        )
        self.assertEqual(title_h2, "前言")

        # HTML soup fallback also ignores a late <h1>.
        soup = BeautifulSoup(f"<body><p>{long_preface}</p><h1>0.1 本册在全套丛书的定位</h1></body>", "html.parser")
        title_html = FileImportService._extract_chapter_title(
            None,
            "Book5_Ch00_正文前__统计至简.pdf",
            soup=soup,
        )
        self.assertEqual(title_html, "Book5 Ch00 正文前")


class PdfImportIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.root = base / "content"
        self.data = base / "data"
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.queue = ImportQueue(self.store, self.root)
        self.chapters = Chapters(self.store, self.root)
        self.cli = base / "fake-filee"
        self.cli.write_text(FAKE_CLI.replace("__PYTHON__", sys.executable).replace("__MODE__", "ok"))
        self.cli.chmod(0o755)
        self.env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli)})
        self.env.start()
        self.addCleanup(self.env.stop)
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)
        self.service = FileImportService(self.store, self.root, self.queue)
        self.source = SourceConfig("pdf-book", "统计至简", "", description="测试书", kind="book")
        self.store.save_source(self.source)
        self.rich_pdf_b64 = base64.b64encode(_build_rich_pdf_bytes()).decode()

    def test_source_import_preserves_bitmap_vector_and_form_xobject_images(self):
        for target in ("html", "md"):
            with self.subTest(target=target):
                task = self.service.submit({
                    "name": f"统计至简-{target}",
                    "filename": f"统计至简 {target}.pdf",
                    "target": target,
                    "data": self.rich_pdf_b64,
                })
                self.assertTrue(self.service.join(30), "PDF 导入超时")
                done = self.queue.get(task["id"])
                self.assertEqual(done["status"], "succeeded", done)

                source_id = done["sourceId"]
                folder = self.root / source_id
                manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
                page = manifest["pages"][0]
                html = (folder / page["local_path"]).read_text(encoding="utf-8")
                soup = BeautifulSoup(html, "html.parser")
                imgs = soup.find_all("img")
                self.assertGreaterEqual(len(imgs), 3, html)

                for img in imgs:
                    src = img.get("src", "")
                    self.assertTrue(src.startswith("../assets/"), src)
                    asset_file = (folder / "pages" / src).resolve()
                    self.assertTrue(asset_file.is_file(), asset_file)
                    self.assertTrue(asset_file.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))

                diagnostics = [d["code"] for d in self.store.list_diagnostics(task["id"])]
                self.assertNotIn("file_asset_missing", diagnostics)

                if target == "md":
                    body = self.chapters.body(source_id, page["id"])["body"]
                    self.assertIn('class="personal-markdown"', body)
                    self.assertIn(f"/content/{source_id}/assets/", body)
                    self.assertNotIn("pdf_assets/", body)
                    self.assertNotIn("file://", body)

    def test_chapter_import_preserves_bitmap_vector_and_form_xobject_images(self):
        for target in (None, "md", "html"):
            with self.subTest(target=target):
                payload = {
                    "filename": "统计至简 Preface.pdf",
                    "data": self.rich_pdf_b64,
                }
                if target is not None:
                    payload["target"] = target
                result = self.service.import_chapter(self.source.id, payload, self.chapters)
                self.assertEqual(result["sourceId"], self.source.id)
                self.assertGreaterEqual(result["assetCount"], 3)
                expected_format = "html" if target == "html" else "md"
                self.assertEqual(result["format"], expected_format)

                body = self.chapters.body(self.source.id, result["pageId"])["body"]
                soup = BeautifulSoup(body, "html.parser")
                imgs = soup.find_all("img")
                self.assertGreaterEqual(len(imgs), 3, body)

                prefix = f"/content/{self.source.id}/assets/"
                for img in imgs:
                    src = img.get("src", "")
                    self.assertTrue(src.startswith(prefix), src)
                    asset_name = src.removeprefix(prefix)
                    asset_file = self.root / self.source.id / "assets" / asset_name
                    self.assertTrue(asset_file.is_file(), asset_file)
                    self.assertTrue(asset_file.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))

                if expected_format == "md":
                    self.assertIn('class="personal-markdown"', body)
                    self.assertNotIn("pdf_assets/", body)
                    self.assertNotIn("file://", body)
                    # Verify markdown data-markdown attribute also points to /content/<id>/assets/
                    self.assertRegex(body, re.escape(prefix))

    def test_fallback_to_filee_when_pymupdf_unavailable_or_errors(self):
        for error in (
            pdf_import.PdfImportUnavailableError("no pymupdf"),
            pdf_import.PdfImportError("corrupt pdf"),
        ):
            with self.subTest(error=type(error).__name__):
                with patch("server.file_import.convert_pdf_to_markdown", side_effect=error):
                    # Path A: source-level import falls back to FileeConverter
                    task = self.service.submit({
                        "name": "回退测试",
                        "filename": "fallback.pdf",
                        "data": self.rich_pdf_b64,
                    })
                    self.assertTrue(self.service.join(30))
                    done = self.queue.get(task["id"])
                    self.assertEqual(done["status"], "succeeded", done)
                    folder = self.root / done["sourceId"]
                    page_html = next((folder / "pages").iterdir()).read_text(encoding="utf-8")
                    self.assertIn("正文", page_html)

                    # Path B: chapter-level import falls back to FileeConverter
                    chapter = self.service.import_chapter(
                        self.source.id,
                        {"filename": "fallback-chapter.pdf", "data": self.rich_pdf_b64},
                        self.chapters,
                    )
                    chapter_body = self.chapters.body(self.source.id, chapter["pageId"])["body"]
                    self.assertIn("正文", chapter_body)


if __name__ == "__main__":
    unittest.main()
