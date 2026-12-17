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
        for target in (None, "md"):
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
                self.assertEqual(result["format"], "md" if target == "md" else "html")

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

                if target == "md":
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
