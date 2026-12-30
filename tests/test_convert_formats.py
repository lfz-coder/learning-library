"""Capability matrix: cross-platform built-in engines, pandoc detection, caching and modes."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from server import convert_formats


class ConvertFormatsTests(unittest.TestCase):
    def setUp(self):
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)

    def test_formats_endpoint_lists_every_accepted_extension(self):
        payload = convert_formats.formats_payload()
        self.assertEqual(payload, {
            "enabled": True,
            "sources": ["docx", "pdf", "epub", "md", "markdown", "txt", "html", "htm", "drawio", "zip"],
            "ingestTargets": ["html", "md"],
            "downloadTargets": ["pdf", "docx", "epub", "txt", "html", "md"],
        })

    def test_targets_are_split_by_mode_and_report_builtin_source(self):
        with patch.object(
            convert_formats,
            "available_engines",
            return_value={
                "pymupdf": True,
                "pymupdf4llm": True,
                "docx": True,
                "epub": True,
                "mistune": True,
                "pandoc": False,
            },
        ):
            convert_formats.reset_cache()
            payload = convert_formats.capabilities("docx")

        self.assertEqual(payload["ext"], "docx")
        self.assertEqual(payload["format"], "docx")
        self.assertEqual(payload["name"], "DOCX")
        self.assertTrue(payload["enabled"])
        self.assertEqual(payload["source"], "builtin")
        self.assertEqual(payload["targets"], [
            {"id": "html", "label": "HTML", "mode": "ingest"},
            {"id": "md", "label": "MD", "mode": "ingest"},
            {"id": "pdf", "label": "PDF", "mode": "download"},
            {"id": "docx", "label": "DOCX", "mode": "download"},
            {"id": "epub", "label": "EPUB", "mode": "download"},
            {"id": "txt", "label": "TXT", "mode": "download"},
        ])

    def test_missing_optional_engines_filter_targets_accurately(self):
        with patch.object(
            convert_formats,
            "available_engines",
            return_value={
                "pymupdf": False,
                "pymupdf4llm": False,
                "docx": False,
                "epub": False,
                "mistune": True,
                "pandoc": False,
            },
        ):
            convert_formats.reset_cache()
            docx_caps = convert_formats.capabilities("docx")
            pdf_caps = convert_formats.capabilities("pdf")

        ids = [item["id"] for item in docx_caps["targets"]]
        self.assertEqual(ids, ["html", "md", "txt"])
        self.assertEqual(pdf_caps["targets"], [])

    def test_pandoc_enables_docx_and_epub_exports_even_without_python_writers(self):
        with patch.object(
            convert_formats,
            "available_engines",
            return_value={
                "pymupdf": False,
                "pymupdf4llm": False,
                "docx": False,
                "epub": False,
                "mistune": True,
                "pandoc": True,
            },
        ):
            convert_formats.reset_cache()
            md_caps = convert_formats.capabilities("md")

        ids = [item["id"] for item in md_caps["targets"]]
        self.assertIn("docx", ids)
        self.assertIn("epub", ids)
        self.assertNotIn("pdf", ids)

    def test_markdown_and_html_aliases_and_bypass_targets(self):
        self.assertEqual(convert_formats.capabilities("markdown")["format"], "md")
        self.assertEqual(convert_formats.capabilities("htm")["format"], "html")
        self.assertIn("md", convert_formats.ingest_targets_for("md"))
        self.assertIn("html", convert_formats.ingest_targets_for("html"))
        self.assertNotIn("md", convert_formats.conversion_targets_for("md"))
        self.assertNotIn("html", convert_formats.conversion_targets_for("html"))

    def test_unknown_extension_never_raises(self):
        self.assertEqual(convert_formats.capabilities("rtf"), {"ext": "rtf", "enabled": True, "targets": []})
        self.assertEqual(convert_formats.capabilities("hwpx"), {"ext": "hwpx", "enabled": True, "targets": []})
        self.assertEqual(convert_formats.capabilities(None), {"ext": "", "enabled": True, "targets": []})

    def test_engine_lookup_is_cached_until_reset(self):
        calls = 0

        def fake_engines():
            nonlocal calls
            calls += 1
            return {
                "pymupdf": True,
                "pymupdf4llm": True,
                "docx": True,
                "epub": True,
                "mistune": True,
                "pandoc": False,
            }

        with patch.object(convert_formats, "available_engines", fake_engines):
            convert_formats.reset_cache()
            convert_formats.capabilities("docx")
            convert_formats.capabilities("md")
            self.assertEqual(calls, 1)
            convert_formats.reset_cache()
            convert_formats.capabilities("docx")
            self.assertEqual(calls, 2)

    def test_pandoc_path_honors_env_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_pandoc = Path(tmp) / "pandoc"
            fake_pandoc.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake_pandoc.chmod(0o755)
            with patch.dict(os.environ, {"LEARNING_PANDOC_PATH": str(fake_pandoc)}):
                self.assertEqual(convert_formats.pandoc_path(), fake_pandoc.resolve())
                self.assertTrue(convert_formats.has_pandoc())


if __name__ == "__main__":
    unittest.main()
