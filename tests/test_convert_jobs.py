"""Convert-and-download jobs: conversion, zipping, failures, expiry and the routes."""
import base64
import io
import json
import os
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from server import convert_formats
from server.convert_jobs import ConvertJobService
from server.doc_converter import ConversionError, DocumentConverter
from server.import_queue import ImportQueue
from server.task_store import TaskStore


class _StubMultiConverter:
    def convert_to_files(self, source: Path, target: str, outdir: Path, *, on_progress=None):
        outdir.mkdir(parents=True, exist_ok=True)
        if on_progress:
            on_progress(0.5)
            on_progress(1.0)
        first = outdir / f"{source.stem}.{target}"
        second = outdir / f"{source.stem}-2.{target}"
        first.write_bytes(b"converted-1:" + target.encode())
        second.write_bytes(b"converted-2:" + target.encode())
        return [first, second]


class _FailingConverter:
    def __init__(self, message: str = "文档已经损坏"):
        self.message = message

    def convert_to_files(self, source: Path, target: str, outdir: Path, *, on_progress=None):
        raise ConversionError(self.message)


class ConvertJobTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.base = base
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)
        self.store = TaskStore(base / "data" / "tasks.sqlite")
        self.queue = ImportQueue(self.store, base / "content")
        self.service = ConvertJobService(converter_class=DocumentConverter)

    def payload(self, **overrides) -> dict:
        md = "# 标题\n\n一段正文内容。\n".encode("utf-8")
        body = {"target": "txt", "files": [
            {"filename": "a.md", "data": base64.b64encode(md).decode()}]}
        body.update(overrides)
        return body

    def run_job(self, body: dict, service: ConvertJobService | None = None) -> dict:
        svc = service or self.service
        job = svc.submit_files(body)
        self.assertTrue(svc.join(30), "转换没有在超时内结束")
        return svc.get(job["id"])

    def test_single_output_is_served_as_is(self):
        job = self.service.submit_files(self.payload())
        self.assertEqual(job["kind"], "files")
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["progress"], 0)
        self.assertEqual(job["target"], "txt")
        self.assertEqual(job["count"], 1)
        self.assertNotIn("result", job)
        self.assertTrue(self.service.join(30))

        done = self.service.get(job["id"])
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["progress"], 100)
        result = done["result"]
        self.assertEqual(result["filename"], "a.txt")
        self.assertEqual(result["contentType"], "text/plain; charset=utf-8")
        self.assertEqual(result["downloadUrl"], f"/api/convert/{job['id']}/download")
        text = self.service.path(job["id"]).read_text(encoding="utf-8")
        self.assertIn("标题", text)
        self.assertIn("一段正文内容", text)

    def test_several_outputs_are_zipped(self):
        svc = ConvertJobService(converter_class=_StubMultiConverter)
        done = self.run_job(self.payload(target="html"), service=svc)
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["result"]["filename"], "a.zip")
        self.assertEqual(done["result"]["contentType"], "application/zip")
        with zipfile.ZipFile(svc.path(done["id"])) as archive:
            self.assertEqual(sorted(archive.namelist()), ["a-2.html", "a.html"])

    def test_a_failed_conversion_keeps_a_readable_error(self):
        svc = ConvertJobService(converter_class=lambda: _FailingConverter("文档已经损坏"))
        done = self.run_job(self.payload(), service=svc)
        self.assertEqual(done["status"], "failed")
        self.assertIn("文档已经损坏", done["error"])
        self.assertNotIn("result", done)
        with self.assertRaises(LookupError):
            svc.path(done["id"])

    def test_corrupt_docx_fails_with_readable_error(self):
        done = self.run_job(self.payload(
            target="txt",
            files=[{"filename": "broken.docx", "data": base64.b64encode(b"not-a-zip").decode()}],
        ))
        self.assertEqual(done["status"], "failed")
        self.assertIn("DOCX", done["error"])

    def test_an_unknown_target_or_extension_is_a_client_error(self):
        with self.assertRaisesRegex(ValueError, "png"):
            self.service.submit_files(self.payload(target="png"))
        with self.assertRaisesRegex(ValueError, "不支持的文件类型"):
            self.service.submit_files(self.payload(files=[{"filename": "a.zip", "data": "AA=="}]))
        with self.assertRaisesRegex(ValueError, "base64"):
            self.service.submit_files(self.payload(files=[{"filename": "a.md", "data": "不是 base64"}]))
        with self.assertRaisesRegex(ValueError, "文件内容"):
            self.service.submit_files(self.payload(files=[{"filename": "a.md", "data": ""}]))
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
        service = ConvertJobService(converter_class=DocumentConverter, max_jobs=1)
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
        self.assertEqual(payload["source"], "builtin")

    def test_submit_returns_202_and_the_job_summary(self):
        job = {"id": "job-1", "kind": "files", "status": "queued", "progress": 0,
               "target": "docx", "count": 1, "message": "等待转换"}
        with patch.object(self.server, "CONVERT_JOBS") as service:
            service.submit_files.return_value = job
            status, payload = self.call("POST", "/api/convert/file",
                                        {"target": "docx", "files": []}).response
        self.assertEqual((status, payload), (202, job))

    def test_an_oversized_body_is_rejected_before_it_is_read(self):
        route = _Route("/api/convert/file", {"target": "docx"},
                       content_length=self.server.MAX_JSON_BYTES + 1)
        route.read_json = self.server.Handler.read_json.__get__(route)
        self.assertTrue(self.server.Handler.handle_convert(route, "POST"))
        self.assertEqual(route.response[0], 413)

    def test_download_streams_the_finished_file(self):
        service = ConvertJobService(converter_class=DocumentConverter)
        with patch.object(self.server, "CONVERT_JOBS", service):
            status, _ = self.call("GET", "/api/convert/job-missing").response
            self.assertEqual(status, 404)
            job = {"id": "job-1", "result": {
                "filename": "a.docx",
                "contentType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            }}
            with patch.object(service, "get", return_value=job), \
                    patch.object(service, "path", return_value=Path(__file__)):
                route = self.call("GET", "/api/convert/job-1/download")
        self.assertEqual(route.file[1], "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        self.assertEqual(route.file[2], "a.docx")

    def test_delete_cancels_the_job(self):
        with patch.object(self.server, "CONVERT_JOBS") as service:
            service.cancel.return_value = {"id": "job-1", "status": "cancelled"}
            status, payload = self.call("DELETE", "/api/convert/job-1").response
        self.assertEqual((status, payload), (200, {"id": "job-1", "status": "cancelled"}))


if __name__ == "__main__":
    unittest.main()
