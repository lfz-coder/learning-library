"""Filee-backed DOCX import: converter contract, publishing and the HTTP route."""
import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from server import file_import
from server.file_import import FileImportService, file_import_enabled
from server.import_queue import ImportConflict, ImportQueue
from server.models import ImportProgress
from server.task_store import TaskStore


# A stand-in for the real Filee CLI: it writes the documented output layout and
# prints the documented JSON report, so no test depends on the installed binary.
FAKE_CLI = '''#!__PYTHON__
import base64
import json
import sys
from pathlib import Path

MODE = "__MODE__"
args = sys.argv[1:]
if "--json" not in args or "--quiet" not in args or args[args.index("--to") + 1] != "html":
    print("unexpected arguments: " + " ".join(args), file=sys.stderr)
    sys.exit(9)
source = Path(args[args.index("convert") + 1])
outdir = Path(args[args.index("-o") + 1])
outdir.mkdir(parents=True, exist_ok=True)
out = outdir / (source.stem + ".html")
png = base64.b64encode(b"fake-png-bytes").decode()
parts = [
    "<p><strong>文档标题</strong></p>",
    "<h1>小节</h1>",
    "<p>正文</p>",
    '<img src="data:image/png;base64,' + png + '">',
]
if MODE == "resources":
    (outdir / "figure.png").write_bytes(b"side-car-image")
    parts.append('<img src="figure.png">')
html = (
    "<!DOCTYPE html><html><head><title>t</title><style>body{margin:0}</style></head>"
    "<body>" + "".join(parts) + "<script>alert(1)</script></body></html>"
)
if MODE in ("ok", "resources"):
    out.write_text(html)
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
        self.cli = base / "fake-filee"
        self.write_cli("ok")
        env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli)})
        env.start()
        self.addCleanup(env.stop)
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
        self.assertIn(f'src="assets/{asset.name}"', body)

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
        self.assertEqual(body.count('src="assets/'), 2)
        self.assertEqual(self.store.content_counts()["assets"], 2)

    def test_unsupported_extension_is_rejected_before_a_source_exists(self):
        with self.assertRaisesRegex(ValueError, r"\.docx"):
            self.submit(filename="notes.pdf")
        self.assertEqual(self.store.list_sources(), [self.store.get_source("d2l-zh")])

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

    def test_switch_is_off_unless_explicitly_enabled(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(file_import_enabled())
        for value, expected in (("1", True), ("0", False), ("", False), ("true", False)):
            with patch.dict(os.environ, {"LEARNING_FILE_IMPORT": value}):
                self.assertEqual(file_import_enabled(), expected)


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

    def test_route_is_hidden_while_the_switch_is_off(self):
        with patch.dict(os.environ, {"LEARNING_FILE_IMPORT": ""}):
            status, payload = self.call({"filename": "a.docx", "data": "AA=="})
        self.assertEqual(status, 404)
        self.assertIn("未启用", payload["error"])

    def test_enabled_route_returns_202_and_the_task_object(self):
        task = {"id": "task-1", "sourceId": "source-1", "status": "queued", "progress": 0}
        with patch.dict(os.environ, {"LEARNING_FILE_IMPORT": "1"}), \
                patch.object(self.server, "FILE_IMPORTS") as service:
            service.submit.return_value = task
            status, payload = self.call({"filename": "a.docx", "data": "AA=="})
        self.assertEqual((status, payload), (202, task))
        service.submit.assert_called_once_with({"filename": "a.docx", "data": "AA=="})

    def test_invalid_upload_is_a_client_error(self):
        with patch.dict(os.environ, {"LEARNING_FILE_IMPORT": "1"}), \
                patch.object(self.server, "FILE_IMPORTS") as service:
            service.submit.side_effect = ValueError("目前仅支持导入 .docx 文件")
            status, payload = self.call({"filename": "a.pdf", "data": "AA=="})
        self.assertEqual(status, 400)
        self.assertIn(".docx", payload["error"])
