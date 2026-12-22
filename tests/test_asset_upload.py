import http.client
import json
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from server import import_server
from server.asset_upload import IMAGE_MAX_BYTES
from server.models import SourceConfig
from server.task_store import TaskStore


def _encode_multipart(field_name: str, filename: str, content_type: str, data: bytes, boundary: str = "----LLBoundaryTest"):
    parts = [
        f"--{boundary}\r\n".encode(),
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode(),
        f"Content-Type: {content_type}\r\n\r\n".encode(),
        data,
        b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ]
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


class AssetUploadApiTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.content_root = self.root / "content"
        self.content_root.mkdir(parents=True)
        self.store = TaskStore(self.root / "tasks.sqlite")
        self.store.save_source(
            SourceConfig(
                id="book-test",
                name="测试资料源",
                homepage="https://example.org",
            )
        )
        self._orig_store = import_server.STORE
        self._orig_root = import_server.ROOT
        import_server.STORE = self.store
        import_server.ROOT = self.content_root

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        import_server.STORE = self._orig_store
        import_server.ROOT = self._orig_root
        self._tmp.cleanup()

    def _post(self, path: str, content_type: str, body: bytes):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("POST", path, body=body, headers={"Content-Type": content_type, "Content-Length": str(len(body))})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, json.loads(raw.decode("utf-8"))
        finally:
            conn.close()

    def test_plain_text_note_attachment(self):
        body = json.dumps({"filename": "记录.txt", "data": "data:text/plain;charset=utf-8;base64,aGVsbG8="})
        status, result = self._post("/api/media", "application/json", body.encode())
        self.assertEqual(status, 201)
        self.assertTrue(result["url"].endswith(".txt"))
        self.assertEqual((self.content_root / "_media" / Path(result["url"]).name).read_bytes(), b"hello")

    def test_upload_image_deduplicates_by_sha256(self):
        png_bytes = b"\x89PNG\r\n\x1a\n" + b"test-image-payload-1234"
        ctype, body = _encode_multipart("file", "diagram.png", "image/png", png_bytes)

        status1, res1 = self._post("/api/sources/book-test/assets/upload", ctype, body)
        self.assertEqual(status1, 201)
        self.assertEqual(res1["kind"], "image")
        self.assertEqual(res1["mime"], "image/png")
        self.assertEqual(res1["name"], "diagram.png")
        self.assertTrue(res1["url"].startswith("/content/book-test/assets/"))
        self.assertTrue(res1["url"].endswith(".png"))

        saved_name = res1["url"].rsplit("/", 1)[-1]
        saved_path = self.content_root / "book-test" / "assets" / saved_name
        self.assertTrue(saved_path.is_file())
        self.assertEqual(saved_path.read_bytes(), png_bytes)

        # Second upload with identical content returns exact same deduplicated URL
        status2, res2 = self._post("/api/sources/book-test/assets/upload", ctype, body)
        self.assertEqual(status2, 201)
        self.assertEqual(res2["url"], res1["url"])
        self.assertEqual(len(list((self.content_root / "book-test" / "assets").iterdir())), 1)

    def test_upload_video_and_audio_succeed(self):
        mp4_bytes = b"\x00\x00\x00\x18ftypmp42" + b"video-data"
        ctype_v, body_v = _encode_multipart("file", "demo.mp4", "video/mp4", mp4_bytes)
        status_v, res_v = self._post("/api/sources/book-test/assets/upload", ctype_v, body_v)
        self.assertEqual(status_v, 201)
        self.assertEqual(res_v["kind"], "video")
        self.assertEqual(res_v["mime"], "video/mp4")
        self.assertTrue(res_v["url"].endswith(".mp4"))

        mp3_bytes = b"ID3" + b"audio-data"
        ctype_a, body_a = _encode_multipart("file", "lecture.mp3", "audio/mpeg", mp3_bytes)
        status_a, res_a = self._post("/api/sources/book-test/assets/upload", ctype_a, body_a)
        self.assertEqual(status_a, 201)
        self.assertEqual(res_a["kind"], "audio")
        self.assertEqual(res_a["mime"], "audio/mpeg")
        self.assertTrue(res_a["url"].endswith(".mp3"))

    def test_rejects_missing_source_illegal_type_empty_and_oversize(self):
        png_bytes = b"\x89PNG\r\n\x1a\n123"
        ctype, body = _encode_multipart("file", "a.png", "image/png", png_bytes)
        status_404, res_404 = self._post("/api/sources/non-existent/assets/upload", ctype, body)
        self.assertEqual(status_404, 404)
        self.assertIn("error", res_404)

        # Illegal extension (.html / .exe)
        ctype_bad, body_bad = _encode_multipart("file", "evil.html", "text/html", b"<script>alert(1)</script>")
        status_bad, res_bad = self._post("/api/sources/book-test/assets/upload", ctype_bad, body_bad)
        self.assertIn(status_bad, (400, 415))
        self.assertIn("error", res_bad)

        # Spoofed MIME
        ctype_spoof, body_spoof = _encode_multipart("file", "fake.png", "text/html", b"<html>nope</html>")
        status_spoof, res_spoof = self._post("/api/sources/book-test/assets/upload", ctype_spoof, body_spoof)
        self.assertEqual(status_spoof, 415)
        self.assertIn("error", res_spoof)

        # Empty file
        ctype_empty, body_empty = _encode_multipart("file", "empty.png", "image/png", b"")
        status_empty, res_empty = self._post("/api/sources/book-test/assets/upload", ctype_empty, body_empty)
        self.assertEqual(status_empty, 400)
        self.assertIn("error", res_empty)

        # Oversize image (> 20 MB)
        oversize = b"\x89PNG\r\n\x1a\n" + (b"0" * (IMAGE_MAX_BYTES + 10))
        ctype_big, body_big = _encode_multipart("file", "huge.png", "image/png", oversize)
        status_big, res_big = self._post("/api/sources/book-test/assets/upload", ctype_big, body_big)
        self.assertEqual(status_big, 413)
        self.assertIn("error", res_big)


if __name__ == "__main__":
    unittest.main()
