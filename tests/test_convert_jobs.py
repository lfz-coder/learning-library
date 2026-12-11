"""Convert-and-download jobs: conversion, zipping, failures, expiry and the routes."""
import base64
import io
import json
import os
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from server import convert_formats
from server.convert_jobs import ConvertJobService
from server.file_import import FileeConverter
from server.import_queue import ImportQueue
from server.task_store import TaskStore

FAKE_CLI = '''#!__PYTHON__
import json
import os
import sys
from pathlib import Path

MODE = "__MODE__"
args = sys.argv[1:]


def flag(name, default=None):
    return args[args.index(name) + 1] if name in args else default


TARGETS = ["pdf", "docx", "epub", "hwpx", "txt", "md", "html"]
CATALOG = {
    "docx": ("DOCX", ["docx"]),
    "pdf": ("PDF", ["pdf"]),
    "epub": ("EPUB", ["epub"]),
    "hwpx": ("HWPX", ["hwpx"]),
    "md": ("Markdown", ["md", "markdown"]),
    "html": ("HTML", ["html", "htm"]),
}

if args[:1] == ["formats"]:
    if len(args) > 1 and not args[1].startswith("-"):
        key = args[1]
        if key not in CATALOG:
            print(json.dumps({"error": "unknown format", "errorKey": "cli.unknown"}))
            sys.exit(2)
        name, extensions = CATALOG[key]
        print(json.dumps({"id": key, "name": name, "category": "document",
                          "extensions": extensions, "writable": True, "targets": TARGETS,
                          "withEngines": [], "needsEngines": {}}))
    else:
        print(json.dumps({"formats": [
            {"id": key, "name": value[0], "category": "document", "extensions": value[1],
             "writable": True} for key, value in CATALOG.items()]}))
    sys.exit(0)

if args[:1] == ["engines"]:
    print(json.dumps({"platform": "test", "engines": [{"id": "pandoc", "status": "notinstalled"}]}))
    sys.exit(0)

if args[:1] != ["convert"] or "--json" not in args:
    print("unexpected arguments: " + " ".join(args), file=sys.stderr)
    sys.exit(9)

source = Path(args[1])
target = flag("--to")
outdir = Path(flag("-o"))
outdir.mkdir(parents=True, exist_ok=True)
for fraction in (0.5, 1.0):
    print(json.dumps({"event": "progress", "source": str(source), "fraction": fraction}),
          file=sys.stderr)
    sys.stderr.flush()

if MODE == "fail1":
    print(json.dumps({"converted": 0, "failed": 1, "files": [
        {"source": str(source), "state": "failed", "outputs": [], "error": "文档已经损坏"}]}))
    sys.exit(1)
if MODE == "fail2":
    print(json.dumps({"error": "unknown target", "errorKey": "cli.target"}))
    sys.exit(2)
if MODE == "fail3":
    print(json.dumps({"converted": 0, "failed": 0, "files": []}))
    sys.exit(3)

outputs = [outdir / (source.stem + "." + target)]
if MODE == "multi":
    outputs.append(outdir / (source.stem + "-2." + target))
for path in outputs:
    path.write_bytes(b"converted:" + target.encode())
print(json.dumps({"converted": 1, "failed": 0, "files": [
    {"source": str(source), "state": "done", "outputs": [str(path) for path in outputs]}]}))
'''


class ConvertJobTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.base = base
        self.cli = base / "fake-filee"
        self.write_cli("ok")
        env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli)})
        env.start()
        self.addCleanup(env.stop)
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)
        self.store = TaskStore(base / "data" / "tasks.sqlite")
        self.queue = ImportQueue(self.store, base / "content")
        self.service = ConvertJobService(converter_class=FileeConverter)

    def write_cli(self, mode: str) -> None:
        self.cli.write_text(FAKE_CLI.replace("__PYTHON__", sys.executable).replace("__MODE__", mode))
        self.cli.chmod(0o755)

    def payload(self, **overrides) -> dict:
        body = {"target": "hwpx", "files": [
            {"filename": "a.pdf", "data": base64.b64encode(b"%PDF-fake").decode()}]}
        body.update(overrides)
        return body

    def run_job(self, body: dict) -> dict:
        job = self.service.submit_files(body)
        self.assertTrue(self.service.join(30), "转换没有在超时内结束")
        return self.service.get(job["id"])

    def test_single_output_is_served_as_is(self):
        job = self.service.submit_files(self.payload())
        self.assertEqual(job["kind"], "files")
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["progress"], 0)
        self.assertEqual(job["target"], "hwpx")
        self.assertEqual(job["count"], 1)
        self.assertNotIn("result", job)
        self.assertTrue(self.service.join(30))

        done = self.service.get(job["id"])
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["progress"], 100)
        result = done["result"]
        self.assertEqual(result["filename"], "a.hwpx")
        self.assertEqual(result["contentType"], "application/hwp+zip")
        self.assertEqual(result["downloadUrl"], f"/api/convert/{job['id']}/download")
        self.assertEqual(result["size"], len(b"converted:hwpx"))
        self.assertEqual(self.service.path(job["id"]).read_bytes(), b"converted:hwpx")

    def test_several_outputs_are_zipped(self):
        self.write_cli("multi")
        done = self.run_job(self.payload())
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["result"]["filename"], "a.zip")
        self.assertEqual(done["result"]["contentType"], "application/zip")
        with zipfile.ZipFile(self.service.path(done["id"])) as archive:
            self.assertEqual(sorted(archive.namelist()), ["a-2.hwpx", "a.hwpx"])

    def test_a_failed_conversion_keeps_a_readable_error(self):
        for mode, expected in (("fail1", "文档已经损坏"), ("fail2", "unknown target"),
                               ("fail3", "没有可转换的内容")):
            with self.subTest(mode=mode):
                self.write_cli(mode)
                done = self.run_job(self.payload())
                self.assertEqual(done["status"], "failed")
                self.assertIn(expected, done["error"])
                self.assertNotIn("result", done)
                with self.assertRaises(LookupError):
                    self.service.path(done["id"])

    def test_a_missing_cli_fails_the_job(self):
        with patch.dict(os.environ, {"FILEE_CLI": str(self.base / "nope")}):
            convert_formats.reset_cache()
            done = self.run_job(self.payload())
        self.assertEqual(done["status"], "failed")
        self.assertIn("未找到 Filee", done["error"])

    def test_an_unknown_target_or_extension_is_a_client_error(self):
        with self.assertRaisesRegex(ValueError, "png"):
            self.service.submit_files(self.payload(target="png"))
        with self.assertRaisesRegex(ValueError, "不支持的文件类型"):
            self.service.submit_files(self.payload(files=[{"filename": "a.zip", "data": "AA=="}]))
        with self.assertRaisesRegex(ValueError, "base64"):
            self.service.submit_files(self.payload(files=[{"filename": "a.pdf", "data": "不是 base64"}]))
        with self.assertRaisesRegex(ValueError, "文件内容"):
            self.service.submit_files(self.payload(files=[{"filename": "a.pdf", "data": ""}]))
        with self.assertRaisesRegex(ValueError, "至少一个文件"):
            self.service.submit_files(self.payload(files=[]))

    def test_a_job_leaves_no_source_row_and_no_import_task(self):
        before = self.store.list_sources()
        self.assertEqual(self.run_job(self.payload())["status"], "succeeded")
        self.assertEqual(self.store.list_sources(), before)
        self.assertEqual(self.queue.snapshot()[1], [])
        self.assertEqual(self.store.content_counts()["pages"], 0)

    def test_expired_jobs_are_swept_with_their_temp_folders(self):
        done = self.run_job(self.payload())
        directory = self.service._jobs[done["id"]].directory
        self.assertTrue(directory.is_dir())
        self.assertEqual(self.service.sweep(now=time.monotonic() + 10_000), 1)
        self.assertFalse(directory.exists())
        with self.assertRaises(LookupError):
            self.service.get(done["id"])

    def test_the_job_cap_evicts_the_oldest_job(self):
        service = ConvertJobService(converter_class=FileeConverter, max_jobs=1)
        first = service.submit_files(self.payload())
        second = service.submit_files(self.payload())
        self.assertTrue(service.join(30))
        with self.assertRaises(LookupError):
            service.get(first["id"])
        self.assertEqual(service.get(second["id"])["status"], "succeeded")

    def test_cancelling_removes_the_result(self):
        done = self.run_job(self.payload())
        self.assertEqual(self.service.cancel(done["id"]), {"id": done["id"], "status": "cancelled"})
        self.assertEqual(self.service.get(done["id"])["status"], "cancelled")
        with self.assertRaises(LookupError):
            self.service.path(done["id"])


class _Route:
    """Enough of the real handler to drive handle_convert without a socket."""

    def __init__(self, path: str, payload: dict | None = None, content_length: int | None = None):
        self.path = path
        body = json.dumps(payload if payload is not None else {}).encode()
        self.headers = {"content-length": str(len(body) if content_length is None else content_length)}
        self.rfile = io.BytesIO(body)
        self.response = None
        self.file = None

    def send_json(self, status: int, payload: object, **_kwargs) -> None:
        self.response = status, payload

    def send_file(self, path: Path, content_type: str, filename: str) -> None:
        self.file = path, content_type, filename


class ConvertJobRouteTests(unittest.TestCase):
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

    def setUp(self):
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)

    def call(self, method: str, path: str, payload: dict | None = None, content_length=None):
        route = _Route(path, payload, content_length)
        route.read_json = self.server.Handler.read_json.__get__(route)
        self.assertTrue(self.server.Handler.handle_convert(route, method))
        return route

    def test_formats_endpoint(self):
        status, payload = self.call("GET", "/api/convert/formats").response
        self.assertEqual(status, 200)
        self.assertTrue(payload["enabled"])
        self.assertIn("docx", payload["sources"])

    def test_formats_endpoint_with_an_extension(self):
        status, payload = self.call("GET", "/api/convert/formats?ext=docx").response
        self.assertEqual(status, 200)
        self.assertEqual(payload["ext"], "docx")

    def test_submit_returns_202_and_the_job_summary(self):
        job = {"id": "job-1", "kind": "files", "status": "queued", "progress": 0,
               "target": "hwpx", "count": 1, "message": "等待转换"}
        with patch.object(self.server, "CONVERT_JOBS") as service:
            service.submit_files.return_value = job
            status, payload = self.call("POST", "/api/convert/file",
                                        {"target": "hwpx", "files": []}).response
        self.assertEqual((status, payload), (202, job))

    def test_an_oversized_body_is_rejected_before_it_is_read(self):
        route = _Route("/api/convert/file", {"target": "hwpx"},
                       content_length=self.server.MAX_JSON_BYTES + 1)
        route.read_json = self.server.Handler.read_json.__get__(route)
        self.assertTrue(self.server.Handler.handle_convert(route, "POST"))
        self.assertEqual(route.response[0], 413)

    def test_download_streams_the_finished_file(self):
        service = ConvertJobService(converter_class=FileeConverter)
        with patch.dict(os.environ, {"FILEE_CLI": sys.executable}), \
                patch.object(self.server, "CONVERT_JOBS", service):
            status, payload = self.call("GET", "/api/convert/job-missing").response
            self.assertEqual(status, 404)
            job = {"id": "job-1", "result": {"filename": "a.hwpx", "contentType": "application/hwp+zip"}}
            with patch.object(service, "get", return_value=job), \
                    patch.object(service, "path", return_value=Path(__file__)):
                route = self.call("GET", "/api/convert/job-1/download")
        self.assertEqual(route.file[1], "application/hwp+zip")
        self.assertEqual(route.file[2], "a.hwpx")

    def test_delete_cancels_the_job(self):
        with patch.object(self.server, "CONVERT_JOBS") as service:
            service.cancel.return_value = {"id": "job-1", "status": "cancelled"}
            status, payload = self.call("DELETE", "/api/convert/job-1").response
        self.assertEqual((status, payload), (200, {"id": "job-1", "status": "cancelled"}))


if __name__ == "__main__":
    unittest.main()
