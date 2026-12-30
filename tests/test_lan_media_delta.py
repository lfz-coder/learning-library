"""Unit & HTTP tests for Phase 2 LAN large media delta endpoints (`server/lan_transfer.py`)."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

from server.chapters import Chapters
from server.lan_transfer import LanTransferManager
from server.models import SourceConfig
from server.task_store import TaskStore


class LanMediaDeltaTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "content"
        self.data = self.base / "data"
        self.project = self.base / "project"
        self.root.mkdir(parents=True)
        self.data.mkdir(parents=True)
        self.project.mkdir(parents=True)

        self.store = TaskStore(self.data / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)

        self.store.save_source(SourceConfig("book-video", "视频教程", "", kind="video"))
        self.store.save_source(SourceConfig("book-pdf", "PDF教材", "", kind="book"))

        # Seed _media/
        media_dir = self.root / "_media"
        media_dir.mkdir(parents=True)
        self.media_bytes = b"\x89PNG\r\n\x1a\n" + b"M" * 4096
        (media_dir / "note-img.png").write_bytes(self.media_bytes)
        self.store.save_media({
            "id": "media-note-1",
            "filename": "note-img.png",
            "content_type": "image/png",
            "local_path": "_media/note-img.png",
            "size": len(self.media_bytes),
            "checksum": hashlib.sha256(self.media_bytes).hexdigest(),
            "created_at": "2026-12-27T00:00:00Z",
        })

        # Seed book-video/ with a 1MB dummy video + image + excluded versions/ + symlink
        vid_dir = self.root / "book-video"
        (vid_dir / "assets").mkdir(parents=True)
        (vid_dir / "versions" / "old").mkdir(parents=True)
        self.video_bytes = bytes(range(256)) * 4096  # 1 MiB deterministic pattern
        (vid_dir / "assets" / "lesson1.mp4").write_bytes(self.video_bytes)
        (vid_dir / "assets" / "thumb.jpg").write_bytes(b"\xff\xd8\xff\xe0jpeg-thumb")
        (vid_dir / "versions" / "old" / "archive.html").write_text("archived", encoding="utf-8")
        (vid_dir / ".DS_Store").write_bytes(b"ds")
        (vid_dir / "assets" / "temp.tmp").write_bytes(b"tmp")

        # Seed book-pdf/
        pdf_dir = self.root / "book-pdf"
        (pdf_dir / "assets").mkdir(parents=True)
        self.pdf_bytes = b"%PDF-1.7\n" + b"P" * 2048
        (pdf_dir / "assets" / "chapter1.pdf").write_bytes(self.pdf_bytes)

        # Seed outside secret + symlinks inside book-video/
        self.secret_file = self.base / "secret.txt"
        self.secret_file.write_text("DO-NOT-LEAK", encoding="utf-8")
        os.symlink(self.secret_file, vid_dir / "assets" / "symlink-secret.txt")
        outside_dir = self.base / "outside-dir"
        outside_dir.mkdir()
        (outside_dir / "leak.bin").write_bytes(b"LEAK")
        os.symlink(outside_dir, vid_dir / "linked-sub")

        # Unregistered stray directory under content root
        (self.root / "unregistered").mkdir(parents=True)
        (self.root / "unregistered" / "private.bin").write_bytes(b"private")

        self.manager = LanTransferManager(
            self.store,
            self.chapters,
            self.root,
            self.data,
            project_root=self.project,
        )
        st = self.manager.enable(port=0)
        self.base_url = f"http://127.0.0.1:{st['port']}"
        self.pair_code = st["pairCode"]
        self.headers = {"X-Pair-Code": self.pair_code}

    def tearDown(self) -> None:
        self.manager.disable()
        self.tmp.cleanup()

    def _req(
        self,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        method: str = "GET",
    ) -> tuple[int, dict[str, str], bytes]:
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            headers=headers if headers is not None else self.headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, dict(exc.headers.items()), exc.read()

    def test_auth_required_for_manifest_and_file(self) -> None:
        code, _, _ = self._req("/lan/media-manifest", headers={})
        self.assertEqual(code, 401)
        code, _, _ = self._req("/lan/media-manifest", headers={"X-Pair-Code": "000000" if self.pair_code != "000000" else "999999"})
        self.assertEqual(code, 401)

        code, _, _ = self._req(
            f"/lan/media-file?path={quote('_media/note-img.png', safe='')}",
            headers={},
        )
        self.assertEqual(code, 401)

    def test_manifest_lists_all_and_filtered_by_source_excluding_unsafe_entries(self) -> None:
        # 1. Full manifest
        code, _, body = self._req("/lan/media-manifest")
        self.assertEqual(code, 200)
        data = json.loads(body.decode("utf-8"))
        rels = [f["relPath"] for f in data["files"]]
        self.assertEqual(
            rels,
            [
                "_media/note-img.png",
                "book-pdf/assets/chapter1.pdf",
                "book-video/assets/lesson1.mp4",
                "book-video/assets/thumb.jpg",
            ],
        )
        by_rel = {f["relPath"]: f for f in data["files"]}
        self.assertEqual(by_rel["_media/note-img.png"]["sha256"], hashlib.sha256(self.media_bytes).hexdigest())
        self.assertEqual(by_rel["_media/note-img.png"]["contentType"], "image/png")
        self.assertEqual(by_rel["book-video/assets/lesson1.mp4"]["size"], len(self.video_bytes))
        self.assertEqual(by_rel["book-video/assets/lesson1.mp4"]["sha256"], hashlib.sha256(self.video_bytes).hexdigest())
        self.assertEqual(by_rel["book-video/assets/lesson1.mp4"]["contentType"], "video/mp4")

        # 2. Source-filtered manifest
        code, _, body = self._req("/lan/media-manifest?sourceId=book-pdf")
        self.assertEqual(code, 200)
        pdf_manifest = json.loads(body.decode("utf-8"))
        self.assertEqual(pdf_manifest["sourceId"], "book-pdf")
        self.assertEqual([f["relPath"] for f in pdf_manifest["files"]], ["book-pdf/assets/chapter1.pdf"])

        # 3. Unknown source -> 404, invalid sourceId -> 400
        code, _, _ = self._req("/lan/media-manifest?sourceId=no-such-source")
        self.assertEqual(code, 404)
        code, _, _ = self._req("/lan/media-manifest?sourceId=../evil")
        self.assertEqual(code, 400)

    def test_path_traversal_and_symlink_protection(self) -> None:
        forbidden_paths = [
            "../secret.txt",
            "book-video/../../secret.txt",
            "/etc/passwd",
            "book-video\\assets\\thumb.jpg",
            "book-video/versions/old/archive.html",
            "book-video/VERSIONS/old/archive.html",
            "book-video/.DS_Store",
            "book-video/.ds_store",
            "book-video/assets/temp.tmp",
            "book-video/assets/THUMBS.DB",
            "book-video/assets/symlink-secret.txt",
            "book-video/linked-sub/leak.bin",
            "unregistered/private.bin",
            "book-video/%2e%2e/secret.txt",
            "book-video//assets/thumb.jpg",
            "book-video/assets/thumb.jpg/",
            "C:\\Windows\\win.ini",
        ]
        for bad in forbidden_paths:
            code, _, _ = self._req(f"/lan/media-file?path={quote(bad, safe='')}")
            self.assertEqual(code, 403, f"Expected 403 for forbidden path: {bad!r}, got {code}")

        # Double-encoded URL traversal (%252e%252e)
        code, _, _ = self._req("/lan/media-file?path=book-video/%252e%252e/secret.txt")
        self.assertEqual(code, 403)

        # HEAD without auth returns 401 with empty body (RFC 9110)
        code, hdrs, body = self._req(
            f"/lan/media-file?path={quote('book-video/assets/thumb.jpg', safe='')}",
            headers={},
            method="HEAD",
        )
        self.assertEqual(code, 401)
        self.assertEqual(body, b"")

        # HEAD with auth returns 200 with Content-Length and empty body
        code, hdrs, body = self._req(
            f"/lan/media-file?path={quote('book-video/assets/thumb.jpg', safe='')}",
            method="HEAD",
        )
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("Accept-Ranges"), "bytes")
        self.assertEqual(body, b"")

        # Missing path param -> 400
        code, _, _ = self._req("/lan/media-file")
        self.assertEqual(code, 400)

        # Valid allowed folder but missing file -> 404
        code, _, _ = self._req(f"/lan/media-file?path={quote('book-video/assets/missing.mp4', safe='')}")
        self.assertEqual(code, 404)

    def test_streaming_full_and_range_requests(self) -> None:
        rel = quote("book-video/assets/lesson1.mp4", safe="")

        # 1. Full GET -> 200 with Accept-Ranges: bytes
        code, hdrs, body = self._req(f"/lan/media-file?path={rel}")
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("Accept-Ranges"), "bytes")
        self.assertEqual(hdrs.get("Content-Type"), "video/mp4")
        self.assertEqual(body, self.video_bytes)

        # 2. Range start-end -> 206
        code, hdrs, part1 = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": "bytes=100-1099"},
        )
        self.assertEqual(code, 206)
        self.assertEqual(hdrs.get("Content-Range"), f"bytes 100-1099/{len(self.video_bytes)}")
        self.assertEqual(part1, self.video_bytes[100:1100])

        # 3. Open-ended Range -> 206
        tail_start = len(self.video_bytes) - 512
        code, hdrs, part2 = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": f"bytes={tail_start}-"},
        )
        self.assertEqual(code, 206)
        self.assertEqual(part2, self.video_bytes[tail_start:])

        # 4. Suffix Range -> 206
        code, hdrs, part3 = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": "bytes=-64"},
        )
        self.assertEqual(code, 206)
        self.assertEqual(part3, self.video_bytes[-64:])

        # 5. Unsatisfiable Range -> 416
        code, _, _ = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": f"bytes={len(self.video_bytes) + 10}-"},
        )
        self.assertEqual(code, 416)

        # 6. Reversed Range & zero suffix -> 416
        code, _, _ = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": "bytes=500-100"},
        )
        self.assertEqual(code, 416)
        code, _, _ = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": "bytes=-0"},
        )
        self.assertEqual(code, 416)

        # 7. Multi-range & syntactically invalid Range -> fallback to 200 full representation
        code, _, full_multi = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": "bytes=0-15, 32-47"},
        )
        self.assertEqual(code, 200)
        self.assertEqual(full_multi, self.video_bytes)

        code, _, full_invalid = self._req(
            f"/lan/media-file?path={rel}",
            headers={**self.headers, "Range": "bytes=abc-def"},
        )
        self.assertEqual(code, 200)
        self.assertEqual(full_invalid, self.video_bytes)

    def test_delta_filter_and_resume_skip_workflow(self) -> None:
        # Simulate mobile local storage already containing `_media/note-img.png` with matching size,
        # and a truncated `book-pdf/assets/chapter1.pdf` (size mismatch -> must re-download)
        mobile_dir = self.base / "mobile-content"
        (mobile_dir / "_media").mkdir(parents=True)
        (mobile_dir / "_media" / "note-img.png").write_bytes(self.media_bytes)
        (mobile_dir / "book-pdf" / "assets").mkdir(parents=True)
        (mobile_dir / "book-pdf" / "assets" / "chapter1.pdf").write_bytes(b"truncated")

        _, _, body = self._req("/lan/media-manifest")
        manifest = json.loads(body.decode("utf-8"))

        def scan_missing():
            missing = []
            skipped = []
            for item in manifest["files"]:
                local_p = mobile_dir / item["relPath"]
                if local_p.is_file() and local_p.stat().st_size == item["size"]:
                    skipped.append(item)
                else:
                    missing.append(item)
            return missing, skipped

        missing1, skipped1 = scan_missing()
        self.assertEqual([x["relPath"] for x in skipped1], ["_media/note-img.png"])
        self.assertEqual(len(missing1), 3)

        # Simulate downloading only 1 file then cancelling
        first_item = missing1[0]
        code, _, raw = self._req(f"/lan/media-file?path={quote(first_item['relPath'], safe='')}")
        self.assertEqual(code, 200)
        dest = mobile_dir / first_item["relPath"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)

        # Reconnect & resume: now 2 files skipped, only 2 remaining!
        missing2, skipped2 = scan_missing()
        self.assertEqual(len(skipped2), 2)
        self.assertEqual(len(missing2), 2)

        for item in missing2:
            code, _, raw = self._req(f"/lan/media-file?path={quote(item['relPath'], safe='')}")
            self.assertEqual(code, 200)
            self.assertEqual(hashlib.sha256(raw).hexdigest(), item["sha256"])
            dest = mobile_dir / item["relPath"]
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(raw)

        missing3, skipped3 = scan_missing()
        self.assertEqual(len(missing3), 0)
        self.assertEqual(len(skipped3), 4)


if __name__ == "__main__":
    unittest.main()
