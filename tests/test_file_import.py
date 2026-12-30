"""Cross-platform multi-format import: pure-Python DOCX/EPUB/PDF/MD/HTML publishing and routes."""
import base64
import hashlib
import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from server import convert_formats, file_import
from server.chapters import Chapters
from server.convert_jobs import ConvertJobService
from server.doc_converter import ConversionError, DocumentConverter
from server.exporter import html_to_markdown
from server.file_import import FileImportService
from server.import_queue import ImportConflict, ImportQueue
from server.models import ImportProgress, SourceConfig
from server.task_store import TaskStore

_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _make_real_docx(*, with_image: bool = True) -> bytes:
    from docx import Document
    from docx.shared import Inches

    doc = Document()
    doc.add_heading("文档标题", level=1)
    doc.add_heading("小节", level=2)
    doc.add_paragraph("正文段落内容。")
    if with_image:
        doc.add_picture(io.BytesIO(_TINY_PNG), width=Inches(1.0))
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _make_real_epub() -> bytes:
    from ebooklib import epub

    book = epub.EpubBook()
    book.set_identifier("test-epub-001")
    book.set_title("测试电子书")
    book.set_language("zh")

    img = epub.EpubItem(uid="img1", file_name="images/fig.png", media_type="image/png", content=_TINY_PNG)
    book.add_item(img)

    chap = epub.EpubHtml(title="第一章", file_name="chap1.xhtml", lang="zh")
    chap.content = '<html><body><h1>电子书标题</h1><p>EPUB 正文内容。</p><img src="images/fig.png" alt="配图"></body></html>'
    book.add_item(chap)
    book.toc = (chap,)
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    book.spine = ["nav", chap]
    with tempfile.NamedTemporaryFile(suffix=".epub", delete=False) as tf:
        tmp_path = Path(tf.name)
    try:
        epub.write_epub(str(tmp_path), book, {})
        return tmp_path.read_bytes()
    finally:
        tmp_path.unlink(missing_ok=True)


def _make_real_pdf() -> bytes:
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "PDF Heading\nPDF body paragraph for import test.", fontsize=14)
    data = doc.tobytes()
    doc.close()
    return data


class _FailingDocConverter:
    def convert(self, source: Path, target: str = "html"):
        raise ConversionError("文档已经损坏")

    def convert_with_progress(self, source: Path, target: str = "html", *, on_progress=None):
        raise ConversionError("文档已经损坏")


class FileImportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base / "content"
        self.data = base / "data"
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.queue = ImportQueue(self.store, self.root)
        self.chapters = Chapters(self.store, self.root)
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)
        self.service = FileImportService(self.store, self.root, self.queue)
        self.docx_bytes = _make_real_docx(with_image=True)

    def submit(self, **overrides) -> dict:
        payload = {
            "name": "测试文档",
            "filename": "sample.docx",
            "data": base64.b64encode(self.docx_bytes).decode(),
        }
        payload.update(overrides)
        return self.service.submit(payload)

    def finish(self, task: dict) -> dict:
        self.assertTrue(self.service.join(30), "转换没有在超时内结束")
        return self.queue.get(task["id"])

    @staticmethod
    def _synthetic_docx(*, missing_image: bool = False) -> bytes:
        """A small real OOXML package exercising the layout analyser branches."""
        document = b'''<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:cols w:num="2"/><w:p><w:r><w:t>Columns</w:t></w:r></w:p><w:txbxContent><w:p><w:r><w:t>Text box</w:t></w:r></w:p></w:txbxContent><w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:drawing><wp:anchor><wp:wrapSquare/><a:blip r:embed="rId1"/></wp:anchor></w:drawing></w:r></w:p></w:body></w:document>'''
        rels = b'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.png"/></Relationships>'''
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as archive:
            archive.writestr("word/document.xml", document)
            archive.writestr("word/_rels/document.xml.rels", rels)
            if not missing_image:
                archive.writestr("word/media/image.png", _TINY_PNG)
        return out.getvalue()

    def test_real_complex_docx_import_preserves_layout_source_metadata_and_assets(self):
        fixture = self._synthetic_docx()
        task = self.submit(filename="complex.docx", data=base64.b64encode(fixture).decode())
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded", done)
        folder = self.root / done["sourceId"]
        manifest = json.loads((folder / "manifest.json").read_text())
        page = manifest["pages"][0]
        self.assertEqual(page["layout_complexity"], "complex")
        for feature in ("columns", "text_boxes", "floating_or_anchored", "image_wrap", "complex_tables"):
            with self.subTest(feature=feature):
                self.assertIn(feature, page["features"])
        self.assertEqual(manifest["layout_preservation"]["track"], "preserved_source")
        self.assertEqual(manifest["layout_preservation"]["source"], "source/complex.docx")
        self.assertEqual((folder / "source/complex.docx").read_bytes(), fixture)
        self.assertTrue(any(path.suffix == ".png" for path in (folder / "assets").iterdir()))

        service = ConvertJobService(converter_class=DocumentConverter)
        job = service.submit_export(self.store, self.chapters, done["sourceId"], None, "pdf", visual=True)
        self.assertTrue(service.join(30))
        result = service.get(job["id"])
        self.assertEqual(result["status"], "succeeded", result)
        self.assertTrue(service.path(job["id"]).read_bytes().startswith(b"%PDF-"))

    def test_real_complex_docx_markdown_import_preserves_layout_source_metadata(self):
        fixture = self._synthetic_docx()
        task = self.submit(filename="complex-md.docx", target="md", data=base64.b64encode(fixture).decode())
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded", done)
        folder = self.root / done["sourceId"]
        manifest = json.loads((folder / "manifest.json").read_text())
        page = manifest["pages"][0]
        self.assertEqual(page["layout_complexity"], "complex")
        for feature in ("columns", "text_boxes", "floating_or_anchored", "image_wrap", "complex_tables"):
            with self.subTest(feature=feature):
                self.assertIn(feature, page["features"])
        self.assertEqual(manifest["layout_preservation"]["track"], "preserved_source")
        self.assertEqual(manifest["layout_preservation"]["source"], "source/complex-md.docx")
        self.assertEqual((folder / "source/complex-md.docx").read_bytes(), fixture)

    def test_complex_docx_missing_image_records_file_asset_missing(self):
        task = self.submit(
            filename="missing.docx",
            data=base64.b64encode(self._synthetic_docx(missing_image=True)).decode(),
        )
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded", done)
        codes = [item["code"] for item in self.store.list_diagnostics(done["id"])]
        self.assertIn("file_asset_missing", codes)

    def test_simple_document_semantic_export_remains_unchanged(self):
        task = self.submit(filename="simple.docx")
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded", done)
        page = json.loads((self.root / done["sourceId"] / "manifest.json").read_text())["pages"][0]
        self.assertEqual(page["layout_complexity"], "simple")
        self.assertEqual(page["features"], [])

    def test_upload_publishes_page_manifest_asset_and_succeeded_task(self):
        task = self.submit()
        self.assertEqual(task["status"], "queued")
        self.assertEqual(task["progress"], 0)
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded", done)
        self.assertEqual(done["progress"], 100)
        self.assertEqual(done["message"], "导入完成")
        self.assertIsNone(done["error"])

        source_id = done["sourceId"]
        folder = self.root / source_id
        manifest = json.loads((folder / "manifest.json").read_text())
        self.assertEqual(manifest["sourceId"], source_id)
        self.assertEqual(manifest["importTaskId"], task["id"])
        self.assertEqual(manifest["importAttempt"], 0)
        self.assertEqual(manifest["sourceUrl"], "")
        page, = manifest["pages"]
        self.assertEqual(page["page_type"], "article")
        self.assertEqual(page["slug"], "sample")
        self.assertEqual(page["title"], "sample")
        self.assertEqual(page["original_url"], "file:///sample.docx")
        self.assertEqual(page["local_path"], f"pages/{page['id']}.html")

        body = (folder / page["local_path"]).read_text()
        self.assertIn("正文段落内容", body)
        self.assertIn("<h2>小节</h2>", body)
        for forbidden in ("<style", "<script", "<head", "<body", "data:image"):
            self.assertNotIn(forbidden, body)
        asset, = (folder / "assets").iterdir()
        self.assertEqual(asset.read_bytes(), _TINY_PNG)
        self.assertEqual(asset.suffix, ".png")
        self.assertIn(f'src="../assets/{asset.name}"', body)

        record = self.store.completed_record(task["id"], page["id"])
        self.assertEqual(record["checksum"], hashlib.sha256(body.encode()).hexdigest())
        self.assertEqual(record["slug"], "sample")
        versions = self.store.list_versions(source_id, page["id"])
        self.assertEqual(len(versions), 1)
        self.assertEqual((folder / versions[0]["local_path"]).read_text(), body)

        stored = self.store.get_source(source_id)
        self.assertEqual((stored["kind"], stored.get("sourceOrigin"), stored["name"], stored["homepage"]), ("docs", "upload", "测试文档", ""))
        self.assertEqual(self.store.content_counts()["assets"], 1)
        self.assertIn(task["id"], [item["id"] for item in self.queue.snapshot()[1]])
        self.assertEqual(list((self.data / "uploads").iterdir()), [])

    def test_unsupported_extension_is_rejected_before_a_source_exists(self):
        with self.assertRaisesRegex(ValueError, r"\.docx"):
            self.submit(filename="notes.rtf")
        self.assertEqual(self.store.list_sources(), [self.store.get_source("d2l-zh")])

    def test_every_supported_extension_is_accepted(self):
        samples = {
            "pdf": _make_real_pdf(),
            "epub": _make_real_epub(),
            "html": b"<html><body><h1>Title</h1><p>Body</p></body></html>",
            "htm": b"<html><body><h1>Title</h1><p>Body</p></body></html>",
        }
        for extension, blob in samples.items():
            with self.subTest(extension=extension):
                done = self.finish(self.submit(
                    filename=f"sample.{extension}",
                    data=base64.b64encode(blob).decode(),
                ))
                self.assertEqual(done["status"], "succeeded", done)
                self.assertEqual(done["progress"], 100)

    def test_target_must_be_an_ingest_target_for_the_extension(self):
        with self.assertRaisesRegex(ValueError, "pdf"):
            self.submit(target="pdf")
        self.assertEqual(self.store.list_sources(), [self.store.get_source("d2l-zh")])
        with self.assertRaisesRegex(ValueError, "应为文本"):
            self.submit(target=7)

    def test_target_md_is_accepted_for_a_document(self):
        done = self.finish(self.submit(target="md"))
        self.assertEqual(done["status"], "succeeded", done)

    def test_upload_above_the_size_limit_is_rejected(self):
        with patch.object(file_import, "MAX_UPLOAD_BYTES", 8), self.assertRaisesRegex(ValueError, "上限"):
            self.submit(data=base64.b64encode(b"0123456789").decode())

    def test_data_url_payload_is_accepted(self):
        encoded = base64.b64encode(self.docx_bytes).decode()
        task = self.submit(data=f"data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,{encoded}")
        self.assertEqual(self.finish(task)["status"], "succeeded")

    def test_malformed_base64_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "base64"):
            self.submit(data="不是 base64")

    def test_conversion_failure_keeps_the_task_failed_with_a_readable_error(self):
        failing_service = FileImportService(self.store, self.root, self.queue, converter_class=_FailingDocConverter)
        task = failing_service.submit({
            "name": "坏文档",
            "filename": "broken.docx",
            "data": base64.b64encode(b"not-valid").decode(),
        })
        self.assertTrue(failing_service.join(30))
        done = self.queue.get(task["id"])
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["message"], "文件导入失败")
        self.assertIn("文档已经损坏", done["error"])
        self.assertLess(done["progress"], 100)
        folder = self.root / done["sourceId"]
        self.assertFalse((folder / "manifest.json").exists())
        self.assertEqual(list((folder / "pages").iterdir()) if (folder / "pages").exists() else [], [])

    def test_upload_filename_is_reduced_to_its_basename(self):
        task = self.submit(filename="../../../etc/evil.docx", name=None)
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded", done)
        row = self.store.completed_pages(task["id"], done["sourceId"]).popitem()[1]
        self.assertEqual(row["slug"], "evil")
        self.assertEqual(row["original_url"], "file:///evil.docx")
        self.assertEqual(self.store.get_source(done["sourceId"])["name"], "evil")

    def test_restart_and_retry_of_a_file_task_stay_outside_the_web_queue(self):
        task = self.submit()
        self.finish(task)
        with self.assertRaisesRegex(ImportConflict, "重新上传"):
            self.queue.retry(task["id"])

        interrupted = ImportProgress("task-interrupted", "source-file", status="running",
                                     source={"id": "source-file", "name": "文档", "homepage": "", "kind": "file"})
        self.store.save(interrupted)
        restarted = ImportQueue(self.store, self.root)
        restarted.recover()
        result = restarted.get("task-interrupted")
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["message"], "服务重启，请重新上传文件")
        self.assertEqual(restarted.metrics()["queueDepth"], 0)

    def test_progress_follows_the_converter_and_ends_at_100(self):
        seen: list[int] = []
        original = self.queue.track

        def track(task):
            seen.append(task.progress)
            return original(task)

        self.queue.track = track
        done = self.finish(self.submit())
        self.assertEqual(done["progress"], 100)
        self.assertEqual(seen[0], 0)
        self.assertTrue(any(10 < value < 60 for value in seen), seen)
        self.assertIn(95, seen)

    def test_html_upload_bypasses_the_converter(self):
        html = "<html><body><h1>标题</h1><p>正文</p></body></html>"
        done = self.finish(self.submit(filename="page.html",
                                       data=base64.b64encode(html.encode()).decode()))
        self.assertEqual(done["status"], "succeeded")
        folder = self.root / done["sourceId"]
        body = next((folder / "pages").iterdir()).read_text()
        self.assertIn("<h1>标题</h1>", body)

    def test_markdown_upload_keeps_the_original_markdown_and_a_rendered_snapshot(self):
        markdown = "# 笔记\n\n正文段落\n\n![curve](assets/curve.png)\n"
        done = self.finish(self.submit(filename="notes.md", target="md",
                                       data=base64.b64encode(markdown.encode()).decode()))
        self.assertEqual(done["status"], "succeeded")
        source_id = done["sourceId"]
        folder = self.root / source_id
        page = json.loads((folder / "manifest.json").read_text())["pages"][0]

        body = self.chapters.body(source_id, page["id"])["body"]
        self.assertTrue(body.startswith('<div class="personal-markdown" data-markdown="'))
        self.assertEqual(html_to_markdown(body), markdown.strip())
        snapshot = (folder / page["local_path"]).read_text()
        self.assertIn("笔记", snapshot)

    def test_markdown_ingest_localizes_docx_images_from_the_staging_folder(self):
        done = self.finish(self.submit(filename="sample.docx", target="md"))
        self.assertEqual(done["status"], "succeeded", done)
        folder = self.root / done["sourceId"]
        page = json.loads((folder / "manifest.json").read_text())["pages"][0]
        snapshot = (folder / page["local_path"]).read_text()
        self.assertNotIn("file://", snapshot)
        self.assertIn('src="../assets/', snapshot)
        asset, = (folder / "assets").iterdir()
        self.assertEqual(asset.read_bytes(), _TINY_PNG)
        self.assertEqual(self.store.content_counts()["assets"], 1)
        body = self.chapters.body(done["sourceId"], page["id"])["body"]
        self.assertIn(f"/content/{done['sourceId']}/assets/{asset.name}", body)

    def test_unresolvable_image_reference_records_a_warning_diagnostic(self):
        markdown = "![missing](assets/nope.png)\n"
        task = self.submit(filename="notes.md", target="md",
                           data=base64.b64encode(markdown.encode()).decode())
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded")
        codes = [row["code"] for row in self.store.list_diagnostics(task["id"])]
        self.assertIn("file_asset_missing", codes)

    def test_images_without_a_usable_source_are_dropped_with_a_warning(self):
        html = ('<html><body><p>正文</p><img src="" alt="空">'
                '<img src="assets/nope.png" alt="缺失"></body></html>')
        task = self.submit(filename="page.html", data=base64.b64encode(html.encode()).decode())
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded")
        body = next((self.root / done["sourceId"] / "pages").iterdir()).read_text()
        self.assertIn("正文", body)
        self.assertNotIn("src=", body)
        codes = [row["code"] for row in self.store.list_diagnostics(task["id"])]
        self.assertEqual(codes.count("file_asset_missing"), 2)

    def test_upload_infers_semantic_kind_by_extension(self):
        cases = [
            ("book.epub", _make_real_epub(), "book"),
            ("paper.pdf", _make_real_pdf(), "book"),
            ("guide.docx", self.docx_bytes, "docs"),
            ("page.html", b"<html><body><h1>Title</h1><p>Body</p></body></html>", "docs"),
        ]
        for filename, blob, expected_kind in cases:
            with self.subTest(filename=filename):
                done = self.finish(self.submit(
                    filename=filename,
                    data=base64.b64encode(blob).decode(),
                ))
                self.assertEqual(done["status"], "succeeded", done)
                stored = self.store.get_source(done["sourceId"])
                self.assertEqual(stored["kind"], expected_kind)
                self.assertEqual(stored.get("sourceOrigin"), "upload")

    def test_legacy_file_source_promotes_source_origin_on_edit_and_remains_replaceable(self):
        from server.management import manage
        from server.models import SourceConfig

        legacy = SourceConfig("legacy-pdf", "旧论文", "", kind="file")
        self.store.save_source(legacy)

        # Edit legacy file source to kind='paper' without passing sourceOrigin
        handler = _Handler(
            "/api/sources/legacy-pdf",
            {"source": {"id": "legacy-pdf", "name": "旧论文", "homepage": "", "description": "修订", "kind": "paper"}},
        )
        manage(handler, "PUT", self.store, self.chapters, self.queue)
        self.assertEqual(handler.response[0], 200)
        stored = self.store.get_source("legacy-pdf")
        self.assertEqual(stored["kind"], "paper")
        self.assertEqual(stored.get("sourceOrigin"), "upload")

        # Re-upload replacement must still succeed and keep kind='paper'
        done = self.finish(self.submit(
            filename="updated.html",
            data=base64.b64encode(b"<html><body><h1>New</h1><p>Updated</p></body></html>").decode(),
            replaceSourceId="legacy-pdf",
        ))
        self.assertEqual(done["status"], "succeeded", done)
        after = self.store.get_source("legacy-pdf")
        self.assertEqual(after["kind"], "paper")
        self.assertEqual(after.get("sourceOrigin"), "upload")

    def test_direct_replace_of_legacy_file_source_promotes_source_origin_in_db(self):
        from server.models import SourceConfig

        self.store.save_source(SourceConfig("legacy-direct", "旧上传", "", kind="file"))
        done = self.finish(self.submit(
            filename="v2.html",
            data=base64.b64encode(b"<html><body><h1>V2</h1><p>Body</p></body></html>").decode(),
            replaceSourceId="legacy-direct",
        ))
        self.assertEqual(done["status"], "succeeded", done)
        after = self.store.get_source("legacy-direct")
        self.assertEqual(after["kind"], "file")
        self.assertEqual(after.get("sourceOrigin"), "upload")

    def test_manual_notes_source_is_rejected_for_file_replace(self):
        from server.models import SourceConfig

        self.store.save_source(SourceConfig("my-notes", "个人笔记", "", kind="notes"))
        with self.assertRaisesRegex(ValueError, "仅本地文件导入"):
            self.submit(replaceSourceId="my-notes")

    def test_recover_and_retry_treat_upload_origin_without_file_kind_as_file_task(self):
        from server.models import SourceConfig

        upload_src = SourceConfig("source-upload-docs", "上传文档", "", kind="docs", sourceOrigin="upload")
        self.store.save_source(upload_src)
        interrupted = ImportProgress(
            "task-upload-interrupted",
            upload_src.id,
            status="running",
            source=upload_src.as_dict(),
        )
        self.store.save(interrupted)

        restarted = ImportQueue(self.store, self.root)
        restarted.recover()
        result = restarted.get("task-upload-interrupted")
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["message"], "服务重启，请重新上传文件")
        self.assertIsNone(self.store.get_source(upload_src.id))
        with self.assertRaisesRegex(ImportConflict, "重新上传"):
            restarted.retry("task-upload-interrupted")


class _Handler:
    def __init__(self, path: str, payload: dict):
        self.path = path
        self.payload = payload
        self.response = None

    def read_json(self) -> dict:
        return self.payload

    def send_json(self, status: int, payload: object, **_kwargs) -> None:
        self.response = status, payload


class FileImportRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls._env = patch.dict(os.environ, {
            "LEARNING_CONTENT_DIR": str(Path(cls._tmp.name) / "content"),
            "LEARNING_DATA_DIR": str(Path(cls._tmp.name) / "data"),
        })
        cls._env.start()
        from server import import_server
        cls.server = import_server

    @classmethod
    def tearDownClass(cls):
        cls._env.stop()
        cls._tmp.cleanup()

    def call(self, payload: dict):
        handler = _Handler("/api/import/file", payload)
        self.assertTrue(self.server.Handler.handle_import(handler, "POST"))
        return handler.response

    def test_route_returns_202_and_the_task_object(self):
        task = {"id": "task-1", "sourceId": "source-1", "status": "queued", "progress": 0}
        with patch.object(self.server, "FILE_IMPORTS") as service:
            service.submit.return_value = task
            status, payload = self.call({"filename": "a.docx", "data": "AA=="})
        self.assertEqual((status, payload), (202, task))
        service.submit.assert_called_once_with({"filename": "a.docx", "data": "AA=="})

    def test_invalid_upload_is_a_client_error(self):
        with patch.object(self.server, "FILE_IMPORTS") as service:
            service.submit.side_effect = ValueError("目前仅支持导入 .docx 文件")
            status, payload = self.call({"filename": "a.txt", "data": "AA=="})
        self.assertEqual(status, 400)
        self.assertIn(".docx", payload["error"])

    def test_chapter_import_route_returns_201_and_invalidates_frameworks_cache(self):
        created = {"pageId": "page-1", "id": "page-1", "sourceId": "s1", "title": "章节一", "parentId": None, "format": "md", "assetCount": 0}
        handler = _Handler("/api/sources/s1/chapters/import-file", {"filename": "note.md", "data": "IyDkuK3mloc="})
        with patch.object(self.server, "FILE_IMPORTS") as service, \
             patch.object(self.server, "invalidate_source_frameworks_cache") as invalidate:
            service.import_chapter.return_value = created
            self.assertTrue(self.server.Handler.handle_chapter_import(handler, "POST"))
        self.assertEqual(handler.response, (201, created))
        service.import_chapter.assert_called_once_with("s1", {"filename": "note.md", "data": "IyDkuK3mloc="}, self.server.CHAPTERS)
        invalidate.assert_called_once_with("s1")

    def test_chapter_import_route_maps_errors_to_4xx(self):
        for exc, expected in [
            (LookupError("资料源不存在"), 404),
            (ValueError("不支持的格式"), 400),
            (file_import.FileeError("转换失败"), 422),
        ]:
            handler = _Handler("/api/sources/missing/chapters/import-file", {"filename": "a.md", "data": "AA=="})
            with patch.object(self.server, "FILE_IMPORTS") as service:
                service.import_chapter.side_effect = exc
                self.assertTrue(self.server.Handler.handle_chapter_import(handler, "POST"))
            status, body = handler.response
            self.assertEqual(status, expected)
            self.assertIn("error", body)


class ChapterFileImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.store = TaskStore(Path(self.tmp.name) / "data" / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.imports = ImportQueue(self.store, self.root, workers=1, manual_login=True)
        convert_formats.reset_cache()
        self.service = FileImportService(self.store, self.root, self.imports)
        self.source = SourceConfig("local-notes", "个人学习笔记", "", description="本地资料源", kind="book")
        self.store.save_source(self.source)

    def tearDown(self):
        convert_formats.reset_cache()
        self.tmp.cleanup()

    def test_import_markdown_chapter_with_inline_image_and_heading_title(self):
        png_b64 = base64.b64encode(_TINY_PNG).decode()
        md = f"# 反向传播笔记\n\n正文段落。\n\n![示意图](data:image/png;base64,{png_b64})\n"
        result = self.service.import_chapter(
            self.source.id,
            {"filename": "backprop.md", "data": base64.b64encode(md.encode("utf-8")).decode()},
            self.chapters,
        )
        self.assertEqual(result["title"], "反向传播笔记")
        self.assertEqual(result["sourceId"], self.source.id)
        self.assertEqual(result["format"], "md")
        self.assertEqual(result["assetCount"], 1)

        digest = hashlib.sha256(_TINY_PNG).hexdigest()
        asset_path = self.root / self.source.id / "assets" / f"{digest}.png"
        self.assertTrue(asset_path.is_file())
        body = self.chapters.body(self.source.id, result["pageId"])["body"]
        self.assertIn('class="personal-markdown"', body)
        self.assertIn(f"/content/{self.source.id}/assets/{digest}.png", body)
        self.assertNotIn("data:image/png", body)

    def test_import_html_chapter_strips_scripts_and_localizes_assets(self):
        png_b64 = base64.b64encode(_TINY_PNG).decode()
        html = (
            "<!doctype html><html><head><title>网页标题</title><script>alert(1)</script></head>"
            f"<body><h1>HTML 导入章节</h1><p>核心正文</p><img src=\"data:image/png;base64,{png_b64}\"></body></html>"
        )
        result = self.service.import_chapter(
            self.source.id,
            {"filename": "sample.html", "data": base64.b64encode(html.encode("utf-8")).decode()},
            self.chapters,
        )
        self.assertEqual(result["title"], "HTML 导入章节")
        self.assertEqual(result["format"], "html")
        self.assertEqual(result["assetCount"], 1)

        digest = hashlib.sha256(_TINY_PNG).hexdigest()
        body = self.chapters.body(self.source.id, result["pageId"])["body"]
        self.assertIn("核心正文", body)
        self.assertNotIn("alert(1)", body)
        self.assertIn(f"/content/{self.source.id}/assets/{digest}.png", body)

    def test_import_docx_chapter_converts_to_markdown_with_embedded_image_and_parent(self):
        parent = self.chapters.change(self.source.id, None, "create", {"title": "父章节", "body": "<p>父</p>"})
        docx_bytes = _make_real_docx(with_image=True)
        result = self.service.import_chapter(
            self.source.id,
            {
                "filename": "lecture.docx",
                "data": base64.b64encode(docx_bytes).decode(),
                "parentId": parent["id"],
            },
            self.chapters,
        )
        self.assertEqual(result["title"], "文档标题")
        self.assertEqual(result["parentId"], parent["id"])
        self.assertEqual(result["format"], "md")
        self.assertGreaterEqual(result["assetCount"], 1)

        assets = list((self.root / self.source.id / "assets").iterdir())
        self.assertEqual(len(assets), 1)
        body = self.chapters.body(self.source.id, result["pageId"])["body"]
        self.assertIn('class="personal-markdown"', body)
        self.assertIn(f"/content/{self.source.id}/assets/{assets[0].name}", body)

        pages = self.chapters.list(self.source.id)["pages"]
        self.assertEqual([p["id"] for p in pages], [parent["id"], result["pageId"]])

    def test_import_chapter_validation_errors(self):
        with self.assertRaises(LookupError):
            self.service.import_chapter("nonexistent", {"filename": "a.md", "data": "IyBh"}, self.chapters)

        self.store.set_archived(self.source.id, True)
        with self.assertRaises(LookupError):
            self.service.import_chapter(self.source.id, {"filename": "a.md", "data": "IyBh"}, self.chapters)
        self.store.set_archived(self.source.id, False)

        with self.assertRaises(ValueError):
            self.service.import_chapter(self.source.id, {"filename": "notes.rtf", "data": "aGVsbG8="}, self.chapters)

        with self.assertRaises(ValueError):
            self.service.import_chapter(self.source.id, {"filename": "empty.md", "data": ""}, self.chapters)

        with patch.object(file_import, "MAX_UPLOAD_BYTES", 8):
            with self.assertRaises(ValueError):
                self.service.import_chapter(
                    self.source.id,
                    {"filename": "big.md", "data": base64.b64encode(b"0123456789").decode()},
                    self.chapters,
                )

        with self.assertRaises(ValueError):
            self.service.import_chapter(
                self.source.id,
                {"filename": "a.md", "data": base64.b64encode(b"# Hi\n\nBody").decode(), "parentId": "missing-parent"},
                self.chapters,
            )


if __name__ == "__main__":
    unittest.main()
