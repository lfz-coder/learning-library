"""Export conversion: staged Markdown, assets, the job route and its guards."""
import io
import json
import os
import re
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from server import convert_formats
from server.chapters import Chapters
from server.convert_jobs import ConvertJobService
from server.framework_scope import FrameworkSelectionRequired
from server.exporter import (export_chapter_markdown, export_source_markdown, export_source_zip,
                             materialize_chapter, materialize_source)
from server.file_import import FileeConverter
from server.models import SourceConfig
from server.task_store import TaskStore

FAKE_CLI = '''#!__PYTHON__
import json
import sys
from pathlib import Path

MODE = "__MODE__"
args = sys.argv[1:]
if args[:1] != ["convert"] or "--json" not in args:
    print("unexpected arguments: " + " ".join(args), file=sys.stderr)
    sys.exit(9)
source = Path(args[1])
target = args[args.index("--to") + 1]
outdir = Path(args[args.index("-o") + 1])
outdir.mkdir(parents=True, exist_ok=True)
for fraction in (0.5, 1.0):
    print(json.dumps({"event": "progress", "source": str(source), "fraction": fraction}),
          file=sys.stderr)
    sys.stderr.flush()
if MODE == "failed":
    print(json.dumps({"converted": 0, "failed": 1, "files": [
        {"source": str(source), "state": "failed", "outputs": [], "error": "转换引擎不可用"}]}))
    sys.exit(1)
out = outdir / (source.stem + "." + target)
if target == "html":
    out.write_text('<html><body><img src="file://' + str(source.parent / "assets" / "curve.png")
                   + '"><p>正文</p></body></html>', encoding="utf-8")
else:
    out.write_bytes(b"converted:" + target.encode())
print(json.dumps({"converted": 1, "failed": 0, "files": [
    {"source": str(source), "state": "done", "outputs": [str(out)]}]}))
'''


def _without_timestamp(text: str) -> str:
    return re.sub(r'exported_at: "[^"]*"', 'exported_at: "X"', text)


class ExportConvertTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = TaskStore(self.root / "tasks.sqlite")
        self.content = self.root / "content"
        self.chapters = Chapters(self.store, self.content)
        self._plain_source()
        self._rich_source()
        self.cli = self.root / "fake-filee"
        self.write_cli("ok")
        env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli)})
        env.start()
        self.addCleanup(env.stop)
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)

    def write_cli(self, mode: str) -> None:
        self.cli.write_text(FAKE_CLI.replace("__PYTHON__", sys.executable).replace("__MODE__", mode))
        self.cli.chmod(0o755)

    def _plain_source(self) -> None:
        self.store.save_source(SourceConfig(id="plain", name="纯文本笔记", kind="book", homepage="",
                                            description="离线知识库测试"))
        folder = self.content / "plain"
        (folder / "pages").mkdir(parents=True)
        (folder / "pages" / "ch1.html").write_text(
            "<h1>第一章</h1><p>正文一段。</p>", encoding="utf-8")
        (folder / "pages" / "ch2.html").write_text("<h2>1.1 小节</h2><p>更多正文。</p>", encoding="utf-8")
        (folder / "manifest.json").write_text(json.dumps({"pages": [
            {"id": "ch1", "title": "第一章", "order": 0, "parentId": None, "localPath": "pages/ch1.html"},
            {"id": "ch2", "title": "1.1 小节", "order": 1, "parentId": "ch1", "localPath": "pages/ch2.html"},
        ]}, ensure_ascii=False), encoding="utf-8")
        self.chapters.reading_state("plain", "ch1", {"note": "重点", "progress": 40})

    def _rich_source(self) -> None:
        self.store.save_source(SourceConfig(id="rich", name="带图笔记", kind="book", homepage=""))
        folder = self.content / "rich"
        (folder / "pages").mkdir(parents=True)
        (folder / "assets").mkdir(parents=True)
        (folder / "assets" / "curve.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        (folder / "pages" / "p1.html").write_text(
            '<h1>图章节</h1><figure><img src="/content/rich/assets/curve.png" alt="损失曲线">'
            '<figcaption>训练曲线</figcaption></figure>', encoding="utf-8")
        (folder / "manifest.json").write_text(json.dumps({"pages": [
            {"id": "p1", "title": "图章节", "order": 0, "parentId": None, "localPath": "pages/p1.html"},
        ]}, ensure_ascii=False), encoding="utf-8")

    # -- staging ----------------------------------------------------------

    def test_staged_chapter_markdown_matches_the_synchronous_export(self):
        stem, staged, assets = materialize_chapter(self.store, self.chapters, "plain", "ch1")
        filename, expected = export_chapter_markdown(self.store, self.chapters, "plain", "ch1")
        self.assertEqual(stem, "第一章")
        self.assertEqual(filename, f"{stem}.md")
        self.assertEqual(_without_timestamp(staged), _without_timestamp(expected))
        self.assertEqual(assets, {})

    def test_staged_source_markdown_matches_the_synchronous_export(self):
        stem, staged, assets = materialize_source(self.store, self.chapters, "plain")
        filename, expected = export_source_markdown(self.store, self.chapters, "plain")
        self.assertEqual(stem, "纯文本笔记")
        self.assertEqual(filename, f"{stem}.md")
        self.assertEqual(_without_timestamp(staged), _without_timestamp(expected))
        self.assertEqual(assets, {})

    def test_assets_are_rewritten_to_relative_paths(self):
        stem, staged, assets = materialize_chapter(self.store, self.chapters, "rich", "p1")
        self.assertEqual(stem, "图章节")
        self.assertEqual(list(assets), ["assets/curve.png"])
        self.assertEqual(assets["assets/curve.png"], b"\x89PNG\r\n\x1a\nfake")
        self.assertIn("![损失曲线](assets/curve.png)", staged)
        self.assertNotIn("/content/rich/assets/curve.png", staged)

    def test_the_job_stages_the_markdown_and_its_assets(self):
        service = ConvertJobService(converter_class=FileeConverter)
        job = service.submit_export(self.store, self.chapters, "rich", "p1", "pdf")
        self.assertEqual(job["kind"], "export")
        self.assertEqual(job["count"], 1)
        self.assertEqual(job["target"], "pdf")
        self.assertTrue(service.join(30))
        done = service.get(job["id"])
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["result"]["filename"], "图章节.pdf")
        self.assertEqual(done["result"]["contentType"], "application/pdf")
        self.assertEqual(service.path(job["id"]).read_bytes(), b"converted:pdf")

    def test_html_export_inlines_the_images(self):
        service = ConvertJobService(converter_class=FileeConverter)
        job = service.submit_export(self.store, self.chapters, "rich", "p1", "html")
        self.assertTrue(service.join(30))
        done = service.get(job["id"])
        self.assertEqual(done["status"], "succeeded")
        html = service.path(job["id"]).read_text(encoding="utf-8")
        self.assertNotIn("file://", html)
        self.assertIn("data:image/png;base64,", html)

    def test_a_failing_cli_fails_the_job_with_a_readable_error(self):
        self.write_cli("failed")
        service = ConvertJobService(converter_class=FileeConverter)
        job = service.submit_export(self.store, self.chapters, "plain", None, "epub")
        self.assertTrue(service.join(30))
        done = service.get(job["id"])
        self.assertEqual(done["status"], "failed")
        self.assertIn("转换引擎不可用", done["error"])
        self.assertNotIn("result", done)

    def test_md_and_zip_never_go_through_the_converter(self):
        for fmt in ("md", "zip"):
            with self.subTest(format=fmt):
                service = ConvertJobService(converter_class=FileeConverter)
                with self.assertRaisesRegex(ValueError, "不支持的导出格式"):
                    service.submit_export(self.store, self.chapters, "plain", None, fmt)

    def test_framework_scope_is_forwarded_to_chapter_and_source_staging(self):
        html = """<div class="panel-tabset"><div role="tablist">
        <button role="tab" aria-controls="pt">PyTorch</button><button role="tab" aria-controls="tf">TensorFlow</button>
        </div><div id="pt">PT_MARKER</div><div id="tf">TF_MARKER</div></div>"""
        folder = self.content / "plain" / "pages"
        (folder / "ch1.html").write_text(html, encoding="utf-8")
        _, chapter, _ = materialize_chapter(self.store, self.chapters, "plain", "ch1", "PyTorch")
        self.assertIn("PT_MARKER", chapter)
        self.assertNotIn("TF_MARKER", chapter)
        _, source, _ = materialize_source(self.store, self.chapters, "plain", "PyTorch")
        self.assertIn("PT_MARKER", source)
        self.assertNotIn("TF_MARKER", source)
        with self.assertRaisesRegex(ValueError, "framework_selection_required"):
            materialize_chapter(self.store, self.chapters, "plain", "ch1")

    def test_the_synchronous_exports_are_untouched(self):
        filename, md = export_chapter_markdown(self.store, self.chapters, "plain", "ch1")
        self.assertTrue(filename.endswith(".md"))
        self.assertIn("progress: 40%", md)
        name, combined = export_source_markdown(self.store, self.chapters, "plain")
        self.assertEqual(name, "纯文本笔记.md")
        self.assertIn("## 目录", combined)
        zip_name, raw = export_source_zip(self.store, self.chapters, "plain")
        self.assertEqual(zip_name, "纯文本笔记.zip")
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            self.assertIn("README.md", archive.namelist())

    def test_unknown_source_or_page_is_a_lookup_error(self):
        with self.assertRaises(KeyError):
            materialize_chapter(self.store, self.chapters, "nope", "ch1")
        with self.assertRaises(KeyError):
            materialize_chapter(self.store, self.chapters, "plain", "nope")

    def _preserved_source(self, source_id: str, *, multi_framework: bool = False) -> None:
        self.store.save_source(SourceConfig(id=source_id, name="复杂版式文档", kind="file", homepage=""))
        folder = self.content / source_id
        (folder / "pages").mkdir(parents=True)
        (folder / "source").mkdir(parents=True)
        (folder / "source" / "layout.pdf").write_bytes(b"%PDF-1.4 preserved")
        html = (
            """<div class="panel-tabset"><div role="tablist">
            <button role="tab" aria-controls="pt">PyTorch</button>
            <button role="tab" aria-controls="tf">TensorFlow</button>
            </div><div id="pt">PT</div><div id="tf">TF</div></div>"""
            if multi_framework
            else "<h1>复杂版式</h1><p>正文</p>"
        )
        (folder / "pages" / "p1.html").write_text(html, encoding="utf-8")
        (folder / "manifest.json").write_text(json.dumps({
            "pages": [{"id": "p1", "title": "复杂版式", "order": 0, "parentId": None, "localPath": "pages/p1.html"}],
            "layout_preservation": {"track": "preserved_source", "source": "source/layout.pdf"},
        }, ensure_ascii=False), encoding="utf-8")

    def test_visual_export_uses_preserved_source_when_framework_is_empty_or_all(self):
        self._preserved_source("preserved-single")
        self._preserved_source("preserved-multi", multi_framework=True)
        service = ConvertJobService(converter_class=FileeConverter)

        # Empty framework without multi-framework conflict uses preserved source.
        job_empty = service.submit_export(self.store, self.chapters, "preserved-single", None, "pdf", visual=True)
        self.assertEqual(job_empty["layoutTrack"], "preserved_source")
        self.assertTrue(service.join(30))
        self.assertEqual(service.path(job_empty["id"]).read_bytes(), b"%PDF-1.4 preserved")

        # Multi-framework preserved source still requires explicit scope when framework is omitted.
        with self.assertRaises(FrameworkSelectionRequired):
            service.submit_export(self.store, self.chapters, "preserved-multi", None, "pdf", visual=True)

        # framework='all' bypasses the guard and keeps the preserved source export track.
        job_all = service.submit_export(
            self.store, self.chapters, "preserved-multi", None, "pdf", visual=True, framework="all")
        self.assertEqual(job_all["layoutTrack"], "preserved_source")
        self.assertTrue(service.join(30))
        self.assertEqual(service.path(job_all["id"]).read_bytes(), b"%PDF-1.4 preserved")

        # Specific framework falls back to semantic Markdown export.
        job_pt = service.submit_export(
            self.store, self.chapters, "preserved-multi", None, "pdf", visual=True, framework="PyTorch")
        self.assertEqual(job_pt["layoutTrack"], "semantic")
        self.assertTrue(service.join(30))
        self.assertEqual(service.path(job_pt["id"]).read_bytes(), b"converted:pdf")


class _Route:
    def __init__(self, path: str, payload: dict | None = None):
        self.path = path
        body = json.dumps(payload if payload is not None else {}).encode()
        self.headers = {"content-length": str(len(body))}
        self.rfile = io.BytesIO(body)
        self.response = None

    def send_json(self, status: int, payload: object, **_kwargs) -> None:
        self.response = status, payload

    def send_file(self, path: Path, content_type: str, filename: str) -> None:  # pragma: no cover
        self.response = 200, {"file": str(path)}


class ExportConvertRouteTests(unittest.TestCase):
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
        # Another module may already have imported the server, so the module globals can point at
        # a folder that no longer exists. Give these tests a store and a content root of their own.
        root = Path(cls._tmp.name)
        cls.store = TaskStore(root / "route-tasks.sqlite")
        cls.chapters = Chapters(cls.store, root / "route-content")

    @classmethod
    def tearDownClass(cls):
        cls._env.stop()
        cls._tmp.cleanup()

    def setUp(self):
        store = patch.object(self.server, "STORE", self.store)
        chapters = patch.object(self.server, "CHAPTERS", self.chapters)
        store.start()
        self.addCleanup(store.stop)
        chapters.start()
        self.addCleanup(chapters.stop)

    def call(self, payload: dict):
        route = _Route("/api/export/convert", payload)
        route.read_json = self.server.Handler.read_json.__get__(route)
        self.assertTrue(self.server.Handler.handle_convert(route, "POST"))
        return route.response

    def test_an_unsupported_format_is_a_client_error(self):
        status, payload = self.call({"sourceId": "plain", "format": "md"})
        self.assertEqual(status, 400)
        self.assertIn("不支持的导出格式", payload["error"])

    def test_an_unknown_source_is_not_found(self):
        status, payload = self.call({"sourceId": "nope", "format": "pdf"})
        self.assertEqual(status, 404)
        self.assertIn("资料源不存在", payload["error"])

    def test_a_missing_source_id_is_a_client_error(self):
        status, _ = self.call({"format": "pdf"})
        self.assertEqual(status, 400)

    def test_a_valid_request_returns_the_job_summary(self):
        job = {"id": "job-1", "kind": "export", "status": "queued", "progress": 0,
               "target": "pdf", "count": 1, "message": "等待转换"}
        with patch.object(self.server, "CONVERT_JOBS") as service:
            service.submit_export.return_value = job
            status, payload = self.call({"sourceId": "plain", "pageId": None, "format": "pdf"})
        self.assertEqual((status, payload), (202, job))
        service.submit_export.assert_called_once_with(self.server.STORE, self.server.CHAPTERS,
                                                      "plain", None, "pdf")


if __name__ == "__main__":
    unittest.main()
