"""Phase 3 tests: Tauri desktop CORS, internal token guard, read-only lock conflict, and portable migration."""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def _http_request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()


def _wait_ready_file(ready_file: Path, proc: subprocess.Popen, timeout: float = 20.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if ready_file.is_file():
            try:
                data = json.loads(ready_file.read_text(encoding="utf-8"))
                if data.get("port"):
                    return data
            except (OSError, ValueError):
                pass
        if proc.poll() is not None:
            stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"Server exited early (code={proc.returncode}): {stderr}")
        time.sleep(0.05)
    raise TimeoutError(f"Timed out waiting for ready file {ready_file}")


class PortablePhase3ServerTests(unittest.TestCase):
    def _spawn_server(
        self,
        *,
        data_home: Path,
        token: str = "",
        extra_env: dict[str, str] | None = None,
    ) -> tuple[subprocess.Popen, Path, Path]:
        ready_file = data_home.parent / f"ready-{time.time_ns()}.json"
        cache_dir = data_home.parent / "cache"
        env = os.environ.copy()
        for k in ("LEARNING_DATA_DIR", "LEARNING_CONTENT_DIR", "LEARNING_HOME", "LEARNING_READ_ONLY", "LEARNING_FORCE_LOCK"):
            env.pop(k, None)
        env["LEARNING_HOME"] = str(data_home)
        env["LEARNING_CACHE_DIR"] = str(cache_dir)
        env["LEARNING_PORT"] = "0"
        env["LEARNING_READY_FILE"] = str(ready_file)
        if token:
            env["LEARNING_INTERNAL_TOKEN"] = token
        else:
            env.pop("LEARNING_INTERNAL_TOKEN", None)
        if extra_env:
            env.update(extra_env)

        proc = subprocess.Popen(
            [sys.executable, "-m", "server.import_server"],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        return proc, ready_file, cache_dir

    @staticmethod
    def _stop_proc(proc: subprocess.Popen) -> None:
        try:
            proc.terminate()
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
            proc.wait(timeout=5)
        finally:
            if proc.stderr:
                proc.stderr.close()

    def test_cors_token_and_readonly_and_lock_conflict(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir = root / "data"
            data_dir.mkdir(parents=True, exist_ok=True)
            token = "phase3-test-token-abcdef123456"

            # 1. Start primary instance with internal token
            proc1, ready1, _ = self._spawn_server(data_home=data_dir, token=token)
            try:
                info1 = _wait_ready_file(ready1, proc1)
                base1 = f"http://127.0.0.1:{info1['port']}"

                # /api/health works without token and includes Tauri CORS headers
                st, hdrs, body = _http_request(
                    f"{base1}/api/health",
                    headers={"Origin": "tauri://localhost"},
                )
                self.assertEqual(st, 200)
                self.assertEqual(hdrs.get("access-control-allow-origin"), "tauri://localhost")
                health = json.loads(body.decode("utf-8"))
                self.assertTrue(health["ok"])
                self.assertFalse(health["readOnly"])

                # OPTIONS preflight for Tauri WebView
                st_opt, hdrs_opt, _ = _http_request(
                    f"{base1}/api/sources",
                    method="OPTIONS",
                    headers={"Origin": "http://tauri.localhost"},
                )
                self.assertEqual(st_opt, 204)
                self.assertEqual(hdrs_opt.get("access-control-allow-origin"), "http://tauri.localhost")
                self.assertIn("X-Learning-Token", hdrs_opt.get("access-control-allow-headers", ""))

                # /api/sources without token -> 401; with token -> 200
                st_no_tok, _, _ = _http_request(f"{base1}/api/sources")
                self.assertEqual(st_no_tok, 401)
                st_tok, _, _ = _http_request(
                    f"{base1}/api/sources",
                    headers={"X-Learning-Token": token},
                )
                self.assertEqual(st_tok, 200)

                # 2. Second instance hits live lock conflict -> exits with code 2 + LOCK_CONFLICT_JSON
                proc2, _, _ = self._spawn_server(data_home=data_dir, token=token)
                _, stderr2 = proc2.communicate(timeout=15)
                self.assertEqual(proc2.returncode, 2)
                stderr_text = stderr2.decode("utf-8", errors="replace")
                conflict_lines = [l for l in stderr_text.splitlines() if l.startswith("LOCK_CONFLICT_JSON:")]
                self.assertEqual(len(conflict_lines), 1)
                conflict_json = json.loads(conflict_lines[0].split("LOCK_CONFLICT_JSON:", 1)[1])
                self.assertEqual(conflict_json["pid"], proc1.pid)
                self.assertEqual(conflict_json["host"], socket.gethostname())

                # 3. Third instance in LEARNING_READ_ONLY=1 succeeds without stealing lock, blocks writes (423)
                proc3, ready3, _ = self._spawn_server(
                    data_home=data_dir,
                    token=token,
                    extra_env={"LEARNING_READ_ONLY": "1"},
                )
                try:
                    info3 = _wait_ready_file(ready3, proc3)
                    base3 = f"http://127.0.0.1:{info3['port']}"
                    st_ro_h, _, b_ro_h = _http_request(f"{base3}/api/health")
                    self.assertEqual(st_ro_h, 200)
                    self.assertTrue(json.loads(b_ro_h.decode("utf-8"))["readOnly"])

                    st_ro_paths, _, b_ro_paths = _http_request(
                        f"{base3}/api/storage/paths",
                        headers={"X-Learning-Token": token},
                    )
                    self.assertEqual(st_ro_paths, 200)
                    self.assertTrue(json.loads(b_ro_paths.decode("utf-8"))["readOnly"])

                    # Write attempt in read-only mode -> 423 Locked
                    st_write, _, b_write = _http_request(
                        f"{base3}/api/sources",
                        method="POST",
                        headers={"X-Learning-Token": token, "Content-Type": "application/json"},
                        body=json.dumps({"id": "blocked-src", "name": "Blocked"}).encode("utf-8"),
                    )
                    self.assertEqual(st_write, 423)
                    self.assertTrue(json.loads(b_write.decode("utf-8")).get("readOnly"))

                    # Original lock still belongs to proc1
                    lock_payload = json.loads((data_dir / ".lock").read_text(encoding="utf-8"))
                    self.assertEqual(lock_payload["pid"], proc1.pid)
                finally:
                    self._stop_proc(proc3)
            finally:
                # Safe shutdown via /api/system/prepare-shutdown
                st_sd, _, b_sd = _http_request(
                    f"{base1}/api/system/prepare-shutdown",
                    method="POST",
                    headers={"X-Learning-Token": token, "Content-Type": "application/json"},
                    body=json.dumps({"mode": "shutdown"}).encode("utf-8"),
                )
                self.assertEqual(st_sd, 200)
                self.assertTrue(json.loads(b_sd.decode("utf-8"))["lockReleased"])
                self._stop_proc(proc1)
            self.assertFalse((data_dir / ".lock").exists())

    def test_portable_migration_end_to_end_lossless(self) -> None:
        """Write data + media in portable folder A -> safe shutdown -> copy data/ to B -> deep integrity check."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_a = root / "portable-a"
            data_a = app_a / "data"
            data_a.mkdir(parents=True, exist_ok=True)
            (app_a / "portable.flag").write_text("", encoding="utf-8")

            token_a = "portable-migrate-token-a"
            proc_a, ready_a, _ = self._spawn_server(
                data_home=data_a,
                token=token_a,
                extra_env={"LEARNING_APP_DIR": str(app_a)},
            )
            media_url = ""
            sample_png = (
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
                b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
            )
            try:
                info_a = _wait_ready_file(ready_a, proc_a)
                base_a = f"http://127.0.0.1:{info_a['port']}"
                auth_a = {"X-Learning-Token": token_a, "Content-Type": "application/json"}

                # Create a source
                st, _, b_src = _http_request(
                    f"{base_a}/api/sources",
                    method="POST",
                    headers=auth_a,
                    body=json.dumps({
                        "source": {
                            "id": "portable-book",
                            "name": "便携搬家实测资料",
                            "kind": "book",
                            "homepage": "",
                            "enabled": True,
                        }
                    }).encode("utf-8"),
                )
                self.assertEqual(st, 201, f"create source failed: {b_src.decode('utf-8', errors='replace')}")

                # Upload a PNG media asset via multipart/form-data
                boundary = "----LLPortableBoundary7MA4YWxkTrZu0gW"
                mp_body = (
                    f"--{boundary}\r\n"
                    'Content-Disposition: form-data; name="file"; filename="pixel.png"\r\n'
                    "Content-Type: image/png\r\n\r\n"
                ).encode("utf-8") + sample_png + f"\r\n--{boundary}--\r\n".encode("utf-8")
                st_up, _, b_up = _http_request(
                    f"{base_a}/api/sources/portable-book/assets/upload",
                    method="POST",
                    headers={
                        "X-Learning-Token": token_a,
                        "Content-Type": f"multipart/form-data; boundary={boundary}",
                    },
                    body=mp_body,
                )
                self.assertEqual(st_up, 201, f"upload failed: {b_up.decode('utf-8', errors='replace')}")
                media_url = json.loads(b_up.decode("utf-8"))["url"]
                self.assertTrue(media_url.startswith("/content/"))

                # Create a chapter referencing that media asset
                st_ch, _, b_ch = _http_request(
                    f"{base_a}/api/library/portable-book/chapters",
                    method="POST",
                    headers=auth_a,
                    body=json.dumps({
                        "title": "第一章 便携测试",
                        "body": f"<p>跨机迁移验证</p><img src=\"{media_url}\" alt=\"pixel\" />",
                    }).encode("utf-8"),
                )
                self.assertEqual(st_ch, 201, f"create chapter failed: {b_ch.decode('utf-8', errors='replace')}")
                page_id = json.loads(b_ch.decode("utf-8"))["id"]

                # Safe shutdown
                st_sd, _, b_sd = _http_request(
                    f"{base_a}/api/system/prepare-shutdown",
                    method="POST",
                    headers=auth_a,
                    body=json.dumps({"mode": "shutdown"}).encode("utf-8"),
                )
                self.assertEqual(st_sd, 200)
                sd_payload = json.loads(b_sd.decode("utf-8"))
                self.assertTrue(sd_payload["ok"])
                self.assertTrue(sd_payload["lockReleased"])
            finally:
                self._stop_proc(proc_a)

            # Verify clean shutdown state in portable-a/data
            db_a = data_a / "db" / "tasks.sqlite"
            self.assertTrue(db_a.is_file())
            self.assertFalse(Path(f"{db_a}-wal").exists(), "dangling -wal file after safe shutdown")
            self.assertFalse(Path(f"{db_a}-shm").exists(), "dangling -shm file after safe shutdown")
            self.assertFalse((data_a / ".lock").exists(), "data/.lock was not released")

            # Copy entire data/ directory to brand new location portable-b/data
            app_b = root / "portable-b-new-drive"
            data_b = app_b / "data"
            shutil.copytree(data_a, data_b)
            (app_b / "portable.flag").write_text("", encoding="utf-8")

            token_b = "portable-migrate-token-b"
            proc_b, ready_b, _ = self._spawn_server(
                data_home=data_b,
                token=token_b,
                extra_env={"LEARNING_APP_DIR": str(app_b)},
            )
            try:
                info_b = _wait_ready_file(ready_b, proc_b)
                base_b = f"http://127.0.0.1:{info_b['port']}"
                auth_b = {"X-Learning-Token": token_b}

                # Run deep integrity check
                st_ic, _, b_ic = _http_request(
                    f"{base_b}/api/storage/integrity-check?mode=deep",
                    headers=auth_b,
                )
                self.assertEqual(st_ic, 200)
                ic = json.loads(b_ic.decode("utf-8"))
                self.assertTrue(ic["ok"], f"integrity check failed: {ic}")
                self.assertEqual(ic["summary"]["missingCount"], 0)
                self.assertEqual(ic["summary"]["corruptedCount"], 0)
                self.assertTrue(ic["summary"]["sqliteOk"])

                # Verify chapter & media bytes served identically from new location
                st_ch_b, _, b_ch_b = _http_request(
                    f"{base_b}/api/library/portable-book/chapters",
                    headers=auth_b,
                )
                self.assertEqual(st_ch_b, 200)
                chapters_b = json.loads(b_ch_b.decode("utf-8"))["pages"]
                self.assertTrue(any(p["id"] == page_id for p in chapters_b))

                st_media, _, b_media = _http_request(f"{base_b}{media_url}")
                self.assertEqual(st_media, 200)
                self.assertEqual(b_media, sample_png)
            finally:
                _http_request(
                    f"{base_b}/api/system/prepare-shutdown",
                    method="POST",
                    headers={"X-Learning-Token": token_b, "Content-Type": "application/json"},
                    body=json.dumps({"mode": "shutdown"}).encode("utf-8"),
                )
                self._stop_proc(proc_b)

    def test_tauri_desktop_cors_preflight_and_all_management_routes(self) -> None:
        """Verify Tauri cross-origin preflight (incl. X-Import-Delta) and all desktop management APIs."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir = root / "data"
            data_dir.mkdir(parents=True, exist_ok=True)
            token = "tauri-cors-regression-token-998877"
            origin = "tauri://localhost"

            proc, ready, _ = self._spawn_server(data_home=data_dir, token=token)
            try:
                info = _wait_ready_file(ready, proc)
                base = f"http://127.0.0.1:{info['port']}"

                # 1. OPTIONS preflight for /api/import with If-None-Match + X-Import-Delta + X-Learning-Token
                st_opt, hdrs_opt, _ = _http_request(
                    f"{base}/api/import",
                    method="OPTIONS",
                    headers={
                        "Origin": origin,
                        "Access-Control-Request-Method": "GET",
                        "Access-Control-Request-Headers": "if-none-match, x-import-delta, x-learning-token",
                    },
                )
                self.assertEqual(st_opt, 204)
                self.assertEqual(hdrs_opt.get("access-control-allow-origin"), origin)
                allow_hdrs = {
                    h.strip().lower()
                    for h in (hdrs_opt.get("access-control-allow-headers") or "").split(",")
                    if h.strip()
                }
                for required_hdr in ("x-learning-token", "x-import-delta", "if-none-match", "cache-control", "content-type"):
                    self.assertIn(required_hdr, allow_hdrs, f"Missing {required_hdr} in Access-Control-Allow-Headers")
                expose_hdrs = {
                    h.strip().lower()
                    for h in (hdrs_opt.get("access-control-expose-headers") or "").split(",")
                    if h.strip()
                }
                self.assertIn("etag", expose_hdrs)

                # 2. Initial GET /api/import returns 200 + ETag, follow-up delta poll returns 304 with CORS headers
                st_imp1, hdrs_imp1, _ = _http_request(
                    f"{base}/api/import",
                    headers={"Origin": origin, "X-Learning-Token": token},
                )
                self.assertEqual(st_imp1, 200)
                self.assertEqual(hdrs_imp1.get("access-control-allow-origin"), origin)
                etag = hdrs_imp1.get("etag")
                self.assertTrue(etag, "GET /api/import must return an ETag")

                st_imp2, hdrs_imp2, _ = _http_request(
                    f"{base}/api/import",
                    headers={
                        "Origin": origin,
                        "X-Learning-Token": token,
                        "If-None-Match": etag,
                        "X-Import-Delta": "1",
                    },
                )
                self.assertEqual(st_imp2, 304)
                self.assertEqual(hdrs_imp2.get("access-control-allow-origin"), origin)
                self.assertEqual(hdrs_imp2.get("etag"), etag)

                # 3. All desktop management / diagnostics / MCP / storage / LAN routes return 200 with CORS
                for route in (
                    "/api/sources",
                    "/api/sources/trash",
                    "/api/source-groups",
                    "/api/metrics",
                    "/api/diagnostics",
                    "/api/mcp/config",
                    "/api/storage/paths",
                    "/api/storage/orphans",
                    "/api/lan-transfer/status",
                    "/api/convert/formats",
                ):
                    with self.subTest(route=route):
                        st_r, hdrs_r, _ = _http_request(
                            f"{base}{route}",
                            headers={"Origin": origin, "X-Learning-Token": token},
                        )
                        self.assertEqual(st_r, 200, f"{route} returned {st_r}")
                        self.assertEqual(hdrs_r.get("access-control-allow-origin"), origin)

                # 4. Query-param ?token= auth works for non-header consumers (e.g. <audio> / EventSource)
                st_q, hdrs_q, _ = _http_request(
                    f"{base}/api/sources?token={token}",
                    headers={"Origin": origin},
                )
                self.assertEqual(st_q, 200)
                self.assertEqual(hdrs_q.get("access-control-allow-origin"), origin)
            finally:
                _http_request(
                    f"{base}/api/system/prepare-shutdown",
                    method="POST",
                    headers={"X-Learning-Token": token, "Content-Type": "application/json"},
                    body=json.dumps({"mode": "shutdown"}).encode("utf-8"),
                )
                self._stop_proc(proc)


if __name__ == "__main__":
    unittest.main()
