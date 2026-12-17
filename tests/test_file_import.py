"""Filee-backed multi-format import: converter contract, publishing and the HTTP route."""
import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from server import convert_formats, file_import
from server.chapters import Chapters
from server.exporter import html_to_markdown
from server.file_import import FileImportService
from server.convert_jobs import ConvertJobService
from server.import_queue import ImportConflict, ImportQueue
from server.models import ImportProgress
from server.task_store import TaskStore


# A stand-in for the real Filee CLI: it answers `formats`/`engines`, writes the
# documented output layout, streams the documented stderr progress events and
# prints the documented JSON report, so no test depends on the installed binary.
FAKE_CLI = '''#!__PYTHON__
import base64
import json
import os
import re
import sys
from pathlib import Path

MODE = "__MODE__"
args = sys.argv[1:]


def flag(name, default=None):
    return args[args.index(name) + 1] if name in args else default


log = os.environ.get("FAKE_CLI_LOG")
if log:
    with open(log, "a", encoding="utf-8") as handle:
        handle.write(" ".join(args) + "\\n")

CATALOG = {
    "docx": ("DOCX", ["docx"], ["pdf", "docx", "epub", "hwpx", "txt", "md", "html", "svg"]),
    "pdf": ("PDF", ["pdf"], ["pdf", "docx", "epub", "hwpx", "txt", "md", "html"]),
    "epub": ("EPUB", ["epub"], ["pdf", "docx", "epub", "hwpx", "txt", "md", "html"]),
    "hwpx": ("HWPX", ["hwpx"], ["pdf", "docx", "epub", "hwpx", "txt", "md", "html"]),
    "md": ("Markdown", ["md", "markdown"], ["pdf", "docx", "epub", "hwpx", "txt", "html"]),
    "html": ("HTML", ["html", "htm"], ["pdf", "docx", "epub", "hwpx", "txt", "md"]),
}

if args[:1] == ["formats"]:
    if len(args) > 1 and not args[1].startswith("-"):
        key = args[1]
        if key not in CATALOG:
            print(json.dumps({"error": "unknown format", "errorKey": "cli.unknown"}))
            sys.exit(2)
        name, extensions, targets = CATALOG[key]
        print(json.dumps({"id": key, "name": name, "category": "document",
                          "extensions": extensions, "writable": True, "targets": targets,
                          "withEngines": ["svg"], "needsEngines": {"svg": ["libreoffice"]}}))
    else:
        print(json.dumps({"formats": [
            {"id": key, "name": value[0], "category": "document", "extensions": value[1],
             "writable": True} for key, value in CATALOG.items()]}))
    sys.exit(0)

if args[:1] == ["engines"]:
    print(json.dumps({"platform": "test", "engines": [
        {"id": "libreoffice", "status": "notinstalled"},
        {"id": "pandoc", "status": "notinstalled"}]}))
    sys.exit(0)

if args[:1] != ["convert"] or "--json" not in args:
    print("unexpected arguments: " + " ".join(args), file=sys.stderr)
    sys.exit(9)

source = Path(args[1])
target = flag("--to")
outdir = Path(flag("-o"))
outdir.mkdir(parents=True, exist_ok=True)

if "--quiet" not in args:
    for fraction in (0.25, 0.5, 0.75, 1.0):
        print(json.dumps({"event": "progress", "source": str(source), "fraction": fraction}),
              file=sys.stderr)
        sys.stderr.flush()

if MODE == "garbage":
    print("not json at all")
    sys.exit(2)

if target == "md":
    out = outdir / (source.stem + ".md")
    side = outdir / (source.stem + "_files")
    side.mkdir(parents=True, exist_ok=True)
    (side / "img0001.png").write_bytes(b"side-car-png")
    out.write_text("# 文档标题\\n\\n正文\\n\\n![image](" + source.stem + "_files/img0001.png)\\n",
                   encoding="utf-8")
    print(json.dumps({"converted": 1, "failed": 0, "files": [
        {"source": str(source), "state": "done", "outputs": [str(out)]}]}))
    sys.exit(0)

out = outdir / (source.stem + ".html")
png = base64.b64encode(b"fake-png-bytes").decode()
if source.suffix.lower() in (".md", ".markdown"):
    body = source.read_text(encoding="utf-8")

    def to_img(match):
        dest = match.group(1)
        if dest.startswith(("data:", "http:", "https:", "/")):
            return '<img src="' + dest + '">'
        return '<img src="file://' + str(source.parent / dest) + '">'

    parts = [re.sub(r"!\\[[^\\]]*\\]\\(([^)]+)\\)", to_img, body)]
else:
    parts = [
        "<p><strong>文档标题</strong></p>",
        "<h1>小节</h1>",
        "<p>正文</p>",
        '<img src="data:image/png;base64,' + png + '">',
    ]
    if MODE == "resources":
        (outdir / "figure.png").write_bytes(b"side-car-image")
        parts.append('<img src="figure.png">')
    if source.stem == "missing":
        parts.append('<img src="missing-image.png">')

html = (
    "<!DOCTYPE html><html><head><title>t</title><style>body{margin:0}</style></head>"
    "<body>" + "".join(parts) + "<script>alert(1)</script></body></html>"
)
if MODE in ("ok", "resources"):
    out.write_text(html, encoding="utf-8")
    print(json.dumps({"converted": 1, "failed": 0, "files": [
        {"source": str(source), "state": "done", "outputs": [str(out)]}]}))
elif MODE == "failed":
    print(json.dumps({"converted": 0, "failed": 1, "files": [
        {"source": str(source), "state": "failed", "outputs": [], "error": "文档已经损坏"}]}))
    sys.exit(1)
elif MODE == "state_failed":
    print(json.dumps({"converted": 0, "failed": 1, "files": [
        {"source": str(source), "state": "failed", "outputs": [], "error": "不支持的元素"}]}))
else:
    print("not json at all")
    sys.exit(2)
'''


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
        self.cli = base / "fake-filee"
        self.log = base / "cli.log"
        self.write_cli("ok")
        env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli), "FAKE_CLI_LOG": str(self.log)})
        env.start()
        self.addCleanup(env.stop)
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)
        self.service = FileImportService(self.store, self.root, self.queue)

    def write_cli(self, mode: str) -> None:
        self.cli.write_text(FAKE_CLI.replace("__PYTHON__", sys.executable).replace("__MODE__", mode))
        self.cli.chmod(0o755)

    def submit(self, **overrides) -> dict:
        payload = {"name": "测试文档", "filename": "sample.docx",
                   "data": base64.b64encode(b"PK-fake-docx").decode()}
        payload.update(overrides)
        return self.service.submit(payload)

    def finish(self, task: dict) -> dict:
        self.assertTrue(self.service.join(30), "转换没有在超时内结束")
        return self.queue.get(task["id"])

    def cli_calls(self) -> list[str]:
        return self.log.read_text(encoding="utf-8").splitlines() if self.log.exists() else []

    @staticmethod
    def _synthetic_docx(*, missing_image: bool = False) -> bytes:
        """A small real OOXML package exercising the layout analyser branches."""
        document = b'''<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:cols w:num="2"/><w:p><w:r><w:t>Columns</w:t></w:r></w:p><w:txbxContent><w:p><w:r><w:t>Text box</w:t></w:r></w:p></w:txbxContent><w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr></w:tc></w:tr></w:tbl><w:p><w:r><w:drawing><wp:anchor><wp:wrapSquare/><a:blip r:embed="rId1"/></wp:anchor></w:drawing></w:r></w:p></w:body></w:document>'''
        rels = b'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.png"/></Relationships>'''
        import io
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as archive:
            archive.writestr('word/document.xml', document)
            archive.writestr('word/_rels/document.xml.rels', rels)
            if not missing_image:
                archive.writestr('word/media/image.png', b'\x89PNG\r\n\x1a\nfixture')
        return out.getvalue()

    def test_real_complex_docx_import_preserves_layout_source_metadata_and_assets(self):
        fixture = self._synthetic_docx()
        task = self.submit(filename='complex.docx', data=base64.b64encode(fixture).decode())
        done = self.finish(task)
        self.assertEqual(done['status'], 'succeeded')
        folder = self.root / done['sourceId']
        manifest = json.loads((folder / 'manifest.json').read_text())
        page = manifest['pages'][0]
        self.assertEqual(page['layout_complexity'], 'complex')
        for feature in ('columns', 'text_boxes', 'floating_or_anchored', 'image_wrap', 'complex_tables'):
            with self.subTest(feature=feature):
                self.assertIn(feature, page['features'])
        self.assertEqual(manifest['layout_preservation']['track'], 'preserved_source')
        self.assertEqual(manifest['layout_preservation']['source'], 'source/complex.docx')
        self.assertEqual((folder / 'source/complex.docx').read_bytes(), fixture)
        self.assertTrue(any(path.suffix == '.png' for path in (folder / 'assets').iterdir()))
        service = ConvertJobService(converter_class=file_import.FileeConverter)
        job = service.submit_export(self.store, self.chapters, done['sourceId'], None, 'pdf', visual=True)
        self.assertTrue(service.join(30))
        result = service.get(job['id'])
        if result['status'] == 'failed':
            self.assertIn('layout_preservation_unavailable', result.get('error', ''))
        else:
            self.assertEqual(result['status'], 'succeeded')
            self.assertTrue(service.path(job['id']).is_file())

    def test_real_complex_docx_markdown_import_preserves_layout_source_metadata(self):
        fixture = self._synthetic_docx()
        task = self.submit(filename='complex-md.docx', target='md', data=base64.b64encode(fixture).decode())
        done = self.finish(task)
        self.assertEqual(done['status'], 'succeeded')
        folder = self.root / done['sourceId']
        manifest = json.loads((folder / 'manifest.json').read_text())
        page = manifest['pages'][0]
        self.assertEqual(page['layout_complexity'], 'complex')
        for feature in ('columns', 'text_boxes', 'floating_or_anchored', 'image_wrap', 'complex_tables'):
            with self.subTest(feature=feature):
                self.assertIn(feature, page['features'])
        self.assertEqual(manifest['layout_preservation']['track'], 'preserved_source')
        self.assertEqual(manifest['layout_preservation']['source'], 'source/complex-md.docx')
        self.assertEqual((folder / 'source/complex-md.docx').read_bytes(), fixture)

    def test_complex_docx_missing_image_records_file_asset_missing(self):
        task = self.submit(filename='missing.docx', data=base64.b64encode(self._synthetic_docx(missing_image=True)).decode())
        done = self.finish(task)
        self.assertEqual(done['status'], 'succeeded')
        codes = [item['code'] for item in self.store.list_diagnostics(done['id'])]
        self.assertIn('file_asset_missing', codes)

    def test_simple_document_semantic_export_remains_unchanged(self):
        task = self.submit(filename='simple.docx')
        done = self.finish(task)
        self.assertEqual(done['status'], 'succeeded')
        page = json.loads((self.root / done['sourceId'] / 'manifest.json').read_text())['pages'][0]
        self.assertEqual(page['layout_complexity'], 'simple')
        self.assertEqual(page['features'], [])

    def test_upload_publishes_page_manifest_asset_and_succeeded_task(self):
        task = self.submit()
        self.assertEqual(task["status"], "queued")
        self.assertEqual(task["progress"], 0)
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded")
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
        self.assertIn("<p>正文</p>", body)
        self.assertIn("<h1>小节</h1>", body)
        for forbidden in ("<style", "<script", "<head", "<body", "data:image"):
            self.assertNotIn(forbidden, body)
        asset, = (folder / "assets").iterdir()
        self.assertEqual(asset.read_bytes(), b"fake-png-bytes")
        self.assertEqual(asset.suffix, ".png")
        self.assertIn(f'src="../assets/{asset.name}"', body)

        record = self.store.completed_record(task["id"], page["id"])
        self.assertEqual(record["checksum"], hashlib.sha256(body.encode()).hexdigest())
        self.assertEqual(record["slug"], "sample")
        versions = self.store.list_versions(source_id, page["id"])
        self.assertEqual(len(versions), 1)
        self.assertEqual((folder / versions[0]["local_path"]).read_text(), body)

        stored = self.store.get_source(source_id)
        self.assertEqual((stored["kind"], stored["name"], stored["homepage"]), ("file", "测试文档", ""))
        self.assertEqual(self.store.content_counts()["assets"], 1)
        self.assertIn(task["id"], [item["id"] for item in self.queue.snapshot()[1]])
        # The staging copy must not outlive the conversion.
        self.assertEqual(list((self.data / "uploads").iterdir()), [])

    def test_side_car_images_next_to_the_output_are_copied_into_assets(self):
        self.write_cli("resources")
        task = self.submit(filename="图解.docx")
        self.assertEqual(self.finish(task)["status"], "succeeded")
        source_id = self.queue.get(task["id"])["sourceId"]
        folder = self.root / source_id
        archived = {path.name: path.read_bytes() for path in (folder / "assets").iterdir()}
        self.assertEqual(sorted(archived.values()), [b"fake-png-bytes", b"side-car-image"])
        body = next((folder / "pages").iterdir()).read_text()
        self.assertNotIn('src="figure.png"', body)
        self.assertEqual(body.count('src="../assets/'), 2)
        self.assertEqual(self.store.content_counts()["assets"], 2)

    def test_unsupported_extension_is_rejected_before_a_source_exists(self):
        with self.assertRaisesRegex(ValueError, r"\.docx"):
            self.submit(filename="notes.txt")
        self.assertEqual(self.store.list_sources(), [self.store.get_source("d2l-zh")])

    def test_every_supported_extension_is_accepted(self):
        for extension in ("pdf", "epub", "hwpx", "html", "htm"):
            with self.subTest(extension=extension):
                done = self.finish(self.submit(filename=f"sample.{extension}"))
                self.assertEqual(done["status"], "succeeded")
                self.assertEqual(done["progress"], 100)

    def test_target_must_be_an_ingest_target_for_the_extension(self):
        with self.assertRaisesRegex(ValueError, "pdf"):
            self.submit(target="pdf")
        self.assertEqual(self.store.list_sources(), [self.store.get_source("d2l-zh")])
        with self.assertRaisesRegex(ValueError, "应为文本"):
            self.submit(target=7)

    def test_target_md_is_accepted_for_a_document(self):
        done = self.finish(self.submit(target="md"))
        self.assertEqual(done["status"], "succeeded")

    def test_upload_above_the_size_limit_is_rejected(self):
        with patch.object(file_import, "MAX_UPLOAD_BYTES", 8), self.assertRaisesRegex(ValueError, "上限"):
            self.submit(data=base64.b64encode(b"0123456789").decode())

    def test_data_url_payload_is_accepted(self):
        encoded = base64.b64encode(b"PK-fake-docx").decode()
        task = self.submit(data=f"data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,{encoded}")
        self.assertEqual(self.finish(task)["status"], "succeeded")

    def test_malformed_base64_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "base64"):
            self.submit(data="不是 base64")

    def test_conversion_failure_keeps_the_task_failed_with_a_readable_error(self):
        self.write_cli("failed")
        task = self.submit()
        done = self.finish(task)
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["message"], "文件导入失败")
        self.assertIn("文档已经损坏", done["error"])
        self.assertIn("退出码 1", done["error"])
        self.assertLess(done["progress"], 100)
        folder = self.root / done["sourceId"]
        self.assertFalse((folder / "manifest.json").exists())
        self.assertEqual(list((folder / "pages").iterdir()) if (folder / "pages").exists() else [], [])
        diagnostics = self.store.list_diagnostics(task["id"])
        self.assertEqual([row["code"] for row in diagnostics], ["filee_failed"])

    def test_reported_failure_state_fails_even_with_exit_zero(self):
        self.write_cli("state_failed")
        done = self.finish(self.submit())
        self.assertEqual(done["status"], "failed")
        self.assertIn("不支持的元素", done["error"])

    def test_unparsable_report_reports_the_exit_code(self):
        self.write_cli("garbage")
        done = self.finish(self.submit())
        self.assertEqual(done["status"], "failed")
        self.assertIn("退出码 2", done["error"])
        self.assertIn("not json", done["error"])

    def test_missing_converter_binary_is_reported_once(self):
        missing = str(self.cli) + "-missing"
        with patch.dict(os.environ, {"FILEE_CLI": missing}):
            self.assertFalse(Path(missing).exists())
            done = self.finish(self.submit())
        self.assertEqual(done["status"], "failed")
        self.assertIn("未找到 Filee", done["error"])

    def test_upload_filename_is_reduced_to_its_basename(self):
        task = self.submit(filename="../../../etc/evil.docx", name=None)
        done = self.finish(task)
        self.assertEqual(done["status"], "succeeded")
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
        self.assertEqual([call for call in self.cli_calls() if " convert " in f" {call} "], [])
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
        # The snapshot keeps the rendered HTML the reader falls back to.
        snapshot = (folder / page["local_path"]).read_text()
        self.assertIn("笔记", snapshot)

    def test_markdown_ingest_localizes_file_url_images_from_the_staging_folder(self):
        done = self.finish(self.submit(filename="sample.docx", target="md"))
        self.assertEqual(done["status"], "succeeded")
        folder = self.root / done["sourceId"]
        page = json.loads((folder / "manifest.json").read_text())["pages"][0]
        snapshot = (folder / page["local_path"]).read_text()
        self.assertNotIn("file://", snapshot)
        self.assertIn('src="../assets/', snapshot)
        asset, = (folder / "assets").iterdir()
        self.assertEqual(asset.read_bytes(), b"side-car-png")
        self.assertEqual(self.store.content_counts()["assets"], 1)
        # The editable Markdown has to resolve in the app and in exports too.
        body = self.chapters.body(done["sourceId"], page["id"])["body"]
        self.assertIn(f"/content/{done['sourceId']}/assets/{asset.name}", body)
        self.assertNotIn("_files/img0001.png", body)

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
    """Exercise the route through the real handler without the real content folder."""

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
    """End-to-end chapter-level local document import into an existing source."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.store = TaskStore(Path(self.tmp.name) / "data" / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.imports = ImportQueue(self.store, self.root, workers=1, manual_login=True)
        self.cli = Path(self.tmp.name) / "fake-filee"
        self.cli.write_text(FAKE_CLI.replace("__PYTHON__", sys.executable).replace("__MODE__", "ok"))
        self.cli.chmod(0o755)
        self.env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli)})
        self.env.start()
        convert_formats.reset_cache()
        self.service = FileImportService(self.store, self.root, self.imports)
        from server.models import SourceConfig
        self.source = SourceConfig("local-notes", "个人学习笔记", "", description="本地资料源", kind="book")
        self.store.save_source(self.source)

    def tearDown(self):
        self.env.stop()
        convert_formats.reset_cache()
        self.tmp.cleanup()

    def test_import_markdown_chapter_with_inline_image_and_heading_title(self):
        png_bytes = b"\x89PNG\r\n\x1a\nfake-md-png"
        png_b64 = base64.b64encode(png_bytes).decode()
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

        catalog = self.chapters.list(self.source.id)["pages"]
        self.assertEqual(len(catalog), 1)
        self.assertEqual(catalog[0]["id"], result["pageId"])

        digest = hashlib.sha256(png_bytes).hexdigest()
        asset_path = self.root / self.source.id / "assets" / f"{digest}.png"
        self.assertTrue(asset_path.is_file())
        self.assertEqual(asset_path.read_bytes(), png_bytes)

        body = self.chapters.body(self.source.id, result["pageId"])["body"]
        self.assertIn('class="personal-markdown"', body)
        self.assertIn(f"/content/{self.source.id}/assets/{digest}.png", body)
        self.assertNotIn("data:image/png", body)

    def test_import_html_chapter_strips_scripts_and_localizes_assets(self):
        png_bytes = b"\x89PNG\r\n\x1a\nfake-html-png"
        png_b64 = base64.b64encode(png_bytes).decode()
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

        digest = hashlib.sha256(png_bytes).hexdigest()
        asset_path = self.root / self.source.id / "assets" / f"{digest}.png"
        self.assertTrue(asset_path.is_file())

        body = self.chapters.body(self.source.id, result["pageId"])["body"]
        self.assertIn("核心正文", body)
        self.assertNotIn("alert(1)", body)
        self.assertIn(f"/content/{self.source.id}/assets/{digest}.png", body)

    def test_import_docx_chapter_converts_to_markdown_with_sidecar_image_and_parent(self):
        parent = self.chapters.change(self.source.id, None, "create", {"title": "父章节", "body": "<p>父</p>"})
        result = self.service.import_chapter(
            self.source.id,
            {
                "filename": "lecture.docx",
                "data": base64.b64encode(b"PK\x03\x04fake-docx").decode(),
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
        self.assertNotIn("_files/img0001.png", body)

        pages = self.chapters.list(self.source.id)["pages"]
        self.assertEqual([p["id"] for p in pages], [parent["id"], result["pageId"]])

    def test_import_chapter_validation_errors(self):
        # Missing source
        with self.assertRaises(LookupError):
            self.service.import_chapter("nonexistent", {"filename": "a.md", "data": "IyBh"}, self.chapters)

        # Archived source
        self.store.set_archived(self.source.id, True)
        with self.assertRaises(LookupError):
            self.service.import_chapter(self.source.id, {"filename": "a.md", "data": "IyBh"}, self.chapters)
        self.store.set_archived(self.source.id, False)

        # Unsupported format
        with self.assertRaises(ValueError):
            self.service.import_chapter(self.source.id, {"filename": "notes.txt", "data": "aGVsbG8="}, self.chapters)

        # Empty file
        with self.assertRaises(ValueError):
            self.service.import_chapter(self.source.id, {"filename": "empty.md", "data": ""}, self.chapters)

        # Oversized file
        with patch.object(file_import, "MAX_UPLOAD_BYTES", 8):
            with self.assertRaises(ValueError):
                self.service.import_chapter(
                    self.source.id,
                    {"filename": "big.md", "data": base64.b64encode(b"0123456789").decode()},
                    self.chapters,
                )

        # Missing parentId
        with self.assertRaises(ValueError):
            self.service.import_chapter(
                self.source.id,
                {"filename": "a.md", "data": base64.b64encode(b"# Hi\n\nBody").decode(), "parentId": "missing-parent"},
                self.chapters,
            )


if __name__ == "__main__":
    unittest.main()
