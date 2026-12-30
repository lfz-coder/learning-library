"""Regression tests for Import Batch 3 fixes (P0-8, P1-3..P1-5, P1-8, P2-2..P2-5)."""
from __future__ import annotations

import base64
import io
import json
import os
import stat
import tempfile
import threading
import unittest
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from server import backup, convert_formats, doc_converter, file_import, import_server, media_inspect, pdf_import, video_import
from server.backup import import_single_source_zip, restore_backup_zip
from server.chapters import Chapters
from server.doc_converter import (
    convert_docx,
    convert_epub_chapters,
    markdown_to_html,
    strip_yaml_frontmatter,
)
from server.exporter import export_source_zip
from server.file_import import FileImportService, _safe_filename
from server.import_queue import ImportQueue
from server.media_inspect import GenericMediaImporter, _build_sniff_launch_candidates
from server.models import FILE_SOURCE_KIND, ImportProgress, SourceConfig
from server.pdf_import import convert_pdf_to_markdown
from server.portable import resolve_storage_layout
from server.search_index import SearchIndex
from server.snapshots import published_attempt
from server.task_store import TaskStore

_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _make_minimal_docx(
    document_xml: str,
    *,
    styles_xml: str | None = None,
    numbering_xml: str | None = None,
    rels_xml: str | None = None,
    media: dict[str, bytes] | None = None,
) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", document_xml.encode("utf-8"))
        if styles_xml is not None:
            zf.writestr("word/styles.xml", styles_xml.encode("utf-8"))
        if numbering_xml is not None:
            zf.writestr("word/numbering.xml", numbering_xml.encode("utf-8"))
        if rels_xml is not None:
            zf.writestr("word/_rels/document.xml.rels", rels_xml.encode("utf-8"))
        for rel_name, blob in (media or {}).items():
            zf.writestr(f"word/{rel_name.lstrip('/')}", blob)
    return buf.getvalue()


def _make_multi_chapter_epub(*, with_svg_cover: bool = False) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        cover_item = '<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>' if with_svg_cover else ""
        cover_ref = '<itemref idref="cover"/>' if with_svg_cover else ""
        cover_imgs = (
            '<item id="img1" href="images/cover1.png" media-type="image/png"/>'
            '<item id="img2" href="images/cover2.png" media-type="image/png"/>'
            if with_svg_cover
            else ""
        )
        zf.writestr(
            "OEBPS/content.opf",
            f"""<?xml version="1.0" encoding="utf-8"?>
            <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
              <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试电子书</dc:title></metadata>
              <manifest>
                <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
                <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
                {cover_item}
                <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
                <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
                {cover_imgs}
              </manifest>
              <spine toc="ncx">
                {cover_ref}
                <itemref idref="ch1"/>
                <itemref idref="ch2"/>
              </spine>
            </package>""",
        )
        zf.writestr(
            "OEBPS/toc.ncx",
            """<?xml version="1.0" encoding="utf-8"?>
            <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
              <navMap>
                <navPoint id="np1" playOrder="1"><navLabel><text>第一章 引言</text></navLabel><content src="text/ch1.xhtml"/></navPoint>
                <navPoint id="np2" playOrder="2"><navLabel><text>第二章 深入原理</text></navLabel><content src="text/ch2.xhtml"/></navPoint>
              </navMap>
            </ncx>""",
        )
        zf.writestr(
            "OEBPS/nav.xhtml",
            """<html xmlns="http://www.w3.org/1999/xhtml"><body><nav epub:type="toc"><ol>
            <li><a href="text/ch1.xhtml">第一章 引言</a></li>
            <li><a href="text/ch2.xhtml">第二章 深入原理</a></li>
            </ol></nav></body></html>""",
        )
        if with_svg_cover:
            zf.writestr("OEBPS/images/cover1.png", _TINY_PNG)
            zf.writestr("OEBPS/images/cover2.png", _TINY_PNG)
            zf.writestr(
                "OEBPS/cover.xhtml",
                """<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
                <body>
                  <svg viewBox="0 0 100 100">
                    <image xlink:href="images/cover1.png" width="50" height="50"/>
                    <image href="images/cover2.png" width="50" height="50"/>
                  </svg>
                </body></html>""",
            )
        zf.writestr(
            "OEBPS/text/ch1.xhtml",
            "<html><body><h1>第一章</h1><p>EPUB 第一章正文内容，包含独特关键词 AlphaToken。</p></body></html>",
        )
        zf.writestr(
            "OEBPS/text/ch2.xhtml",
            "<html><body><h1>第二章</h1><p>EPUB 第二章正文内容，包含独特关键词 BetaToken。</p></body></html>",
        )
    return buf.getvalue()


def _make_pdf_with_outline(page_texts: list[str], toc: list[list] | None = None) -> bytes:
    import pymupdf

    doc = pymupdf.open()
    for text in page_texts:
        page = doc.new_page()
        if text:
            page.insert_text((72, 72), text, fontsize=12)
    if toc:
        doc.set_toc(toc)
    data = doc.tobytes()
    doc.close()
    return data


class Batch3FileImportBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="ll-batch3-")
        self.base = Path(self._tmp.name)
        self.data = self.base / "data"
        self.root = self.base / "content"
        self.uploads = self.base / "cache" / "uploads"
        self.data.mkdir(parents=True)
        self.root.mkdir(parents=True)
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.search = SearchIndex(self.store, self.chapters, self.root)
        self.store.search_index = self.search
        self.mutations: list[str] = []
        self.queue = ImportQueue(self.store, self.root, on_mutation=self.mutations.append)
        self.service = FileImportService(self.store, self.root, self.queue, uploads_dir=self.uploads)
        self.addCleanup(self._tmp.cleanup)

    def _submit_and_wait(self, filename: str, raw: bytes, **extra) -> dict:
        payload = {
            "filename": filename,
            "data": base64.b64encode(raw).decode("ascii"),
            **extra,
        }
        task = self.service.submit(payload)
        self.assertTrue(self.service.join(30), f"Timed out waiting for {filename}")
        return self.queue.get(task["id"])


class P08TxtAndSingleSourceZipTests(Batch3FileImportBase):
    """P0-8: PC .txt support (UTF-8/GBK) + single-source offline ZIP import & security guards."""

    def test_pc_txt_import_utf8_and_gbk_new_source_and_append_chapter(self):
        caps = convert_formats.capabilities("txt")
        self.assertIn("txt", convert_formats.SOURCES)
        self.assertIn("html", [t["id"] for t in caps["targets"]])
        self.assertIn("md", [t["id"] for t in caps["targets"]])

        # 1. GBK .txt as new source (target=md)
        gbk_bytes = "第一章 简介\r\n\r\n这是 GBK 编码的纯文本内容，用于测试编码自动探测 TxtUniqueGbk。\r\n".encode("gb18030")
        done = self._submit_and_wait("gbk-notes.txt", gbk_bytes, target="md")
        self.assertEqual(done["status"], "succeeded", done)
        sid = done["sourceId"]
        pages = self.chapters.list(sid)["pages"]
        self.assertEqual(len(pages), 1)
        body = self.chapters.body(sid, pages[0]["id"])["body"]
        self.assertIn("TxtUniqueGbk", body)
        self.assertIn("这是 GBK 编码的纯文本内容", body)
        self.assertIn("personal-markdown", body)

        # FTS5 indexed
        hits = self.search.search("TxtUniqueGbk", source_id=sid)["items"]
        self.assertTrue(any(h["sourceId"] == sid for h in hits))

        # 2. UTF-8 .txt appended as chapter to existing source
        utf8_bytes = "追加章节段落内容 AppendTxtUnique。\n第二行内容。".encode("utf-8")
        appended = self.service.import_chapter(
            sid,
            {"filename": "extra.txt", "data": base64.b64encode(utf8_bytes).decode("ascii")},
            self.chapters,
        )
        self.assertEqual(appended["format"], "md")
        app_body = self.chapters.body(sid, appended["pageId"])["body"]
        self.assertIn("AppendTxtUnique", app_body)

    def test_single_source_manifest_zip_import_via_restore_and_file_import_with_fts_and_dirty(self):
        # Build a single-source offline ZIP containing manifest.json + pages/ + assets/
        zip_path = self.base / "single-manifest.zip"
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            manifest = {
                "sourceId": "offline-manifest-src",
                "sourceName": "离线单源手册",
                "pages": [
                    {
                        "id": "p-intro",
                        "title": "离线导论",
                        "localPath": "pages/p-intro.html",
                        "order": 0,
                    },
                    {
                        "id": "p-deep",
                        "title": "离线进阶",
                        "localPath": "pages/p-deep.html",
                        "order": 1,
                    },
                ],
            }
            zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
            zf.writestr("pages/p-intro.html", '<h1>离线导论</h1><p>ManifestZipSearchOne</p><img src="../assets/fig.png"/>')
            zf.writestr("pages/p-deep.html", "<h1>离线进阶</h1><p>ManifestZipSearchTwo</p>")
            zf.writestr("assets/fig.png", _TINY_PNG)

        # 1. Via restore_backup_zip (auto-detects manifest.json instead of backup.json)
        res = restore_backup_zip(self.store, self.root, zip_path)
        self.assertEqual(res["format"], "single-source-zip")
        self.assertEqual(res["sourceId"], "offline-manifest-src")
        self.assertEqual(res["pagesImported"], 2)
        self.assertEqual(res["assetsImported"], 1)
        self.assertTrue((self.root / "offline-manifest-src" / "manifest.json").is_file())
        self.assertTrue((self.root / "offline-manifest-src" / "pages" / "p-intro.html").is_file())
        self.assertTrue((self.root / "offline-manifest-src" / "assets" / "fig.png").is_file())
        self.assertIsNotNone(self.store.get_source("offline-manifest-src"))
        self.assertEqual(len(self.chapters.list("offline-manifest-src")["pages"]), 2)
        hits = self.search.search("ManifestZipSearchTwo", source_id="offline-manifest-src")["items"]
        self.assertEqual(len(hits), 1)

        # 2. Via FileImportService.submit (file import entry, allocates unique id when colliding & marks dirty)
        self.mutations.clear()
        done = self._submit_and_wait("single-manifest.zip", zip_path.read_bytes(), target="html")
        self.assertEqual(done["status"], "succeeded", done)
        new_sid = done["sourceId"]
        self.assertNotEqual(new_sid, "offline-manifest-src")
        self.assertEqual(len(self.chapters.list(new_sid)["pages"]), 2)
        self.assertTrue(any(m in ("single_source_zip_import", "import_succeeded") for m in self.mutations))

        # 3. Roundtrip export_source_zip -> import_single_source_zip
        _, exported_bytes = export_source_zip(self.store, self.chapters, "offline-manifest-src")
        exp_zip = self.base / "exported-md-pkg.zip"
        exp_zip.write_bytes(exported_bytes)
        dirty_marks: list[str] = []
        md_res = import_single_source_zip(
            self.store,
            self.root,
            exp_zip,
            filename="exported-md-pkg.zip",
            preserve_source_id=False,
            on_mutation=dirty_marks.append,
        )
        self.assertEqual(md_res["pagesImported"], 2)
        self.assertIn("single_source_zip_import", dirty_marks)

    def test_single_source_zip_blocks_zip_slip_symlink_bomb_and_uncontrolled_source_files(self):
        # 1. Zip Slip
        slip = self.base / "slip.zip"
        with zipfile.ZipFile(slip, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
            zf.writestr("pages/p1.html", "<p>ok</p>")
            zf.writestr("../escape.txt", "evil")
        with self.assertRaisesRegex(ValueError, "穿越"):
            import_single_source_zip(self.store, self.root, slip)

        # 2. Symlink
        sym = self.base / "sym.zip"
        with zipfile.ZipFile(sym, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
            info = zipfile.ZipInfo("pages/p1.html")
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, "/etc/passwd")
        with self.assertRaisesRegex(ValueError, "符号链接"):
            import_single_source_zip(self.store, self.root, sym)

        # 3. Zip Bomb (real decompressed byte cap + file count cap)
        bomb = self.base / "bomb.zip"
        with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
            zf.writestr("pages/p1.html", "<p>" + ("A" * 20000) + "</p>")
        with self.assertRaisesRegex(ValueError, "上限"):
            import_single_source_zip(self.store, self.root, bomb, max_uncompressed_bytes=4096)
        with self.assertRaisesRegex(ValueError, "文件数"):
            import_single_source_zip(self.store, self.root, bomb, max_files=1)

        # 4. Uncontrolled non-HTML file in source/ is rejected
        bad_src = self.base / "bad-source.zip"
        with zipfile.ZipFile(bad_src, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
            zf.writestr("pages/p1.html", "<p>ok</p>")
            zf.writestr("source/evil.js", "alert(1)")
        with self.assertRaisesRegex(ValueError, "source/"):
            import_single_source_zip(self.store, self.root, bad_src)


class P13MultiChapterSplittingTests(Batch3FileImportBase):
    """P1-3: PC multi-chapter splitting for EPUB, PDF (outline & >20p), DOCX, and Long Markdown."""

    def test_epub_splits_by_spine_and_ncx_nav_titles_with_fts_and_dirty(self):
        epub_bytes = _make_multi_chapter_epub()
        self.mutations.clear()
        done = self._submit_and_wait("book.epub", epub_bytes, target="html")
        self.assertEqual(done["status"], "succeeded", done)
        sid = done["sourceId"]
        pages = self.chapters.list(sid)["pages"]
        self.assertEqual(len(pages), 2)
        self.assertEqual([p["title"] for p in pages], ["第一章 引言", "第二章 深入原理"])
        self.assertIn("import_succeeded", self.mutations)
        manifest = json.loads((self.root / sid / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(len(manifest["pages"]), 2)
        self.assertTrue(self.search.search("BetaToken", source_id=sid)["items"])

    def test_pdf_splits_by_outline_and_by_20_page_chunks_and_attaches_truncation_notice_to_last_chapter(self):
        # 1. Outline bookmarks -> multi-chapter
        outline_pdf = _make_pdf_with_outline(
            ["Chapter 1 overview text here.", "Chapter 1 page 2 details.", "Chapter 2 architecture text here.", "Chapter 2 conclusion."],
            toc=[[1, "第一章 概览", 1], [1, "第二章 架构", 3]],
        )
        done = self._submit_and_wait("outlined.pdf", outline_pdf, target="md")
        self.assertEqual(done["status"], "succeeded", done)
        pages = self.chapters.list(done["sourceId"])["pages"]
        self.assertEqual(len(pages), 2)
        self.assertEqual([p["title"] for p in pages], ["第一章 概览", "第二章 架构"])

        # Appending same PDF via import_chapter MUST remain a single chapter
        appended = self.service.import_chapter(
            done["sourceId"],
            {"filename": "outlined.pdf", "data": base64.b64encode(outline_pdf).decode("ascii")},
            self.chapters,
        )
        self.assertEqual(len(self.chapters.list(done["sourceId"])["pages"]), 3)
        self.assertTrue(appended["pageId"])

        # 2. No outline & > 20 pages -> chunked into 20-page chapters
        chunk_pdf = _make_pdf_with_outline([f"Page {i} content body line." for i in range(1, 25)])
        done_chunk = self._submit_and_wait("long24.pdf", chunk_pdf, target="md")
        self.assertEqual(done_chunk["status"], "succeeded", done_chunk)
        chunk_pages = self.chapters.list(done_chunk["sourceId"])["pages"]
        self.assertEqual(len(chunk_pages), 2)
        self.assertIn("1-20", chunk_pages[0]["title"])
        self.assertIn("21-24", chunk_pages[1]["title"])

        # 3. Scanned PDF truncated under multi-chapter keeps truncation notice on LAST chapter
        scanned_pdf = _make_pdf_with_outline([""] * 6)
        with patch.object(pdf_import, "MAX_FALLBACK_PAGES", 4), patch.object(pdf_import, "PDF_CHUNK_PAGES", 2):
            res = convert_pdf_to_markdown(self._write_tmp("scan6.pdf", scanned_pdf))
            self.assertEqual(len(res.chapters), 2)
            self.assertIn("扫描件页数截断提示", res.chapters[-1][1])
            self.assertNotIn("扫描件页数截断提示", res.chapters[0][1])

    def _write_tmp(self, name: str, data: bytes) -> Path:
        p = self.base / name
        p.write_bytes(data)
        return p

    def test_docx_and_markdown_split_only_when_at_least_two_h1(self):
        # 1. Long Markdown with 2 H1s (+ fake # inside code fence) -> 2 chapters
        md_multi = (
            "---\ntitle: 架构笔记\n---\n"
            "# 第一部分 基础\n\n内容一。\n\n```python\n# not a heading\nx = 1\n```\n\n"
            "# 第二部分 进阶\n\n内容二 UniqueMdSecond。\n"
        )
        done_md = self._submit_and_wait("multi.md", md_multi.encode("utf-8"), target="md")
        self.assertEqual(done_md["status"], "succeeded", done_md)
        md_pages = self.chapters.list(done_md["sourceId"])["pages"]
        self.assertEqual([p["title"] for p in md_pages], ["第一部分 基础", "第二部分 进阶"])
        self.assertTrue(self.search.search("UniqueMdSecond", source_id=done_md["sourceId"])["items"])

        # 2. Short Markdown with only 1 H1 -> stays single chapter
        md_single = "# 唯一标题\n\n短文正文。\n"
        done_single = self._submit_and_wait("single.md", md_single.encode("utf-8"), target="md")
        self.assertEqual(len(self.chapters.list(done_single["sourceId"])["pages"]), 1)

        # 3. DOCX with 2 H1s -> 2 chapters
        w_ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        docx_multi = _make_minimal_docx(
            f'<w:document xmlns:w="{w_ns}"><w:body>'
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>DOCX 第一章</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>第一章内容。</w:t></w:r></w:p>'
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>DOCX 第二章</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>第二章内容。</w:t></w:r></w:p>'
            "</w:body></w:document>"
        )
        done_docx = self._submit_and_wait("multi.docx", docx_multi, target="md")
        self.assertEqual(done_docx["status"], "succeeded", done_docx)
        docx_pages = self.chapters.list(done_docx["sourceId"])["pages"]
        self.assertEqual([p["title"] for p in docx_pages], ["DOCX 第一章", "DOCX 第二章"])


class P14DocxSixFixesTests(unittest.TestCase):
    """P1-4: Verify all 6 pure-Python DOCX XML converter fixes."""

    def test_all_six_docx_xml_fixes(self):
        w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        a = "http://schemas.openxmlformats.org/drawingml/2006/main"
        r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        v = "urn:schemas-microsoft-com:vml"
        mc = "http://schemas.openxmlformats.org/markup-compatibility/2006"

        styles_xml = f"""<w:styles xmlns:w="{w}">
          <w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style>
          <w:style w:type="paragraph" w:styleId="CustomSub">
            <w:name w:val="My Custom Sub"/>
            <w:basedOn w:val="BaseOutline"/>
          </w:style>
          <w:style w:type="paragraph" w:styleId="BaseOutline">
            <w:pPr><w:outlineLvl w:val="2"/></w:pPr>
          </w:style>
          <w:style w:type="paragraph" w:styleId="ZHHeading">
            <w:name w:val="标题 2"/>
          </w:style>
        </w:styles>"""

        numbering_xml = f"""<w:numbering xmlns:w="{w}">
          <w:abstractNum w:abstractNumId="10">
            <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
            <w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl>
          </w:abstractNum>
          <w:abstractNum w:abstractNumId="20">
            <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl>
          </w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num>
          <w:num w:numId="2"><w:abstractNumId w:val="20"/></w:num>
        </w:numbering>"""

        rels_xml = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/inline.png"/>'
            '<Relationship Id="rIdVml1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/vml.png"/>'
            "</Relationships>"
        )

        document_xml = f"""<w:document xmlns:w="{w}" xmlns:a="{a}" xmlns:r="{r}" xmlns:v="{v}" xmlns:mc="{mc}">
          <w:body>
            <!-- Fix 1: boolean w:val="0"/"false"/"none" must NOT apply formatting -->
            <w:p>
              <w:r><w:rPr><w:b w:val="0"/><w:i w:val="false"/><w:u w:val="none"/><w:strike w:val="0"/></w:rPr><w:t>PLAIN_TEXT</w:t></w:r>
              <w:r><w:rPr><w:b/><w:i w:val="1"/></w:rPr><w:t>BOLD_ITALIC</w:t></w:r>
            </w:p>
            <!-- Fix 2: styles.xml basedOn + outlineLvl + numeric "1" + Chinese "标题 2" -->
            <w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>数字一级标题</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="ZHHeading"/></w:pPr><w:r><w:t>中文二级标题</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="CustomSub"/></w:pPr><w:r><w:t>继承三级标题</w:t></w:r></w:p>
            <!-- Fix 3: numbering.xml ordered vs unordered + nested level -->
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>有序项一</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>嵌套无序子项</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>顶级无序项</w:t></w:r></w:p>
            <!-- Fix 4: nested w:txbxContent inside w:p/w:r/w:drawing (with AlternateContent dedup) -->
            <w:p>
              <w:r>
                <mc:AlternateContent>
                  <mc:Choice><w:drawing><w:txbxContent><w:p><w:r><w:t>文本框内容仅一次</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice>
                  <mc:Fallback><w:pict><w:txbxContent><w:p><w:r><w:t>文本框内容仅一次</w:t></w:r></w:p></w:txbxContent></w:pict></mc:Fallback>
                </mc:AlternateContent>
              </w:r>
            </w:p>
            <!-- Fix 5: legacy VML v:imagedata -->
            <w:p><w:r><w:pict><v:shape><v:imagedata r:id="rIdVml1"/></v:shape></w:pict></w:r></w:p>
            <!-- Fix 6: exact run child order: text before -> image -> text after -->
            <w:p>
              <w:r>
                <w:t>BEFORE_IMG</w:t>
                <w:drawing><a:blip r:embed="rIdImg1"/></w:drawing>
                <w:t>AFTER_IMG</w:t>
              </w:r>
            </w:p>
          </w:body>
        </w:document>"""

        docx_bytes = _make_minimal_docx(
            document_xml,
            styles_xml=styles_xml,
            numbering_xml=numbering_xml,
            rels_xml=rels_xml,
            media={"media/inline.png": _TINY_PNG, "media/vml.png": _TINY_PNG},
        )
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "six_fixes.docx"
            path.write_bytes(docx_bytes)
            html_bytes, resources = convert_docx(path, "html")
            md_bytes, _ = convert_docx(path, "md")
        html_out = html_bytes.decode("utf-8")
        md_out = md_bytes.decode("utf-8")

        # 1. Boolean off vs on
        self.assertIn("PLAIN_TEXT", html_out)
        self.assertNotIn("<strong>PLAIN_TEXT</strong>", html_out)
        self.assertNotIn("<em>PLAIN_TEXT</em>", html_out)
        self.assertNotIn("<u>PLAIN_TEXT</u>", html_out)
        self.assertNotIn("<del>PLAIN_TEXT</del>", html_out)
        self.assertIn("<em><strong>BOLD_ITALIC</strong></em>", html_out)

        # 2. Styles & outlineLvl
        self.assertIn("<h1>数字一级标题</h1>", html_out)
        self.assertIn("<h2>中文二级标题</h2>", html_out)
        self.assertIn("<h3>继承三级标题</h3>", html_out)

        # 3. Ordered + legally nested unordered list inside <li>, preserved in BOTH html and default md
        self.assertIn("<ol>\n<li>有序项一\n<ul>\n<li>嵌套无序子项\n</li>\n</ul>\n</li>\n</ol>", html_out)
        self.assertIn("<ul>\n<li>顶级无序项\n</li>\n</ul>", html_out)
        self.assertIn("1. 有序项一", md_out)
        self.assertIn("嵌套无序子项", md_out)
        self.assertIn("- 顶级无序项", md_out)

        # 4. Textbox extracted exactly once
        self.assertEqual(html_out.count("文本框内容仅一次"), 1)
        self.assertIn("<blockquote>", html_out)

        # 5. VML image extracted
        self.assertIn('src="media/vml.png"', html_out)
        self.assertIn("media/vml.png", resources)

        # 6. Inline text + image + text order preserved
        idx_before = html_out.index("BEFORE_IMG")
        idx_img = html_out.index('src="media/inline.png"')
        idx_after = html_out.index("AFTER_IMG")
        self.assertLess(idx_before, idx_img)
        self.assertLess(idx_img, idx_after)


class P15MarkdownRefinementTests(Batch3FileImportBase):
    """P1-5: YAML frontmatter strip + math underscore protection + currency guard + dedup missing image warnings."""

    def test_frontmatter_strip_math_protection_and_currency_guard(self):
        raw = (
            "---\n"
            'title: "前沿公式笔记"\n'
            "tags: [math, ml]\n"
            "---\n\n"
            "行内公式 $a_1 + b_2 = c_3$ 与块级公式：\n\n"
            "$$\n\\sum_{i=1}^n x_i y_i\n$$\n\n"
            "普通价格是 $10 和 $20 元，或者 $5.99 to $9.99。\n"
        )
        meta, body = strip_yaml_frontmatter(raw)
        self.assertEqual(meta.get("title"), "前沿公式笔记")
        self.assertNotIn("tags:", body)

        rendered = markdown_to_html(raw)
        self.assertNotIn("title:", rendered)
        self.assertNotIn("<hr", rendered)
        # Math underscores must NOT be turned into <em> tags
        self.assertIn("$a_1 + b_2 = c_3$", rendered)
        self.assertNotIn("<em>1 + b</em>", rendered)
        self.assertIn("x_i y_i", rendered)
        self.assertNotIn("<em>i y</em>", rendered)
        # Ordinary currency must remain literal and intact
        self.assertIn("$10 和 $20", rendered)
        self.assertIn("$5.99 to $9.99", rendered)

    def test_markdown_import_uses_frontmatter_title_and_deduplicates_missing_image_diagnostics(self):
        md = "---\ntitle: Frontmatter主标题\n---\n\n正文引用缺失本地图 ![图](./images/missing.png)\n"
        done = self._submit_and_wait("note.md", md.encode("utf-8"), target="md")
        self.assertEqual(done["status"], "succeeded", done)
        sid = done["sourceId"]
        pages = self.chapters.list(sid)["pages"]
        self.assertEqual(pages[0]["title"], "Frontmatter主标题")
        diags = [d for d in self.store.list_diagnostics(done["id"]) if d["code"] == "file_asset_missing"]
        self.assertLessEqual(len(diags), 1, f"Expected deduplicated warning, got {diags}")


class P18MediaRobustnessTests(Batch3FileImportBase):
    """P1-8: Chrome/Edge sniff reuse, manifest checkpoint fields, 2GB max cap & disk-space pre-check."""

    def test_playwright_sniff_reuses_system_browser_detection(self):
        fake_chrome = self.base / "Google Chrome"
        fake_chrome.write_bytes(b"#!/bin/sh\n")
        with patch.object(media_inspect, "resolve_bundled_chromium", return_value=None), \
             patch.object(media_inspect.BrowserSession, "_find_system_browser", return_value=(fake_chrome, "chrome")):
            cands = _build_sniff_launch_candidates(proxy="http://127.0.0.1:7890")
        self.assertGreaterEqual(len(cands), 2)
        self.assertEqual(cands[0].get("executable_path"), str(fake_chrome))
        self.assertEqual(cands[0].get("proxy"), {"server": "http://127.0.0.1:7890"})
        self.assertIn("--mute-audio", cands[0].get("args", []))

    def test_generic_media_importer_manifest_includes_checkpoint_fields(self):
        source = SourceConfig("media-src-1", "测试视频源", "https://example.com/v.mp4")
        self.store.save_source(source)
        progress = ImportProgress("task-media-1", source.id, status="running", attempt=3, source=source.as_dict())
        importer = GenericMediaImporter(
            source,
            self.root,
            progress,
            threading.Event(),
            self.store,
            progress_lock=threading.RLock(),
        )
        importer._save_chapter(source.homepage, "测试视频", "<main><h1>测试视频</h1></main>")
        manifest = json.loads((self.root / source.id / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest.get("sourceId"), source.id)
        self.assertEqual(manifest.get("importTaskId"), "task-media-1")
        self.assertEqual(manifest.get("importAttempt"), 3)
        self.assertTrue(published_attempt(self.root / source.id, progress))

    def test_stream_download_enforces_max_bytes_and_disk_space_precheck(self):
        payload = b"X" * 4096

        class _MediaHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                if self.path == "/sized":
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    # Unknown length stream (HTTP/1.0 close)
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.end_headers()
                    for _ in range(4):
                        self.wfile.write(b"Y" * 1024)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _MediaHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        cancel = threading.Event()
        dest = self.base / "dl.mp4"
        # First confirm SSRF guard blocks loopback by default
        with self.assertRaises(ValueError):
            video_import._stream_download(
                f"http://127.0.0.1:{port}/sized",
                dest,
                cookies=None,
                referer="",
                proxy="",
                timeout=5.0,
                cancel_event=cancel,
                retries=0,
                min_free_bytes=0,
            )

        with (
            patch.dict(os.environ, {"LEARNING_MEDIA_MAX_BYTES": "2048"}),
            patch("server.video_import.validate_url", side_effect=lambda u, **_kw: (u, [])),
            patch("server.video_import._build_opener", side_effect=lambda _p="": urllib.request.build_opener()),
        ):
            self.assertEqual(video_import.get_max_media_download_bytes(), 2048)
            # 1. Content-Length pre-check rejects > 2048
            with self.assertRaisesRegex(ValueError, "体积上限"):
                video_import._stream_download(
                    f"http://127.0.0.1:{port}/sized",
                    dest,
                    cookies=None,
                    referer="",
                    proxy="",
                    timeout=5.0,
                    cancel_event=cancel,
                    retries=0,
                    min_free_bytes=0,
                )
            # 2. Streaming chunk check aborts unknown-length response > 2048 and removes partial file
            with self.assertRaisesRegex(ValueError, "体积上限"):
                video_import._stream_download(
                    f"http://127.0.0.1:{port}/chunked",
                    dest,
                    cookies=None,
                    referer="",
                    proxy="",
                    timeout=5.0,
                    cancel_event=cancel,
                    retries=0,
                    min_free_bytes=0,
                )
            self.assertFalse(dest.exists())

            # 3. shutil.disk_usage() free-space pre-check blocks download before writing
            fake_usage = type("Usage", (), {"total": 1000, "used": 950, "free": 50})()
            with patch("server.video_import.shutil.disk_usage", return_value=fake_usage):
                with self.assertRaisesRegex(ValueError, "磁盘剩余空间不足"):
                    video_import._stream_download(
                        f"http://127.0.0.1:{port}/sized",
                        dest,
                        cookies=None,
                        referer="",
                        proxy="",
                        timeout=5.0,
                        cancel_event=cancel,
                        retries=0,
                        max_bytes=1024 * 1024,
                        min_free_bytes=1024,
                    )


class P22ToP25HygieneAndReplaceTests(Batch3FileImportBase):
    """P2-2 replaceSourceId, P2-3 LAYOUT.uploads_dir, P2-4 Windows filenames, P2-5 drawio BOM & EPUB SVG cover."""

    def test_p22_replace_source_id_preserves_notes_progress_plan_and_never_corrupts_on_failure(self):
        # 1. Create initial file source
        done1 = self._submit_and_wait("v1.md", b"# Version 1\n\nOriginalBodyV1", target="md", name="我的笔记")
        self.assertEqual(done1["status"], "succeeded", done1)
        sid = done1["sourceId"]
        page1 = self.chapters.list(sid)["pages"][0]
        pid = page1["id"]

        # Attach group, pin, reading state (progress + note + plan), and sticky note
        grp = self.store.create_source_group("重点书架")
        self.store.set_source_group(sid, grp["id"])
        self.store.set_source_pinned(sid, True)
        self.chapters.reading_state(
            sid,
            pid,
            {
                "note": "保留下来的学习笔记",
                "plan": [{"id": "pl-1", "title": "精读一遍", "priority": "core", "done": True}],
            },
        )
        self.store.save_note({
            "id": "note-keep-1",
            "source_id": sid,
            "page_id": pid,
            "page_title": page1["title"],
            "quote": "OriginalBodyV1",
            "content": "保留下来的高亮批注",
        })

        # 2. Failed replacement (corrupt DOCX) MUST NOT damage original source, chapters, or notes
        bad_done = self._submit_and_wait("broken.docx", b"not-a-valid-zip", target="md", replaceSourceId=sid)
        self.assertEqual(bad_done["status"], "failed")
        self.assertIsNotNone(self.store.get_source(sid))
        still_pages = self.chapters.list(sid)["pages"]
        self.assertEqual(len(still_pages), 1)
        self.assertIn("OriginalBodyV1", self.chapters.body(sid, pid)["body"])

        # 3. Successful in-place replacement keeps source_id, page_id, group, pin, notes, progress & plan
        done2 = self._submit_and_wait("v2.md", b"# Version 2\n\nUpdatedBodyV2", target="md", replaceSourceId=sid)
        self.assertEqual(done2["status"], "succeeded", done2)
        self.assertEqual(done2["sourceId"], sid)
        src_after = self.store.get_source(sid)
        self.assertEqual(src_after["name"], "我的笔记")
        self.assertEqual(src_after["groupId"], grp["id"])
        self.assertTrue(src_after["pinned"])
        pages_after = self.chapters.list(sid)["pages"]
        self.assertEqual(len(pages_after), 1)
        self.assertEqual(pages_after[0]["id"], pid)
        self.assertIn("UpdatedBodyV2", self.chapters.body(sid, pid)["body"])
        self.assertEqual(self.chapters.reading_state(sid, pid)["state"]["note"], "保留下来的学习笔记")
        self.assertEqual(self.chapters.reading_state(sid, pid)["state"]["progress"], 100)
        self.assertEqual(len(self.store.list_notes(sid, pid)), 1)

        # 4. Rejects non-file source & archived source
        web_src = SourceConfig("web-src", "在线源", "https://example.com", kind="website")
        self.store.save_source(web_src)
        with self.assertRaisesRegex(ValueError, "本地文件"):
            self.service.submit({
                "filename": "a.md",
                "data": base64.b64encode(b"# Hi").decode(),
                "target": "md",
                "replaceSourceId": "web-src",
            })
        self.store.set_archived(sid, True)
        with self.assertRaises(LookupError):
            self.service.submit({
                "filename": "a.md",
                "data": base64.b64encode(b"# Hi").decode(),
                "target": "md",
                "replaceSourceId": sid,
            })

    def test_p23_uploads_dir_uses_layout_uploads_dir_not_db_uploads(self):
        layout = resolve_storage_layout(cli_data_dir=self.base / "unified-home", env={"LEARNING_CACHE_DIR": str(self.base / "my-cache")})
        layout.ensure_dirs()
        store = TaskStore(layout.db_path)
        queue = ImportQueue(store, layout.content_dir)
        svc = FileImportService(store, layout.content_dir, queue, uploads_dir=layout.uploads_dir)
        self.assertEqual(svc.uploads, layout.uploads_dir)
        self.assertNotEqual(svc.uploads, layout.db_dir / "uploads")
        staged = svc._stage("test.md", b"# Hello")
        try:
            self.assertTrue(staged.resolve().is_relative_to(layout.uploads_dir.resolve()))
            self.assertFalse((layout.db_dir / "uploads").exists())
        finally:
            svc._discard(staged)
        # Verify production server wiring also injects LAYOUT.uploads_dir
        self.assertEqual(import_server.FILE_IMPORTS.uploads, import_server.LAYOUT.uploads_dir)

    def test_p24_windows_illegal_chars_and_reserved_filenames_sanitized(self):
        self.assertEqual(_safe_filename("CON.txt"), "_CON.txt")
        self.assertEqual(_safe_filename("prn.md"), "_prn.md")
        self.assertEqual(_safe_filename("COM1.html"), "_COM1.html")
        self.assertEqual(_safe_filename("LPT9.docx"), "_LPT9.docx")
        self.assertEqual(_safe_filename("NUL.extra.md"), "_NUL.extra.md")
        cleaned = _safe_filename('bad:name<with>"chars|?*file.md')
        self.assertFalse(any(ch in cleaned for ch in '<>:"/\\|?*'))
        self.assertTrue(cleaned.endswith(".md"))
        long_cleaned = _safe_filename("a" * 300 + ".html", max_length=120)
        self.assertLessEqual(len(long_cleaned), 120)
        self.assertTrue(long_cleaned.endswith(".html"))

        # Staging a reserved name works cleanly
        staged = self.service._stage("CON.txt", b"hello")
        try:
            self.assertEqual(staged.name, "_CON.txt")
        finally:
            self.service._discard(staged)

    def test_p25_drawio_utf8_bom_and_epub_svg_image_dual_href_rewrite(self):
        # 1. .drawio with UTF-8 BOM
        bom_drawio = (
            b"\xef\xbb\xbf"
            b'<mxfile host="app.diagrams.net"><diagram id="d1" name="Page-1">'
            b'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'
            b'<mxCell id="2" value="BOM Node" style="rounded=1;" vertex="1" parent="1">'
            b'<mxGeometry x="20" y="20" width="120" height="60" as="geometry"/></mxCell>'
            b"</root></mxGraphModel></diagram></mxfile>"
        )
        done_d = self._submit_and_wait("bom.drawio", bom_drawio, target="html")
        self.assertEqual(done_d["status"], "succeeded", done_d)
        d_pages = self.chapters.list(done_d["sourceId"])["pages"]
        self.assertEqual(len(d_pages), 1)
        d_html = (self.root / done_d["sourceId"] / d_pages[0]["localPath"]).read_text(encoding="utf-8")
        self.assertIn("rich-drawio", d_html)

        # 2. EPUB cover <svg><image xlink:href> + <image href> both rewritten & localized into assets/
        epub_cov = _make_multi_chapter_epub(with_svg_cover=True)
        done_e = self._submit_and_wait("cover.epub", epub_cov, target="html")
        self.assertEqual(done_e["status"], "succeeded", done_e)
        e_sid = done_e["sourceId"]
        e_pages = self.chapters.list(e_sid)["pages"]
        cover_html = (self.root / e_sid / e_pages[0]["localPath"]).read_text(encoding="utf-8")
        self.assertIn("../assets/", cover_html)
        self.assertNotIn("images/cover1.png", cover_html)
        self.assertNotIn("images/cover2.png", cover_html)
        # Both xlink:href and href should point to localized assets
        self.assertGreaterEqual(cover_html.count("../assets/"), 2)


class Batch3CodeReviewBlindSpotsTests(Batch3FileImportBase):
    """Comprehensive regression suite covering all 24 defects & blind spots from Batch 3 Code Review."""

    def test_c2_single_source_zip_rejects_xhtml_xml_assets_sanitizes_pages_and_validates_original_html(self):
        # 1. assets/evil.xhtml and assets/evil.xml rejected
        for bad_asset in ("assets/evil.xhtml", "assets/evil.xml", "assets/evil.js", "pages/evil.xhtml"):
            zpath = self.base / f"bad-{bad_asset.replace('/', '_')}.zip"
            with zipfile.ZipFile(zpath, "w") as zf:
                zf.writestr("manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
                zf.writestr("pages/p1.html", "<p>ok</p>")
                zf.writestr(bad_asset, "<html xmlns='http://www.w3.org/1999/xhtml'><script>alert(1)</script></html>")
            with self.assertRaisesRegex(ValueError, "不受允许"):
                import_single_source_zip(self.store, self.root, zpath)

        # 2. Markdown package ZIP also rejects unsafe source/ and assets/ entries
        bad_md_zip = self.base / "bad-mdpkg.zip"
        with zipfile.ZipFile(bad_md_zip, "w") as zf:
            zf.writestr("README.md", "# Book\n- [Ch1](ch1.md)\n")
            zf.writestr("ch1.md", "# Ch1\nBody")
            zf.writestr("source/evil.js", "alert(1)")
        with self.assertRaisesRegex(ValueError, "不受允许"):
            import_single_source_zip(self.store, self.root, bad_md_zip)

        # 3. original_html & layout_preservation.source outside single-level source/*.html(.htm) are rejected
        for bad_orig in ("pages/p1.html", "assets/fig.png", "source/nested/a.html", "source/a.js"):
            zpath = self.base / f"bad-orig-{bad_orig.replace('/', '_')}.zip"
            with zipfile.ZipFile(zpath, "w") as zf:
                zf.writestr(
                    "manifest.json",
                    json.dumps({
                        "pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html", "original_html": bad_orig}],
                    }),
                )
                zf.writestr("pages/p1.html", "<p>ok</p>")
                if bad_orig == "assets/fig.png":
                    zf.writestr("assets/fig.png", _TINY_PNG)
            with self.assertRaisesRegex(ValueError, "source/"):
                import_single_source_zip(self.store, self.root, zpath)

        # 4. pages/*.html has <script>, <iframe>, onerror=, javascript: stripped on import
        dirty_zip = self.base / "dirty-page.zip"
        with zipfile.ZipFile(dirty_zip, "w") as zf:
            zf.writestr(
                "manifest.json",
                json.dumps({
                    "sourceId": "clean-page-src",
                    "pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html", "original_html": "source/raw.html"}],
                }),
            )
            zf.writestr(
                "pages/p1.html",
                '<p>SafeText</p><script>alert(1)</script><iframe src="https://evil.invalid"></iframe>'
                '<img src="x" onerror="alert(2)"/><a href="javascript:alert(3)">Link</a>',
            )
            zf.writestr("source/raw.html", "<!DOCTYPE html><html><body><p>Original</p></body></html>")
        res = import_single_source_zip(self.store, self.root, dirty_zip)
        saved_html = (self.root / res["sourceId"] / "pages" / "p1.html").read_text(encoding="utf-8")
        self.assertIn("SafeText", saved_html)
        self.assertNotIn("<script", saved_html.lower())
        self.assertNotIn("<iframe", saved_html.lower())
        self.assertNotIn("onerror", saved_html.lower())
        self.assertNotIn("javascript:", saved_html.lower())

        # 5. serve_content() applies sandbox CSP + nosniff to .xhtml/.xml/.svgz and nosniff to all /content/ responses
        src_dir = self.root / "hdr-src" / "assets"
        src_dir.mkdir(parents=True, exist_ok=True)
        (src_dir / "doc.xhtml").write_text("<html xmlns='http://www.w3.org/1999/xhtml'><p>x</p></html>", encoding="utf-8")
        (src_dir / "doc.xml").write_text("<root/>", encoding="utf-8")
        (src_dir / "vec.svgz").write_bytes(b"<svg/>")
        (src_dir / "pic.png").write_bytes(_TINY_PNG)

        with patch.object(import_server, "ROOT", self.root):
            srv = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            self.addCleanup(srv.shutdown)
            self.addCleanup(srv.server_close)

            for fname in ("doc.xhtml", "doc.xml", "vec.svgz"):
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/content/hdr-src/assets/{fname}") as resp:
                    self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff", fname)
                    self.assertEqual(resp.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox", fname)
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/content/hdr-src/assets/pic.png") as resp:
                self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
                self.assertIsNone(resp.headers.get("Content-Security-Policy"))

    def test_c3_docx_nested_lists_in_default_md_and_table_cells_plus_defensive_exporter(self):
        from server.exporter import html_to_markdown

        w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        numbering_xml = f"""<w:numbering xmlns:w="{w}">
          <w:abstractNum w:abstractNumId="1">
            <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
            <w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl>
            <w:lvl w:ilvl="2"><w:numFmt w:val="decimal"/></w:lvl>
          </w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
        </w:numbering>"""
        document_xml = f"""<w:document xmlns:w="{w}"><w:body>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Top Item</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>NESTED_LEVEL_2</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="2"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>NESTED_LEVEL_3</w:t></w:r></w:p>
          <w:tbl><w:tr><w:tc>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>CellListA</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>CellListB</w:t></w:r></w:p>
          </w:tc></w:tr></w:tbl>
        </w:body></w:document>"""
        docx_bytes = _make_minimal_docx(document_xml, numbering_xml=numbering_xml)
        p = self.base / "nested_lists.docx"
        p.write_bytes(docx_bytes)

        md_bytes, _ = convert_docx(p, "md")
        md_out = md_bytes.decode("utf-8")
        self.assertIn("Top Item", md_out)
        self.assertIn("NESTED_LEVEL_2", md_out)
        self.assertIn("NESTED_LEVEL_3", md_out)
        self.assertIn("CellListA", md_out)
        self.assertIn("CellListB", md_out)

        html_bytes, _ = convert_docx(p, "html")
        html_out = html_bytes.decode("utf-8")
        # Table cell must wrap <li> inside <ol>, never bare <th><li>...</li></th>
        self.assertNotIn("<th><li>", html_out)
        self.assertIn("<th><ol>", html_out)

        # Defensive exporter fallback on legacy malformed sibling nested lists
        legacy_md = html_to_markdown("<ol><li>Parent</li><ul><li>SiblingChild</li></ul></ol>")
        self.assertIn("Parent", legacy_md)
        self.assertIn("SiblingChild", legacy_md)

    def test_c4_and_h1_zip_boundaries_atomicity_and_crash_recovery(self):
        # 1. C-4: restore_backup_zip routing single-source ZIP must NOT overwrite existing website source
        web = SourceConfig("my-web", "重要在线站", "https://example.com", kind="website")
        self.store.save_source(web)
        hijack_zip = self.base / "hijack.zip"
        with zipfile.ZipFile(hijack_zip, "w") as zf:
            zf.writestr(
                "manifest.json",
                json.dumps({
                    "sourceId": "my-web",
                    "sourceName": "Hijacked",
                    "pages": [{"id": "p1", "title": "P1", "localPath": "pages/p1.html"}],
                }),
            )
            zf.writestr("pages/p1.html", "<p>HijackBody</p>")
        res = restore_backup_zip(self.store, self.root, hijack_zip)
        self.assertNotEqual(res["sourceId"], "my-web")
        still_web = self.store.get_source("my-web")
        self.assertEqual(still_web["kind"], "website")
        self.assertEqual(still_web["homepage"], "https://example.com")
        self.assertEqual(still_web["name"], "重要在线站")

        # 2. H-1: top-level folder wrapping pkg/backup.json + pkg/manifest.json must NOT be misrouted as single-source ZIP
        wrapped_backup = self.base / "wrapped-backup.zip"
        with zipfile.ZipFile(wrapped_backup, "w") as zf:
            zf.writestr("pkg/backup.json", json.dumps({"sources": []}))
            zf.writestr("pkg/manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
            zf.writestr("pkg/pages/p1.html", "<p>x</p>")
        self.assertFalse(backup.is_single_source_offline_zip(wrapped_backup))
        with self.assertRaisesRegex(ValueError, "整库备份"):
            import_single_source_zip(self.store, self.root, wrapped_backup)

        # 3. H-1: case-colliding pages/p1.html and pages/P1.html rejected
        case_zip = self.base / "case-collision.zip"
        with zipfile.ZipFile(case_zip, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"pages": [{"id": "p1", "title": "T", "localPath": "pages/p1.html"}]}))
            zf.writestr("pages/p1.html", "<p>safe</p>")
            zf.writestr("pages/P1.html", "<p>OVERWRITTEN</p>")
        with self.assertRaisesRegex(ValueError, "冲突"):
            import_single_source_zip(self.store, self.root, case_zip)

        # 4. H-1: .zip in-place replace preserves original source.name, archives history, clears stale chapter_edits & files
        done_md = self._submit_and_wait("orig.md", b"# OldCh\n\nOldEditedBody", target="md", name="保留名称")
        sid = done_md["sourceId"]
        old_pid = self.chapters.list(sid)["pages"][0]["id"]
        old_page_file = self.root / sid / f"pages/{old_pid}.html"
        self.assertTrue(old_page_file.is_file())
        repl_zip = self.base / "replace-src.zip"
        with zipfile.ZipFile(repl_zip, "w") as zf:
            zf.writestr(
                "manifest.json",
                json.dumps({
                    "sourceName": "ZIP自带名字",
                    "pages": [{"id": "zip-new-1", "title": "ZIP新章", "localPath": "pages/zip-new-1.html"}],
                }),
            )
            zf.writestr("pages/zip-new-1.html", "<p>FreshZipContent</p>")
        done_zip_rep = self._submit_and_wait("replace-src.zip", repl_zip.read_bytes(), target="html", replaceSourceId=sid)
        self.assertEqual(done_zip_rep["status"], "succeeded")
        self.assertEqual(self.store.get_source(sid)["name"], "保留名称")
        pages_after = self.chapters.list(sid)["pages"]
        self.assertEqual([p["id"] for p in pages_after], ["zip-new-1"])
        self.assertIn("FreshZipContent", (self.root / sid / "pages" / "zip-new-1.html").read_text(encoding="utf-8"))
        # Stale chapter_edits must be cleared (no lingering override on old_pid or new page)
        with self.assertRaises(LookupError):
            self.chapters.body(sid, old_pid)
        with self.assertRaises(LookupError):
            self.chapters.body(sid, "zip-new-1")
        self.assertFalse(old_page_file.exists(), "Stale old page file must be cleaned after ZIP replace")
        with self.store.db() as conn:
            hist = conn.execute(
                "SELECT origin, body FROM chapter_edit_history WHERE source_id=? AND page_id=?",
                (sid, old_pid),
            ).fetchall()
            self.assertTrue(any(r["origin"] == "replace_file" and "OldEditedBody" in r["body"] for r in hist))

        # 5. H-1: backup_meta.json uses streamed byte cap (not trusting forged ZipInfo.file_size)
        meta_bomb = self.base / "meta-bomb.zip"
        with zipfile.ZipFile(meta_bomb, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("backup.json", json.dumps({"sources": []}))
            zf.writestr("backup_meta.json", json.dumps({"pad": "A" * 5000}))
        with patch.object(backup, "MAX_BACKUP_JSON_BYTES", 512):
            with self.assertRaisesRegex(ValueError, "上限"):
                restore_backup_zip(self.store, self.root, meta_bomb)

        # 6. C-4: publish_many() mid-way failure rolls back atomically (leaves original intact)
        done_m1 = self._submit_and_wait("m1.md", b"# A\n\nBodyA\n\n# B\n\nBodyB\n", target="md")
        m_sid = done_m1["sourceId"]
        orig_manifest = (self.root / m_sid / "manifest.json").read_text(encoding="utf-8")
        orig_pages_count = len(self.chapters.list(m_sid)["pages"])
        real_save_page = self.store.save_page
        call_n = {"n": 0}

        def flaky_save_page(*args, **kwargs):
            call_n["n"] += 1
            if call_n["n"] == 2:
                raise RuntimeError("simulated chapter 2 db failure")
            return real_save_page(*args, **kwargs)

        with patch.object(self.store, "save_page", side_effect=flaky_save_page):
            bad_pub = self._submit_and_wait("m2.md", b"# C\n\nBodyC\n\n# D\n\nBodyD\n", target="md", replaceSourceId=m_sid)
        self.assertEqual(bad_pub["status"], "failed")
        self.assertEqual((self.root / m_sid / "manifest.json").read_text(encoding="utf-8"), orig_manifest)
        self.assertEqual(len(self.chapters.list(m_sid)["pages"]), orig_pages_count)

        # 7. C-4: ImportQueue._recover() MUST NOT delete a 0-chapter file source when is_replace=True task was interrupted
        zero_src = SourceConfig("zero-file-src", "空文件源", "", kind=FILE_SOURCE_KIND)
        self.store.save_source(zero_src)
        self.store.save_note({
            "id": "note-zero-1",
            "source_id": zero_src.id,
            "page_id": "p-old",
            "page_title": "旧章",
            "quote": "q",
            "content": "珍贵笔记",
        })
        interrupted = ImportProgress(
            "task-replace-crash",
            zero_src.id,
            status="running",
            source=zero_src.as_dict(),
            is_replace=True,
        )
        self.store.save(interrupted)
        q2 = ImportQueue(self.store, self.root)
        q2.recover()
        self.assertIsNotNone(self.store.get_source(zero_src.id), "Interrupted replace must NOT delete 0-chapter source")
        self.assertEqual(len(self.store.list_notes(zero_src.id, "p-old")), 1)

    def test_h2_concurrent_replace_lock_and_multi_chapter_page_id_preservation(self):
        from server.import_queue import ImportConflict

        # 1. Multi-chapter replace across renamed file preserves page_ids + notes + reading_states
        done1 = self._submit_and_wait("book-v1.md", b"# Intro\n\nIntroV1\n\n# DeepDive\n\nDeepV1\n", target="md", name="我的书")
        sid = done1["sourceId"]
        p1, p2 = self.chapters.list(sid)["pages"]
        self.chapters.reading_state(sid, p2["id"], {"note": "第二章笔记", "progress": 75})
        self.store.save_note({
            "id": "multi-note-2",
            "source_id": sid,
            "page_id": p2["id"],
            "page_title": p2["title"],
            "quote": "DeepV1",
            "content": "第二章批注",
        })

        done2 = self._submit_and_wait("book-v2-renamed.md", b"# Intro\n\nIntroV2\n\n# DeepDive\n\nDeepV2\n", target="md", replaceSourceId=sid)
        self.assertEqual(done2["status"], "succeeded", done2)
        after_pages = self.chapters.list(sid)["pages"]
        self.assertEqual([p["id"] for p in after_pages], [p1["id"], p2["id"]])
        self.assertEqual(self.chapters.reading_state(sid, p2["id"])["state"]["note"], "第二章笔记")
        self.assertEqual(len(self.store.list_notes(sid, p2["id"])), 1)

        # 2. Concurrent replaceSourceId lock blocks second replace & archive_source
        started = threading.Event()
        release = threading.Event()

        class _SlowConverter(doc_converter.DocumentConverter):
            def convert_with_progress(self, source: Path, target: str = "html", *, on_progress=None):
                started.set()
                release.wait(timeout=5.0)
                return super().convert_with_progress(source, target, on_progress=on_progress)

        slow_svc = FileImportService(self.store, self.root, self.queue, uploads_dir=self.uploads, converter_class=_SlowConverter)
        t1 = slow_svc.submit({
            "filename": "slow.md",
            "data": base64.b64encode(b"# Slow\n\nBody").decode("ascii"),
            "target": "md",
            "replaceSourceId": sid,
        })
        self.assertTrue(started.wait(timeout=5.0))
        self.assertTrue(self.queue.active(sid))
        try:
            with self.assertRaises(ImportConflict):
                slow_svc.submit({
                    "filename": "race.md",
                    "data": base64.b64encode(b"# Race\n\nBody").decode("ascii"),
                    "target": "md",
                    "replaceSourceId": sid,
                })
            with self.assertRaises(ImportConflict):
                self.queue.archive_source(sid)
        finally:
            release.set()
            self.assertTrue(slow_svc.join(15))
        self.assertEqual(self.queue.get(t1["id"])["status"], "succeeded")
        self.assertFalse(self.queue.active(sid))

    def test_h4_media_limits_race_2x_mux_non_numeric_cl_and_bilibili_combined_cap(self):
        # 1. _safe_dir_file_sizes tolerates FileNotFoundError during concurrent renames
        fake_entry = type("GoneEntry", (), {"stat": lambda self: (_ for _ in ()).throw(FileNotFoundError("gone"))})()
        fake_dir = type("FakeDir", (), {"iterdir": lambda self: [fake_entry]})()
        self.assertEqual(media_inspect._safe_dir_file_sizes(fake_dir), [])

        # 2. _run_media_command in size_mode="max" allows 2x muxing files (each <= limit, sum > limit)
        mux_dir = self.base / "mux-test"
        mux_dir.mkdir()
        (mux_dir / "media.f137.mp4").write_bytes(b"A" * 700)
        (mux_dir / "media.mp4").write_bytes(b"B" * 700)
        proc = media_inspect._run_media_command(
            ["python3", "-c", "import time; time.sleep(0.05)"],
            timeout=10,
            cancel_event=threading.Event(),
            output_dir=mux_dir,
            max_bytes=1000,
            size_mode="max",
        )
        self.assertEqual(proc.returncode, 0)

        # 3. fetch_remote_media passes max_bytes=100MB to _download_with_yt_dlp and _download_manifest_to_mp4
        captured_max: list[int | None] = []

        def fake_ytdlp(_url, dest, **kwargs):
            captured_max.append(kwargs.get("max_bytes"))
            dest.write_bytes(b"mp4-bytes")

        with (
            patch.object(media_inspect, "validate_url", return_value=("https://example.com/v", [])),
            patch.object(
                media_inspect,
                "inspect_media_url",
                return_value={
                    "kind": "video",
                    "title": "demo",
                    "finalUrl": "https://example.com/v",
                    "candidates": [{"url": "https://example.com/v", "streamType": "ytdlp", "ext": ".mp4", "mime": "video/mp4"}],
                },
            ),
            patch.object(media_inspect, "_download_with_yt_dlp", side_effect=fake_ytdlp),
        ):
            media_inspect.fetch_remote_media("https://example.com/v", media_dir=self.base / "_media")
        self.assertEqual(captured_max, [100 * 1024 * 1024])

        # 4. _stream_download tolerates non-numeric Content-Length and removes partial file on failure
        class _BadClHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", "invalid-not-a-number")
                self.end_headers()
                self.wfile.write(b"OK_VIDEO_BYTES")

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _BadClHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        dest = self.base / "bad-cl.mp4"
        with (
            patch("server.video_import.validate_url", side_effect=lambda u, **_kw: (u, [])),
            patch("server.video_import._build_opener", side_effect=lambda _p="": urllib.request.build_opener()),
        ):
            nbytes = video_import._stream_download(
                f"http://127.0.0.1:{port}/v",
                dest,
                cookies=None,
                referer="",
                proxy="",
                timeout=5.0,
                cancel_event=threading.Event(),
                retries=0,
                min_free_bytes=0,
            )
            self.assertEqual(nbytes, len(b"OK_VIDEO_BYTES"))
            self.assertTrue(dest.is_file())

        # 5. BilibiliVideoImporter._download_media enforces combined video + audio <= max_bytes
        b_src = SourceConfig("bili-cap", "B站限额", "https://www.bilibili.com/video/BV1xx411c7mD")
        self.store.save_source(b_src)
        b_prog = ImportProgress("task-bili-cap", b_src.id, status="running", source=b_src.as_dict())
        importer = video_import.BilibiliVideoImporter(
            b_src, self.root, b_prog, threading.Event(), self.store, progress_lock=threading.RLock(),
        )
        calls = {"n": 0}

        def fake_stream(url, dst, **kwargs):
            calls["n"] += 1
            limit = kwargs.get("max_bytes") or 0
            if calls["n"] == 1:
                dst.write_bytes(b"V" * 1500)
                return 1500
            # Second call (audio) must receive remaining quota (2048 - 1500 = 548)
            self.assertEqual(limit, 548)
            raise ValueError("媒体文件超过单文件体积上限")

        def fake_playurl(_bvid, _aid, _cid, *, qn=80, fnval=4048, **_kw):
            if fnval == 1:
                return {"durl": []}
            return {
                "dash": {
                    "video": [{"id": 80, "baseUrl": "https://cdn.example.com/v.m4s"}],
                    "audio": [{"bandwidth": 128000, "baseUrl": "https://cdn.example.com/a.m4s"}],
                },
            }

        with (
            patch.dict(os.environ, {"LEARNING_MEDIA_MAX_BYTES": "2048"}),
            patch.object(video_import, "_fetch_bilibili_playurl", side_effect=fake_playurl),
            patch.object(video_import, "check_disk_space_for_download", return_value=None),
            patch.object(video_import, "has_ffmpeg", return_value=True),
            patch.object(video_import, "_stream_download", side_effect=fake_stream),
        ):
            with self.assertRaisesRegex(ValueError, "体积上限"):
                importer._download_media(
                    probe={
                        "bvid": "BV1xx411c7mD",
                        "cid": 123,
                        "url": b_src.homepage,
                        "qualities": [{"qn": 80, "label": "1080P"}],
                    },
                    target_qn=80,
                    cookies={},
                )

    def test_h6_adjacent_inline_math_placeholder_collision_and_escaped_backslash(self):
        # 1. Adjacent inline math $a_1$$b_2$ ... *italic* ... $c_1$$d_2$ must NOT swallow text or leak tokens
        md = "Compute $a_1$$b_2$ and then *italic* and $c_1$$d_2$ end."
        rendered = markdown_to_html(md)
        self.assertIn("$a_1$$b_2$", rendered)
        self.assertIn("<em>italic</em>", rendered)
        self.assertIn("$c_1$$d_2$", rendered)
        self.assertNotIn("LLMATH", rendered)

        # 2. Literal LLMATHTOKEN0ENDTOKEN text is never clobbered
        rendered_lit = markdown_to_html("Literal LLMATHTOKEN0ENDTOKEN and $x_1$.")
        self.assertIn("Literal LLMATHTOKEN0ENDTOKEN and $x_1$.", rendered_lit)

        # 3. Escaped backslash before math (\\$x_1 + y_2$) protects math, while \$x_1$ remains literal
        rendered_esc = markdown_to_html(r"Backslash \\$x_1 + y_2$ and dollar \$a_1 + b_2$.")
        self.assertIn("$x_1 + y_2$", rendered_esc)
        self.assertNotIn("<em>1 + y</em>", rendered_esc)

    def test_h9_docx_alternate_content_fallback_outline9_numid0_and_external_rel_filter(self):
        w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        a = "http://schemas.openxmlformats.org/drawingml/2006/main"
        r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        v = "urn:schemas-microsoft-com:vml"
        mc = "http://schemas.openxmlformats.org/markup-compatibility/2006"

        styles_xml = f"""<w:styles xmlns:w="{w}">
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
          <w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/></w:style>
        </w:styles>"""

        rels_xml = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rIdFallback" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fallback.png"/>'
            '<Relationship Id="rIdTracker" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://attacker.invalid/pixel.png" TargetMode="External"/>'
            '<Relationship Id="rIdBadLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>'
            '<Relationship Id="rIdGoodLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/doc" TargetMode="External"/>'
            "</Relationships>"
        )

        document_xml = f"""<w:document xmlns:w="{w}" xmlns:a="{a}" xmlns:r="{r}" xmlns:v="{v}" xmlns:mc="{mc}">
          <w:body>
            <!-- AlternateContent with unsupported Requires="asvg" MUST fall back to Fallback VML image -->
            <w:p><w:r>
              <mc:AlternateContent>
                <mc:Choice Requires="asvg"><w:drawing><a:blip r:embed="rIdMissing"/></w:drawing></mc:Choice>
                <mc:Fallback><w:pict><v:shape><v:imagedata r:id="rIdFallback"/></v:shape></w:pict></mc:Fallback>
              </mc:AlternateContent>
            </w:r></w:p>
            <!-- outlineLvl="9" MUST cancel Heading1 inheritance -->
            <w:p><w:pPr><w:pStyle w:val="Heading1"/><w:outlineLvl w:val="9"/></w:pPr><w:r><w:t>BODY_OVERRIDE</w:t></w:r></w:p>
            <!-- numId="0" MUST cancel ListBullet inheritance -->
            <w:p><w:pPr><w:pStyle w:val="ListBullet"/><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr><w:r><w:t>NOT_A_LIST_ITEM</w:t></w:r></w:p>
            <!-- External tracking pixel image MUST be skipped -->
            <w:p><w:r><w:drawing><a:blip r:link="rIdTracker"/></w:drawing></w:r></w:p>
            <!-- javascript: hyperlink filtered; https:// hyperlink kept -->
            <w:p>
              <w:hyperlink r:id="rIdBadLink"><w:r><w:t>EvilLink</w:t></w:r></w:hyperlink>
              <w:hyperlink r:id="rIdGoodLink"><w:r><w:t>SafeLink</w:t></w:r></w:hyperlink>
            </w:p>
          </w:body>
        </w:document>"""

        docx_bytes = _make_minimal_docx(
            document_xml,
            styles_xml=styles_xml,
            rels_xml=rels_xml,
            media={"media/fallback.png": _TINY_PNG},
        )
        p = self.base / "h9_compat.docx"
        p.write_bytes(docx_bytes)
        html_out = convert_docx(p, "html")[0].decode("utf-8")

        self.assertIn('src="media/fallback.png"', html_out)
        self.assertIn("<p>BODY_OVERRIDE</p>", html_out)
        self.assertNotIn("<h1>BODY_OVERRIDE</h1>", html_out)
        self.assertIn("<p>NOT_A_LIST_ITEM</p>", html_out)
        self.assertNotIn("<li>NOT_A_LIST_ITEM", html_out)
        self.assertNotIn("attacker.invalid", html_out)
        self.assertNotIn("javascript:", html_out)
        self.assertIn('href="https://example.com/doc"', html_out)

    def test_m1_m2_m3_m4_m7_m8_l1_medium_and_low_fixes(self):
        from server.storage_paths import get_storage_paths_info
        from server.trash import validate_safe_id

        # M-1: 4-space indented # comment & mixed ``` / ~~~ fences
        md_m1 = (
            "# Ch1\n\n"
            "    # indented_code_comment\n\n"
            "```md\n~~~\n# inside_fence_heading\n```\n\n"
            "Inline ```code``` stays inline.\n\n"
            "# Ch2\n\nBody 2\n"
        )
        _, chs = doc_converter.split_markdown_chapters(md_m1, "doc")
        self.assertEqual([c.title for c in chs], ["Ch1", "Ch2"])

        # M-2: PDF single-root nested outline drills down to level 2
        nested_pdf = _make_pdf_with_outline(
            ["Chapter 1 text.", "Chapter 1 p2.", "Chapter 2 text.", "Chapter 2 p2."],
            toc=[[1, "整本书根标题", 1], [2, "第一章 起点", 1], [2, "第二章 深入", 3]],
        )
        pdf_p = self.base / "single-root-toc.pdf"
        pdf_p.write_bytes(nested_pdf)
        pdf_res = convert_pdf_to_markdown(pdf_p)
        self.assertEqual([t for t, _ in pdf_res.chapters], ["第一章 起点", "第二章 深入"])

        # M-3: EPUB cross-directory same-basename files (part1/index.xhtml vs part2/index.xhtml) + id="nav" content
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
            zf.writestr(
                "META-INF/container.xml",
                '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            )
            zf.writestr(
                "OEBPS/content.opf",
                """<?xml version="1.0" encoding="utf-8"?>
                <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
                  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>同名文件书</dc:title></metadata>
                  <manifest>
                    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
                    <item id="p1" href="part1/index.xhtml" media-type="application/xhtml+xml"/>
                    <item id="p2" href="part2/index.xhtml" media-type="application/xhtml+xml"/>
                    <item id="nav" href="part3/navigation-chapter.xhtml" media-type="application/xhtml+xml"/>
                  </manifest>
                  <spine toc="ncx">
                    <itemref idref="p1"/>
                    <itemref idref="p2"/>
                    <itemref idref="nav"/>
                  </spine>
                </package>""",
            )
            zf.writestr(
                "OEBPS/toc.ncx",
                """<?xml version="1.0" encoding="utf-8"?>
                <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
                  <navMap>
                    <navPoint id="np1" playOrder="1"><navLabel><text>Part One Title</text></navLabel><content src="part1/index.xhtml"/></navPoint>
                    <navPoint id="np2" playOrder="2"><navLabel><text>Part Two Title</text></navLabel><content src="part2/index.xhtml"/></navPoint>
                    <navPoint id="np3" playOrder="3"><navLabel><text>Navigation Systems</text></navLabel><content src="part3/navigation-chapter.xhtml"/></navPoint>
                  </navMap>
                </ncx>""",
            )
            zf.writestr("OEBPS/part1/index.xhtml", "<html><body><p>Body One</p></body></html>")
            zf.writestr("OEBPS/part2/index.xhtml", "<html><body><p>Body Two</p></body></html>")
            zf.writestr("OEBPS/part3/navigation-chapter.xhtml", "<html><body><p>Real chapter whose id is nav</p></body></html>")
        epub_p = self.base / "same-name.epub"
        epub_p.write_bytes(buf.getvalue())
        epub_chs, _ = convert_epub_chapters(epub_p, "html")
        self.assertEqual([c.title for c in epub_chs], ["Part One Title", "Part Two Title", "Navigation Systems"])

        # M-4: 120 Chinese chars _safe_filename() stays <= 180 UTF-8 bytes & cleans trailing extension space
        cjk_name = ("中" * 120) + ".html"
        safe_cjk = _safe_filename(cjk_name)
        self.assertLessEqual(len(safe_cjk.encode("utf-8")), 180)
        self.assertTrue(safe_cjk.endswith(".html"))
        weird_ext = _safe_filename("foo. bar ")
        self.assertFalse(weird_ext.endswith(" "))
        self.assertNotIn(" ", weird_ext)

        # M-7: validate_safe_id rejects colon, illegal chars, and Windows reserved names
        for bad_id in ("a:b", "a<b", "a>b", 'a"b', "a|b", "a?b", "a*b", "CON", "nul", "COM1", "LPT9.txt"):
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad_id!r}"):
                validate_safe_id(bad_id)

        # M-8: GenericMediaImporter._save_chapter outputs snake_case fields, checksum, and versions/
        msrc = SourceConfig("media-snake", "标准字段视频", "https://example.com/v2.mp4")
        self.store.save_source(msrc)
        mprog = ImportProgress("task-msnake", msrc.id, status="running", attempt=1, source=msrc.as_dict())
        mimp = GenericMediaImporter(msrc, self.root, mprog, threading.Event(), self.store, progress_lock=threading.RLock())
        pid = mimp._save_chapter(msrc.homepage, "标准字段", "<main><h1>标准字段</h1></main>")
        m_json = json.loads((self.root / msrc.id / "manifest.json").read_text(encoding="utf-8"))
        rec = m_json["pages"][0]
        self.assertEqual(rec["source_id"], msrc.id)
        self.assertEqual(rec["local_path"], f"pages/{pid}.html")
        self.assertEqual(rec["page_type"], "article")
        self.assertIn("checksum", rec)
        self.assertTrue(len(rec["checksum"]) == 64)
        self.assertTrue(list((self.root / msrc.id / "versions" / pid).glob("*.html")))

        # L-1: stale upload cleanup & uploadsDir in storage diagnostics
        stale_dir = self.uploads / "stale-old"
        fresh_dir = self.uploads / "fresh-now"
        stale_dir.mkdir(parents=True, exist_ok=True)
        fresh_dir.mkdir(parents=True, exist_ok=True)
        old_ts = os.path.getmtime(stale_dir) - (48 * 3600)
        os.utime(stale_dir, (old_ts, old_ts))
        removed_count = self.service.cleanup_stale_uploads(max_age_seconds=24 * 3600)
        self.assertEqual(removed_count, 1)
        self.assertFalse(stale_dir.exists())
        self.assertTrue(fresh_dir.exists())
        layout = resolve_storage_layout(cli_data_dir=self.base / "diag-home")
        info = get_storage_paths_info(self.store, self.data, self.root, layout=layout)
        self.assertIn("uploadsDir", info)
        self.assertEqual(Path(info["uploadsDir"]["path"]), layout.uploads_dir.resolve())


if __name__ == "__main__":
    unittest.main()
