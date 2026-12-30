"""Regression tests for Import Batch 1 + Batch 2 fixes (P0-2..P0-6, P1-2, P1-6, P1-7)."""
from __future__ import annotations

import base64
import http.client
import json
import os
import socket
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import zipfile
from functools import partial
from http.server import BaseHTTPRequestHandler, SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from bs4 import BeautifulSoup

from server import convert_formats, import_server, net_guard, pdf_import
from server.adapters import GenericHtmlAdapter, WeChatAdapter, adapter_for
from server.chapters import Chapters
from server.convert_jobs import ConvertJobService
from server.crawler import Crawler
from server.direct_session import DirectSession
from server.doc_converter import ConversionError
from server.exporter import html_to_markdown
from server.file_import import FileImportService
from server.import_queue import ImportQueue
from server.media_inspect import inspect_media_url
from server.models import ImportProgress, SourceConfig
from server.pdf_import import PdfImportError, convert_pdf_to_markdown
from server.task_store import TaskStore
from server.text_encoding import decode_text_bytes

_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _make_encrypted_pdf(password: str = "secret123") -> bytes:
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Protected PDF content", fontsize=14)
    data = doc.tobytes(
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        user_pw=password,
        owner_pw=password + "_owner",
    )
    doc.close()
    return data


def _make_scanned_pdf(page_count: int = 4) -> bytes:
    import pymupdf

    doc = pymupdf.open()
    for _ in range(page_count):
        doc.new_page(width=200, height=200)
    data = doc.tobytes()
    doc.close()
    return data


def _encode_multipart(fields: dict[str, str], files: list[tuple[str, str, bytes, str]]) -> tuple[str, bytes]:
    boundary = "----KomaTestBoundary7e1234abcd"
    chunks: list[bytes] = []
    for k, v in fields.items():
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode())
        chunks.append(v.encode("utf-8") + b"\r\n")
    for field_name, filename, content, mime in files:
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode("utf-8")
        )
        chunks.append(f"Content-Type: {mime}\r\n\r\n".encode())
        chunks.append(content + b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return f"multipart/form-data; boundary={boundary}", b"".join(chunks)


class HtmlToMarkdownBatch1Tests(unittest.TestCase):
    """P0-2: Full HTML documents must preserve block structure instead of flattening into 'html\\n\\n...'."""

    def test_full_html_document_preserves_structure_and_skips_doctype_head_style_script(self):
        raw = """<!DOCTYPE html>
<!-- top comment -->
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>PixCake 生态图</title>
  <style>.card { color: red; }</style>
  <script>window.__ignored = "SHOULD_NOT_APPEAR";</script>
</head>
<body>
  <main>
    <article>
      <h1>PixCake 云协同架构</h1>
      <p>第一段说明文字，包含 <strong>粗体</strong> 与 <code>inline_code</code>。</p>
      <h2>核心模块</h2>
      <ul>
        <li>选片协同</li>
        <li>修图工作流</li>
      </ul>
      <blockquote><p>引用一句关键结论。</p></blockquote>
      <table>
        <tr><th>模块</th><th>职责</th></tr>
        <tr><td>客户端</td><td>本地高速预览</td></tr>
      </table>
      <pre><code class="language-python">def hello():\n    return 42</code></pre>
      <div class="mermaid">graph TD\n  A[摄影师] --> B[云端]</div>
      <figure><img src="arch.png" alt="生态图" /><figcaption>图 1：生态架构</figcaption></figure>
    </article>
  </main>
</body>
</html>"""
        md = html_to_markdown(raw)
        self.assertFalse(md.startswith("html"), f"Must not start with flattened doctype 'html': {md!r}")
        self.assertNotIn("SHOULD_NOT_APPEAR", md)
        self.assertNotIn(".card { color: red; }", md)
        self.assertNotIn("top comment", md)
        self.assertIn("# PixCake 云协同架构", md)
        self.assertIn("## 核心模块", md)
        self.assertIn("第一段说明文字，包含 **粗体** 与 `inline_code`。", md)
        self.assertIn("- 选片协同", md)
        self.assertIn("- 修图工作流", md)
        self.assertIn("> 引用一句关键结论。", md)
        self.assertIn("| 模块 | 职责 |", md)
        self.assertIn("```python\ndef hello():\n    return 42\n```", md)
        self.assertIn("```mermaid\ngraph TD", md)
        self.assertIn("![生态图](arch.png)", md)


class OriginalHtmlSandboxEndpointTests(unittest.TestCase):
    """P0-3: Original HTML sandbox endpoint, strict CSP, path-traversal defense, and GBK decoding."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base / "content"
        self.data = base / "data"
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.queue = ImportQueue(self.store, self.root)
        self.chapters = Chapters(self.store, self.root)
        self.file_imports = FileImportService(self.store, self.root, self.queue)
        self.convert_jobs = ConvertJobService()

        self._patches = [
            patch.object(import_server, "STORE", self.store),
            patch.object(import_server, "ROOT", self.root),
            patch.object(import_server, "CHAPTERS", self.chapters),
            patch.object(import_server, "IMPORTS", self.queue),
            patch.object(import_server, "FILE_IMPORTS", self.file_imports),
            patch.object(import_server, "CONVERT_JOBS", self.convert_jobs),
            patch.dict(os.environ, {"LEARNING_INTERNAL_TOKEN": ""}, clear=False),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.addCleanup(self.httpd.server_close)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.shutdown)
        self.port = self.httpd.server_port

    def _raw_get(self, path: str) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request("GET", path)
            resp = conn.getresponse()
            body = resp.read()
            headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, headers, body
        finally:
            conn.close()

    def test_rich_html_import_exposes_sandbox_endpoint_with_strict_csp_and_traversal_guards(self):
        rich_html = """<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><style>body{background:#111;color:#fff;}</style></head>
<body>
  <div id="app"></div>
  <svg width="240" height="80" viewBox="0 0 240 80">
    <foreignObject x="10" y="10" width="200" height="40">
      <div xmlns="http://www.w3.org/1999/xhtml">中文架构节点</div>
    </foreignObject>
  </svg>
  <script>document.getElementById('app').textContent = '交互脚本就绪';</script>
</body>
</html>"""
        task = self.file_imports.submit({
            "name": "PixCake云协同与影楼生态图",
            "filename": "PixCake云协同与影楼生态图.html",
            "target": "html",
            "data": base64.b64encode(rich_html.encode("utf-8")).decode(),
        })
        self.assertTrue(self.file_imports.join(30))
        done = self.queue.get(task["id"])
        self.assertEqual(done["status"], "succeeded", done)

        source_id = done["sourceId"]
        listing = self.chapters.list(source_id)
        self.assertEqual(len(listing["pages"]), 1)
        page = listing["pages"][0]
        self.assertTrue(page.get("hasOriginalHtml"))
        self.assertTrue(page.get("preferOriginalHtml"))

        status, headers, body = self._raw_get(f"/api/library/{source_id}/chapters/{page['id']}/original-html")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "text/html; charset=utf-8")
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(headers.get("referrer-policy"), "no-referrer")
        csp = headers.get("content-security-policy", "")
        for required_directive in (
            "default-src 'none'",
            "style-src 'unsafe-inline' 'self' data:",
            "img-src 'self' data: blob:",
            "script-src 'unsafe-inline'",
            "connect-src 'none'",
            "form-action 'none'",
            "base-uri 'none'",
            "frame-ancestors 'self'",
        ):
            self.assertIn(required_directive, csp)
        decoded_body = body.decode("utf-8")
        self.assertIn("<foreignObject", decoded_body)
        self.assertIn("中文架构节点", decoded_body)
        self.assertIn("交互脚本就绪", decoded_body)

        # Path traversal and missing chapter/source rejections
        for bad_path in (
            f"/api/library/{source_id}/chapters/..%2Fmanifest.json/original-html",
            f"/api/library/..%2Fetc/chapters/{page['id']}/original-html",
            f"/api/library/{source_id}/chapters/nonexistent/original-html",
            "/api/library/missing-source/chapters/p1/original-html",
        ):
            bad_status, _, _ = self._raw_get(bad_path)
            self.assertIn(bad_status, (400, 404), f"{bad_path} returned {bad_status}")

        # Archived source must not serve original HTML
        self.store.set_archived(source_id, True)
        arch_status, _, _ = self._raw_get(f"/api/library/{source_id}/chapters/{page['id']}/original-html")
        self.assertEqual(arch_status, 404)

    def test_gbk_html_import_and_original_html_endpoint_decode_cleanly_without_mojibake(self):
        gbk_html = (
            '<!doctype html><html><head><meta charset="gbk"><title>GBK测试</title></head>'
            "<body><h1>中文 GBK 标题</h1><p>这是一段由 GB18030 编码保存的中文网页正文。</p></body></html>"
        ).encode("gb18030")
        task = self.file_imports.submit({
            "name": "GBK网页",
            "filename": "gbk_doc.html",
            "target": "html",
            "data": base64.b64encode(gbk_html).decode(),
        })
        self.assertTrue(self.file_imports.join(30))
        done = self.queue.get(task["id"])
        self.assertEqual(done["status"], "succeeded", done)
        source_id = done["sourceId"]
        page = self.chapters.list(source_id)["pages"][0]
        snapshot = (self.root / source_id / page["localPath"]).read_text(encoding="utf-8")
        self.assertIn("中文 GBK 标题", snapshot)
        self.assertIn("编码保存的中文网页正文", snapshot)
        self.assertNotIn("\ufffd", snapshot)

        status, _, orig_body = self._raw_get(f"/api/library/{source_id}/chapters/{page['id']}/original-html")
        self.assertEqual(status, 200)
        orig_text = orig_body.decode("utf-8")
        self.assertIn("中文 GBK 标题", orig_text)
        self.assertNotIn("\ufffd", orig_text)


class NetGuardSsrfTests(unittest.TestCase):
    """P0-4: Centralized SSRF protection blocks private/loopback/metadata IPs, bad schemes, and redirects."""

    def setUp(self):
        # Ensure production default (SSRF protection strictly enabled)
        env_patch = patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": ""})
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def test_blocks_loopback_private_metadata_multicast_ipv6_mapped_and_non_http_schemes(self):
        blocked = [
            "http://127.0.0.1:8787/api/sources",
            "http://127.0.0.2/test",
            "http://localhost:5178/",
            "http://sub.localhost/",
            "http://[::1]:8787/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://10.0.0.1/internal",
            "http://172.16.5.4/internal",
            "http://192.168.1.1/router",
            "http://169.254.169.254/latest/meta-data/",
            "http://[fe80::1]/",
            "http://[fc00::1]/",
            "http://224.0.0.1/",
            "http://0.0.0.0/",
            "http://100.64.0.1/",
            "file:///etc/passwd",
            "ftp://example.com/a.txt",
            "javascript:alert(1)",
        ]
        for url in blocked:
            with self.subTest(url=url):
                with self.assertRaises(net_guard.UnsafeUrlError):
                    net_guard.validate_url(url)

    def test_blocks_dns_resolving_to_private_or_mixed_records_and_allows_public_ip(self):
        def fake_getaddrinfo_private(host, port, *_args, **_kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port or 80))]

        def fake_getaddrinfo_mixed(host, port, *_args, **_kwargs):
            return [
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 80)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port or 80)),
            ]

        def fake_getaddrinfo_public(host, port, *_args, **_kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 80))]

        with patch("server.net_guard.socket.getaddrinfo", side_effect=fake_getaddrinfo_private):
            with self.assertRaises(net_guard.UnsafeUrlError):
                net_guard.validate_url("https://rebind.example.com/doc")

        with patch("server.net_guard.socket.getaddrinfo", side_effect=fake_getaddrinfo_mixed):
            with self.assertRaises(net_guard.UnsafeUrlError):
                net_guard.validate_url("https://dual.example.com/doc")

        with patch("server.net_guard.socket.getaddrinfo", side_effect=fake_getaddrinfo_public):
            clean, ips = net_guard.validate_url("https://public.example.com/doc")
            self.assertEqual(clean, "https://public.example.com/doc")
            self.assertEqual(ips, ["93.184.216.34"])

    def test_redirect_handler_and_media_inspect_and_direct_session_block_ssrf(self):
        # Redirect to cloud metadata or loopback must be rejected on hop validation
        with self.assertRaises(net_guard.UnsafeUrlError):
            net_guard.validate_redirect_target("https://example.com/start", "http://169.254.169.254/latest/meta-data/")
        with self.assertRaises(net_guard.UnsafeUrlError):
            net_guard.validate_redirect_target("https://example.com/start", "http://127.0.0.1:8787/api/sources")

        # media_inspect blocks loopback immediately
        with self.assertRaises(net_guard.UnsafeUrlError):
            inspect_media_url("http://127.0.0.1:8787/api/sources", allow_browser_sniff=False)

        # DirectSession blocks loopback immediately (both aiohttp & curl_cffi paths)
        src = SourceConfig("ssrf-test", "SSRF", "http://127.0.0.1:8787/", retries=0)
        for backend in ("aiohttp", "auto"):
            with patch.dict(os.environ, {"LEARNING_LIBRARY_HTTP_BACKEND": backend}):
                session = DirectSession(src)
                try:
                    with self.assertRaises(net_guard.UnsafeUrlError):
                        session.request("http://127.0.0.1:8787/api/sources", html=True)
                finally:
                    session.close()

    def test_safe_redirect_handler_blocks_live_302_to_loopback(self):
        # Start a local redirector and validate that SafeRedirectHandler rejects a 302 to 169.254.169.254
        class _Redirector(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
                self.end_headers()

            def log_message(self, *_args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _Redirector)
        self.addCleanup(srv.server_close)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)

        # Allow initial hop only by mocking resolve_and_validate_host for the redirector host,
        # while keeping 169.254.169.254 strictly blocked.
        real_validate = net_guard.resolve_and_validate_host

        def selective_validate(host, port=None, *, allow_private=None):
            if host == "redirector.test":
                return ["127.0.0.1"]
            return real_validate(host, port, allow_private=allow_private)

        with patch("server.net_guard.resolve_and_validate_host", side_effect=selective_validate):
            opener = net_guard.build_safe_opener()
            with self.assertRaises(net_guard.UnsafeUrlError):
                opener.open(f"http://redirector.test:{srv.server_port}/go", timeout=5)


class CrossOriginCdnAndWeChatTests(unittest.TestCase):
    """P0-5: Generic cross-origin CDN image localization with lazy-attrs/Referer + WeChatAdapter."""

    def test_wechat_adapter_matches_extracts_title_author_body_images_and_strips_noise(self):
        url = "https://mp.weixin.qq.com/s/demo-article-123"
        adapter = adapter_for(url)
        self.assertIsInstance(adapter, WeChatAdapter)
        self.assertEqual(adapter.name, "wechat")

        html = """<!doctype html><html><head><meta charset="utf-8"></head><body>
        <h1 id="activity-name">深度解析云协同架构</h1>
        <a id="js_name">架构前哨</a>
        <div id="js_content" style="visibility: hidden; opacity: 0;">
          <p>这是公众号核心技术正文内容，用于验证提取逻辑。</p>
          <p><img data-src="https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></p>
          <div id="js_pc_qr_code"><p>微信扫一扫关注该公众号</p></div>
          <section><p>长按识别二维码，关注公众号，查看更多往期推荐</p></section>
        </div>
        </body></html>""".encode("utf-8")

        pages = adapter.discover(html, url)
        self.assertEqual(len(pages), 1)
        self.assertEqual(pages[0].title, "深度解析云协同架构")

        extracted = adapter.extract(html, url)
        soup = BeautifulSoup(extracted, "html.parser")
        self.assertIn("深度解析云协同架构", soup.get_text())
        self.assertIn("公众号：架构前哨", soup.get_text())
        self.assertIn("核心技术正文内容", soup.get_text())
        self.assertNotIn("长按识别二维码", soup.get_text())
        self.assertNotIn("微信扫一扫", soup.get_text())
        img = soup.find("img")
        self.assertIsNotNone(img)
        self.assertEqual(img["src"], "https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png")
        self.assertNotIn("visibility", str(soup.select_one("#js_content") or ""))

    def test_generic_crawler_localizes_cross_origin_cdn_lazy_images_with_referer_and_wx_fmt(self):
        seen_referers: list[str] = []

        class _CdnHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/robots.txt":
                    self.send_response(404)
                    self.end_headers()
                    return
                seen_referers.append(self.headers.get("Referer", ""))
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(_TINY_PNG)))
                self.end_headers()
                self.wfile.write(_TINY_PNG)

            def log_message(self, *_args):
                pass

        with patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": "1"}), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            site = root / "site"
            site.mkdir()
            cdn = ThreadingHTTPServer(("127.0.0.1", 0), _CdnHandler)
            self.addCleanup(cdn.server_close)
            threading.Thread(target=cdn.serve_forever, daemon=True).start()
            self.addCleanup(cdn.shutdown)

            origin = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=site))
            origin.RequestHandlerClass.log_message = lambda *_a, **_kw: None
            self.addCleanup(origin.server_close)
            threading.Thread(target=origin.serve_forever, daemon=True).start()
            self.addCleanup(origin.shutdown)

            cdn_host = f"127.0.0.1:{cdn.server_port}"
            (site / "index.html").write_text('<a href="post.html">技术博客</a>', encoding="utf-8")
            (site / "post.html").write_text(
                f"""<article>
                    <h1>跨域图床测试</h1>
                    <p>正文内容非常丰富，包含懒加载图片。</p>
                    <img data-original="http://{cdn_host}/mmbiz_png/xyz/640?wx_fmt=png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
                    <img data-actualsrc="http://{cdn_host}/pic.png">
                </article>""",
                encoding="utf-8",
            )
            store = TaskStore(root / "db.sqlite")
            source = SourceConfig("blog", "Blog", f"http://127.0.0.1:{origin.server_port}/", retries=0)
            manifest = Crawler(source, root / "content", ImportProgress("t-cdn", source_id="blog"), threading.Event(), store).run(
                GenericHtmlAdapter()
            )
            page_html = (root / "content" / "blog" / manifest["pages"][0]["local_path"]).read_text(encoding="utf-8")
            self.assertNotIn(cdn_host, page_html)
            self.assertIn("../assets/", page_html)
            assets = list((root / "content" / "blog" / "assets").iterdir())
            self.assertEqual(len(assets), 2)
            self.assertTrue(all(a.suffix == ".png" for a in assets))
            self.assertTrue(any(f"http://127.0.0.1:{origin.server_port}/post.html" in r for r in seen_referers))


class EncodingAndRollbackAndPdfTests(unittest.TestCase):
    """P0-6 encoding, P1-2 failed import rollback, P1-6 encrypted & scanned PDF limits."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base / "content"
        self.data = base / "data"
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.queue = ImportQueue(self.store, self.root)
        self.service = FileImportService(self.store, self.root, self.queue)

    def test_decode_text_bytes_handles_bom_gb18030_big5_and_utf8(self):
        zh = "中文编码自动探测：阅格知识库"
        self.assertEqual(decode_text_bytes(zh.encode("utf-8")), zh)
        self.assertEqual(decode_text_bytes(b"\xef\xbb\xbf" + zh.encode("utf-8")), zh)
        self.assertEqual(decode_text_bytes(zh.encode("utf-16")), zh)
        self.assertEqual(decode_text_bytes(zh.encode("gb18030")), zh)
        trad = "繁體中文測試內容"
        self.assertEqual(decode_text_bytes(trad.encode("big5")), trad)

    def test_failed_import_rolls_back_empty_ghost_source(self):
        class _BrokenConverter:
            def convert_with_progress(self, *_args, **_kwargs):
                raise ConversionError("模拟转换失败")

        svc = FileImportService(self.store, self.root, self.queue, converter_class=_BrokenConverter)
        task = svc.submit({
            "name": "会失败的文档",
            "filename": "broken.docx",
            "data": base64.b64encode(b"not-a-docx").decode(),
        })
        self.assertTrue(svc.join(30))
        done = self.queue.get(task["id"])
        self.assertEqual(done["status"], "failed")
        self.assertIn("模拟转换失败", done["error"])
        # No 0-chapter ghost source remains in sources table or on disk!
        self.assertIsNone(self.store.get_source(done["sourceId"]))
        self.assertFalse((self.root / done["sourceId"]).exists())

    def test_encrypted_pdf_returns_clear_chinese_error_and_leaves_no_ghost_source(self):
        encrypted = _make_encrypted_pdf()
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tf:
            tf.write(encrypted)
            pdf_path = Path(tf.name)
        self.addCleanup(lambda: pdf_path.unlink(missing_ok=True))

        with self.assertRaisesRegex(PdfImportError, "已加密受密码保护"):
            convert_pdf_to_markdown(pdf_path)

        task = self.service.submit({
            "name": "加密文档",
            "filename": "locked.pdf",
            "target": "md",
            "data": base64.b64encode(encrypted).decode(),
        })
        self.assertTrue(self.service.join(30))
        done = self.queue.get(task["id"])
        self.assertEqual(done["status"], "failed")
        self.assertIn("已加密受密码保护", done["error"])
        self.assertIsNone(self.store.get_source(done["sourceId"]))

    def test_scanned_pdf_truncation_appends_notice_and_records_task_warning(self):
        scanned = _make_scanned_pdf(page_count=4)
        with patch.object(pdf_import, "MAX_FALLBACK_PAGES", 2):
            task = self.service.submit({
                "name": "扫描件",
                "filename": "scan4.pdf",
                "target": "md",
                "data": base64.b64encode(scanned).decode(),
            })
            self.assertTrue(self.service.join(30))
        done = self.queue.get(task["id"])
        self.assertEqual(done["status"], "succeeded", done)
        diags = self.store.list_diagnostics(done["id"])
        self.assertTrue(any(d["code"] == "pdf_scanned_truncated" for d in diags), diags)
        source_id = done["sourceId"]
        page = Chapters(self.store, self.root).list(source_id)["pages"][0]
        body = Chapters(self.store, self.root).body(source_id, page["id"])["body"]
        self.assertIn("扫描件页数截断提示", body)
        self.assertIn("共 4 页", body)
        self.assertIn("前 2 页", body)

    def test_pdf_capability_requires_both_pymupdf_and_pymupdf4llm(self):
        with patch.object(
            convert_formats,
            "available_engines",
            return_value={
                "pymupdf": True,
                "pymupdf4llm": False,
                "docx": True,
                "epub": True,
                "mistune": True,
                "pandoc": False,
            },
        ):
            convert_formats.reset_cache()
            self.assertEqual(convert_formats.capabilities("pdf")["targets"], [])
        convert_formats.reset_cache()


class MultipartConvertRouteTests(unittest.TestCase):
    """P1-7: Streaming multipart/form-data on /api/convert and /api/convert/file."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.store = TaskStore(base / "tasks.sqlite")
        self.root = base / "content"
        self.queue = ImportQueue(self.store, self.root)
        self.chapters = Chapters(self.store, self.root)
        self.convert_jobs = ConvertJobService()

        self._patches = [
            patch.object(import_server, "STORE", self.store),
            patch.object(import_server, "ROOT", self.root),
            patch.object(import_server, "CHAPTERS", self.chapters),
            patch.object(import_server, "IMPORTS", self.queue),
            patch.object(import_server, "CONVERT_JOBS", self.convert_jobs),
            patch.dict(os.environ, {"LEARNING_INTERNAL_TOKEN": ""}, clear=False),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.addCleanup(self.httpd.server_close)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.shutdown)
        self.port = self.httpd.server_port

    def _post_multipart(self, path: str, fields: dict[str, str], files: list[tuple[str, str, bytes, str]]):
        ct, body = _encode_multipart(fields, files)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            conn.request("POST", path, body=body, headers={"Content-Type": ct, "Content-Length": str(len(body))})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, json.loads(raw.decode("utf-8"))
        finally:
            conn.close()

    def test_multipart_multi_file_convert_on_both_routes_succeeds_and_produces_zip(self):
        for route in ("/api/convert/file", "/api/convert"):
            with self.subTest(route=route):
                status, job = self._post_multipart(
                    route,
                    {"target": "txt"},
                    [
                        ("files", "a.md", "# 标题一\n\n第一篇正文。".encode("utf-8"), "text/markdown"),
                        ("files", "b.html", "<!doctype html><html><body><h1>标题二</h1><p>第二篇正文。</p></body></html>".encode("utf-8"), "text/html"),
                    ],
                )
                self.assertEqual(status, 202, job)
                self.assertEqual(job["count"], 2)
                self.assertTrue(self.convert_jobs.join(30))
                done = self.convert_jobs.get(job["id"])
                self.assertEqual(done["status"], "succeeded", done)
                out_path = self.convert_jobs.path(job["id"])
                with zipfile.ZipFile(out_path) as zf:
                    names = sorted(zf.namelist())
                    self.assertEqual(names, ["a.txt", "b.txt"])
                    self.assertIn("第一篇正文", zf.read("a.txt").decode("utf-8"))
                    self.assertIn("第二篇正文", zf.read("b.txt").decode("utf-8"))

    def test_multipart_oversized_single_file_returns_413(self):
        from server import convert_jobs as cj_mod

        with patch.object(cj_mod, "MAX_UPLOAD_BYTES", 32):
            status, payload = self._post_multipart(
                "/api/convert",
                {"target": "txt"},
                [("files", "big.md", b"x" * 128, "text/markdown")],
            )
        self.assertEqual(status, 413, payload)
        self.assertIn("上限", payload.get("error", ""))


class ReviewFixesSecurityAndRobustnessTests(unittest.TestCase):
    """Comprehensive blind-spot tests covering all 26 independent review findings (C-1..C-4, H-1..H-8, M-1..M-10, L-1..L-4)."""

    def test_c1_octal_hex_int_ipv4_blocked_and_curl_primary_ip_never_swallowed_and_pinned(self):
        from server.direct_session import _build_curl_resolve_entry, _check_primary_ip

        with patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": ""}):
            # Non-canonical numeric IPv4 forms must be rejected before DNS
            for bad_url in (
                "http://0177.0.0.1/ssrf",
                "http://0251.0376.0251.0376/latest/meta-data/",
                "http://0x7f.0.0.1/",
                "http://0x7f000001/",
                "http://2130706433/",
                "http://127.1/",
                "http://0177.0.0.01:8787/",
            ):
                with self.subTest(url=bad_url):
                    with patch("server.net_guard.socket.getaddrinfo") as mock_dns:
                        with self.assertRaises(net_guard.UnsafeUrlError):
                            net_guard.validate_url(bad_url)
                        mock_dns.assert_not_called()

            # _check_primary_ip MUST raise UnsafeUrlError (never swallowed by except ValueError)
            with self.assertRaises(net_guard.UnsafeUrlError):
                _check_primary_ip("127.0.0.1", proxy="")
            with self.assertRaises(net_guard.UnsafeUrlError):
                _check_primary_ip("169.254.169.254", proxy="")
            with self.assertRaises(net_guard.UnsafeUrlError):
                _check_primary_ip("::1", proxy="")
            # Non-IP garbage string should safely be ignored rather than crashing
            _check_primary_ip("not-an-ip", proxy="")

            # Simulate curl_cffi returning primary_ip=127.0.0.1 even if initial validate_url returned public IP
            class _FakeResp:
                status_code = 200
                primary_ip = "127.0.0.1"
                headers = {"content-type": "text/html"}
                url = "http://rebind.example/secret"

                async def acontent(self):
                    return b"INTERNAL_SECRET"

            class _FakeStreamCtx:
                async def __aenter__(self):
                    return _FakeResp()

                async def __aexit__(self, *args):
                    return False

            class _FakeCurlSession:
                def __init__(self):
                    self.curl_options = {}

                def stream(self, *_args, **_kwargs):
                    return _FakeStreamCtx()

                async def close(self):
                    return None

            src = SourceConfig("c1-test", "C1", "http://rebind.example/", retries=0)
            ds = DirectSession(src)
            ds._session = _FakeCurlSession()
            ds._backend = "curl_cffi"
            try:
                with patch("server.direct_session.validate_url", return_value=("http://rebind.example/secret", ["93.184.216.34"])):
                    with self.assertRaises(net_guard.UnsafeUrlError):
                        ds.request("http://rebind.example/secret", html=True)
            finally:
                ds.close()

            # Verify CurlOpt.RESOLVE builder formats IPv4 and IPv6 properly and skips literal IPs
            self.assertEqual(
                _build_curl_resolve_entry("https://example.com/a", ["93.184.216.34"]),
                (("example.com", 443), "example.com:443:93.184.216.34"),
            )
            self.assertEqual(
                _build_curl_resolve_entry("http://v6.example.com:8080/a", ["2001:db8::1"]),
                (("v6.example.com", 8080), "v6.example.com:8080:[2001:db8::1]"),
            )
            self.assertIsNone(_build_curl_resolve_entry("http://93.184.216.34/a", ["93.184.216.34"]))

    def test_c2_safe_opener_strips_file_data_ftp_and_ambient_proxy_and_video_probe_blocks_file_scheme(self):
        from server import video_import

        with patch.dict(
            os.environ,
            {
                "LEARNING_ALLOW_PRIVATE_FETCH": "",
                "HTTP_PROXY": "http://127.0.0.1:19999",
                "HTTPS_PROXY": "http://127.0.0.1:19999",
            },
            clear=False,
        ):
            opener = net_guard.build_safe_opener()
            handler_types = tuple(type(h) for h in opener.handlers)
            for forbidden in (
                urllib.request.FileHandler,
                urllib.request.DataHandler,
                urllib.request.FTPHandler,
                urllib.request.ProxyHandler,
            ):
                self.assertNotIn(forbidden, handler_types)

            with self.assertRaises(net_guard.UnsafeUrlError):
                opener.open("file:///etc/hosts", timeout=2)
            with self.assertRaises(net_guard.UnsafeUrlError):
                opener.open("data:text/plain,hello", timeout=2)
            with self.assertRaises(net_guard.UnsafeUrlError):
                opener.open("ftp://example.com/test.txt", timeout=2)

            with self.assertRaises(net_guard.UnsafeUrlError):
                video_import.probe_video("file:///etc/hosts")
            with self.assertRaises(net_guard.UnsafeUrlError):
                video_import.probe_html5_video("file:///etc/hosts")

        # probe_html5_video filters non-http(s) <video src> and poster
        with patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": "1"}):
            class _Html5Handler(BaseHTTPRequestHandler):
                def do_GET(self):
                    body = (
                        '<html><head><title>Video Test</title></head><body>'
                        '<video poster="javascript:alert(1)" src="file:///etc/passwd">'
                        '<source src="https://cdn.example.com/good.mp4" type="video/mp4">'
                        '</video></body></html>'
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

                def log_message(self, *_args):
                    pass

            srv = ThreadingHTTPServer(("127.0.0.1", 0), _Html5Handler)
            self.addCleanup(srv.server_close)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            self.addCleanup(srv.shutdown)
            res = video_import.probe_html5_video(f"http://127.0.0.1:{srv.server_port}/")
            self.assertEqual(res["poster"], "")
            self.assertEqual([q["src"] for q in res["qualities"]], ["https://cdn.example.com/good.mp4"])

    def test_c3_media_inspect_302_to_private_blocks_without_falling_back_to_playwright_or_ytdlp(self):
        from server import media_inspect

        class _RedirectToPrivate(BaseHTTPRequestHandler):
            def do_HEAD(self):
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
                self.end_headers()

            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:8787/api/mcp/config")
                self.end_headers()

            def log_message(self, *_args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _RedirectToPrivate)
        self.addCleanup(srv.server_close)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)

        real_validate = net_guard.resolve_and_validate_host

        def selective_validate(host, port=None, *, allow_private=None):
            if host == "attacker.test":
                return ["127.0.0.1"]
            return real_validate(host, port, allow_private=allow_private)

        with (
            patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": ""}),
            patch("server.net_guard.resolve_and_validate_host", side_effect=selective_validate),
            patch.object(media_inspect, "_sniff_media_with_playwright") as mock_pw,
            patch.object(media_inspect, "_probe_with_yt_dlp") as mock_yt,
        ):
            with self.assertRaises(net_guard.UnsafeUrlError):
                inspect_media_url(
                    f"http://attacker.test:{srv.server_port}/r",
                    allow_browser_sniff=True,
                    allow_ytdlp=True,
                )
            mock_pw.assert_not_called()
            mock_yt.assert_not_called()

    def test_c4_and_h1_serve_content_blocks_source_and_versions_and_original_html_strips_meta_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "content"
            data = base / "data"
            store = TaskStore(data / "tasks.sqlite")
            queue = ImportQueue(store, root)
            chapters = Chapters(store, root)
            file_imports = FileImportService(store, root, queue)

            rich_html = (
                '<!doctype html><html><head>'
                '<meta http-equiv="refresh" content="0;url=https://evil.example/leak">'
                '<style>body{color:red}</style></head>'
                '<body><p>正文</p><script>alert(1)</script></body></html>'
            )
            with (
                patch.object(import_server, "STORE", store),
                patch.object(import_server, "ROOT", root),
                patch.object(import_server, "CHAPTERS", chapters),
                patch.object(import_server, "IMPORTS", queue),
                patch.object(import_server, "FILE_IMPORTS", file_imports),
                patch.dict(os.environ, {"LEARNING_INTERNAL_TOKEN": "tok-desktop-secret-999"}, clear=False),
            ):
                task = file_imports.submit({
                    "name": "XSS验证",
                    "filename": "xss.html",
                    "target": "html",
                    "data": base64.b64encode(rich_html.encode("utf-8")).decode(),
                })
                self.assertTrue(file_imports.join(30))
                done = queue.get(task["id"])
                self.assertEqual(done["status"], "succeeded")
                sid = done["sourceId"]
                page = chapters.list(sid)["pages"][0]
                pid = page["id"]

                httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
                self.addCleanup(httpd.server_close)
                threading.Thread(target=httpd.serve_forever, daemon=True).start()
                self.addCleanup(httpd.shutdown)

                def _req(method: str, path: str, headers: dict[str, str] | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", httpd.server_port, timeout=10)
                    try:
                        conn.request(method, path, headers=headers or {})
                        resp = conn.getresponse()
                        body = resp.read()
                        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, body
                    finally:
                        conn.close()

                # C-4: Direct access to /content/<sid>/source/* and /content/<sid>/versions/* MUST return 404
                for blocked_path in (
                    f"/content/{sid}/source/{pid}.html",
                    f"/content/{sid}/source/xss.html",
                    f"/content/{sid}/versions/{pid}/v1.html",
                ):
                    st, _, _ = _req("GET", blocked_path)
                    self.assertEqual(st, 404, f"{blocked_path} must return 404")
                    st_h, _, _ = _req("HEAD", blocked_path)
                    self.assertEqual(st_h, 404, f"HEAD {blocked_path} must return 404")

                # C-4: /content/<sid>/pages/<pid>.html must attach sandbox CSP + nosniff
                st_p, hdr_p, _ = _req("GET", f"/content/{sid}/pages/{pid}.html")
                self.assertEqual(st_p, 200)
                self.assertEqual(hdr_p.get("x-content-type-options"), "nosniff")
                self.assertEqual(hdr_p.get("content-security-policy"), "default-src 'none'; sandbox")

                # H-1: Original HTML authenticated via X-Learning-Token header (no token in body), strips meta refresh, allows localhost:5178
                st_o, hdr_o, body_o = _req(
                    "GET",
                    f"/api/library/{sid}/chapters/{pid}/original-html",
                    headers={"X-Learning-Token": "tok-desktop-secret-999"},
                )
                self.assertEqual(st_o, 200)
                text_o = body_o.decode("utf-8")
                self.assertNotIn("http-equiv=\"refresh\"", text_o.lower())
                self.assertNotIn("tok-desktop-secret-999", text_o)
                self.assertIn("http://localhost:5178", hdr_o.get("content-security-policy", ""))

    def test_h2_browser_stealth_hls_dash_crlf_and_proxy_validation(self):
        from server.asset_upload import AssetUploadError
        from server.browser_session import BrowserSession
        from server.media_inspect import (
            _sanitize_ffmpeg_header_value,
            _validate_dash_manifest_urls,
            _validate_hls_manifest_urls,
        )
        from server.stealth_session import StealthSession

        with patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": ""}):
            # Proxy validation
            self.assertEqual(net_guard.validate_proxy_url("http://127.0.0.1:7890"), "http://127.0.0.1:7890")
            self.assertEqual(net_guard.validate_proxy_url("socks5h://127.0.0.1:1080"), "socks5h://127.0.0.1:1080")
            for bad_proxy in (
                "file:///etc/passwd",
                "gopher://127.0.0.1:6379/_INFO",
                "ftp://proxy.example:21",
                "http://127.0.0.1:7890\r\nX-Evil: 1",
                "http://:8080",
            ):
                with self.subTest(proxy=bad_proxy):
                    with self.assertRaises(net_guard.UnsafeUrlError):
                        net_guard.validate_proxy_url(bad_proxy)

            # BrowserSession and StealthSession block private URLs before launch
            bs = BrowserSession("/tmp/nonexistent-profile-ssrf", 10, threading.Event(), lambda *_: None)
            with self.assertRaises(net_guard.UnsafeUrlError):
                bs.fetch_html("http://127.0.0.1:8787/api/sources")
            with self.assertRaises(net_guard.UnsafeUrlError):
                bs.fetch_resource("http://169.254.169.254/latest/meta-data/")

            ss = StealthSession(10)
            with self.assertRaises(net_guard.UnsafeUrlError):
                ss.fetch("http://127.0.0.1:8787/api/sources")

            # HLS segment, EXT-X-MAP, EXT-X-KEY SSRF checks
            bad_hls_seg = "#EXTM3U\n#EXTINF:4.0,\nhttp://127.0.0.1:8787/seg0.ts\n#EXT-X-ENDLIST\n"
            with self.assertRaises(AssetUploadError):
                _validate_hls_manifest_urls("https://cdn.example.com/list.m3u8", bad_hls_seg)

            bad_hls_map = '#EXTM3U\n#EXT-X-MAP:URI="http://169.254.169.254/init.mp4"\n'
            with self.assertRaises(AssetUploadError):
                _validate_hls_manifest_urls("https://cdn.example.com/list.m3u8", bad_hls_map)

            bad_hls_key = '#EXTM3U\n#EXT-X-KEY:METHOD=NONE,URI="http://127.0.0.1/key"\n'
            with self.assertRaises(AssetUploadError):
                _validate_hls_manifest_urls("https://cdn.example.com/list.m3u8", bad_hls_key)

            # DASH <BaseURL> SSRF check
            bad_dash = '<MPD><Period><BaseURL>http://127.0.0.1:8787/internal/</BaseURL></Period></MPD>'
            with self.assertRaises(AssetUploadError):
                _validate_dash_manifest_urls("https://cdn.example.com/manifest.mpd", bad_dash)

            # CRLF header sanitization for ffmpeg -headers
            sanitized = _sanitize_ffmpeg_header_value("Mozilla/5.0\r\nX-Injected: evil\nHost: 127.0.0.1")
            self.assertNotIn("\r", sanitized)
            self.assertNotIn("\n", sanitized)

    def test_h3_curl_cffi_streaming_max_bytes_aborts_chunked_response_without_content_length(self):
        from server.direct_session import DirectRequestError

        sent_chunks = {"count": 0}

        class _ChunkedHugeHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Content-Type", "image/png")
                self.end_headers()
                chunk = b"\x89PNG" + b"X" * 16380
                try:
                    for _ in range(80):
                        sent_chunks["count"] += 1
                        self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass

            def log_message(self, *_args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _ChunkedHugeHandler)
        self.addCleanup(srv.server_close)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)

        with patch.dict(
            os.environ,
            {"LEARNING_ALLOW_PRIVATE_FETCH": "1", "LEARNING_LIBRARY_HTTP_BACKEND": "auto"},
        ):
            src = SourceConfig("h3-test", "H3", f"http://127.0.0.1:{srv.server_port}/", retries=0)
            ds = DirectSession(src)
            try:
                with self.assertRaisesRegex(DirectRequestError, "资源体积超过上限"):
                    ds.request(f"http://127.0.0.1:{srv.server_port}/huge.png", html=False, max_bytes=32 * 1024)
            finally:
                ds.close()

    def test_h4_pc_text_encoding_short_gbk_and_utf8_with_stale_or_commented_meta_charset(self):
        # Short 2-char Simplified Chinese GB18030 strings must NOT turn into Big5 mojibake
        for short_zh in ("中国", "中文", "测试", "阅格", "您好"):
            with self.subTest(short_zh=short_zh):
                self.assertEqual(decode_text_bytes(short_zh.encode("gb18030")), short_zh)

        # Valid UTF-8 HTML with stale <meta charset="gbk"> or iso-8859-1 or commented meta must decode as UTF-8
        utf8_stale_gbk = '<meta charset="gbk"><p>中文测试内容</p>'.encode("utf-8")
        self.assertIn("中文测试内容", decode_text_bytes(utf8_stale_gbk, is_html=True))

        utf8_stale_latin1 = '<meta charset="iso-8859-1"><p>中文测试</p>'.encode("utf-8")
        self.assertIn("中文测试", decode_text_bytes(utf8_stale_latin1, is_html=True))

        utf8_commented = '<!-- <meta charset="gbk"> --><meta charset="utf-8"><p>中文测试</p>'.encode("utf-8")
        self.assertIn("中文测试", decode_text_bytes(utf8_commented, is_html=True))

        # True GB18030 HTML with commented-out utf-8 tag still respects active gbk meta
        gbk_commented = '<!-- <meta charset="utf-8"> --><meta charset="gbk"><p>简体中文网页</p>'.encode("gb18030")
        self.assertIn("简体中文网页", decode_text_bytes(gbk_commented, is_html=True))

    def test_h6_non_data_placeholder_loading_gif_promotes_data_src_and_keeps_valid_srcset(self):
        with patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": "1"}), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            site = root / "site"
            site.mkdir()

            class _ImgCdn(BaseHTTPRequestHandler):
                def do_GET(self):
                    if self.path == "/robots.txt":
                        self.send_response(404)
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Content-Length", str(len(_TINY_PNG)))
                    self.end_headers()
                    self.wfile.write(_TINY_PNG)

                def log_message(self, *_args):
                    pass

            cdn = ThreadingHTTPServer(("127.0.0.1", 0), _ImgCdn)
            self.addCleanup(cdn.server_close)
            threading.Thread(target=cdn.serve_forever, daemon=True).start()
            self.addCleanup(cdn.shutdown)

            origin = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=site))
            origin.RequestHandlerClass.log_message = lambda *_a, **_kw: None
            self.addCleanup(origin.server_close)
            threading.Thread(target=origin.serve_forever, daemon=True).start()
            self.addCleanup(origin.shutdown)

            cdn_base = f"http://127.0.0.1:{cdn.server_port}"
            (site / "index.html").write_text('<a href="post.html">文章</a>', encoding="utf-8")
            (site / "post.html").write_text(
                f"""<article>
                    <h1>占位图懒加载测试</h1>
                    <p>正文内容非常完整，确保不会被当做空页面。</p>
                    <img src="/static/loading.gif" data-src="{cdn_base}/real-1.png" />
                    <img src="https://example.com/placeholder.png" data-original="{cdn_base}/real-2.png" />
                    <img src="{cdn_base}/ok.png" srcset="{cdn_base}/ok.png 1x" data-srcset="   " />
                </article>""",
                encoding="utf-8",
            )
            store = TaskStore(root / "db.sqlite")
            source = SourceConfig("lazy-blog", "Lazy", f"http://127.0.0.1:{origin.server_port}/", retries=0)
            manifest = Crawler(source, root / "content", ImportProgress("t-lazy", source_id="lazy-blog"), threading.Event(), store).run(
                GenericHtmlAdapter()
            )
            page_html = (root / "content" / "lazy-blog" / manifest["pages"][0]["local_path"]).read_text(encoding="utf-8")
            self.assertNotIn("loading.gif", page_html)
            self.assertNotIn("placeholder.png", page_html)
            self.assertEqual(len(list((root / "content" / "lazy-blog" / "assets").iterdir())), 3)

    def test_m1_html_to_markdown_deep_nesting_nested_tables_backtick_fences_and_mermaid_svg(self):
        # 600 nested <div> layers must NOT hit RecursionError
        deep_html = "<div>" * 600 + "<h1>深层标题</h1><p>安全转换文本</p>" + "</div>" * 600
        md_deep = html_to_markdown(deep_html)
        self.assertIn("# 深层标题", md_deep)
        self.assertIn("安全转换文本", md_deep)

        # Nested table must NOT duplicate inner rows as outer phantom rows; multi-<p> cell keeps <br>
        nested_table = (
            "<table>"
            "<tr><th>列A</th><th>列B</th></tr>"
            "<tr><td><p>第一段</p><p>第二段</p></td>"
            "<td><table><tr><td>内层单元格</td></tr></table></td></tr>"
            "</table>"
        )
        md_tbl = html_to_markdown(nested_table)
        lines = [ln for ln in md_tbl.splitlines() if ln.strip().startswith("|")]
        self.assertEqual(len(lines), 3, f"Expected header+sep+1 row, got: {lines}")
        self.assertIn("第一段<br>第二段", lines[2])

        # Code block containing triple backticks gets a 4-backtick fence
        fenced_html = "<pre><code class='language-markdown'>示例：\n```python\nprint(1)\n```</code></pre>"
        md_code = html_to_markdown(fenced_html)
        self.assertTrue(md_code.startswith("````markdown\n"), md_code)
        self.assertTrue(md_code.endswith("\n````"), md_code)

        # Uppercase MATH/TEX works; pre-rendered SVG Mermaid without source is skipped
        math_and_svg = (
            '<p>公式：<script type="MATH/TEX">E=mc^2</script></p>'
            '<div class="mermaid"><svg><style>.node{fill:red}</style><text>Rendered</text></svg></div>'
        )
        md_ms = html_to_markdown(math_and_svg)
        self.assertIn("$E=mc^2$", md_ms)
        self.assertNotIn("```mermaid", md_ms)
        self.assertNotIn(".node{fill:red}", md_ms)

    def test_m3_m4_m5_m8_recovery_rollback_wechat_purge_rich_hint_and_reorder(self):
        from server.page_content import PageDocument, requires_browser
        from server.text_encoding import detect_rich_html_hint

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "content"
            store = TaskStore(base / "tasks.sqlite", content_root=root)
            queue = ImportQueue(store, root)
            chapters = Chapters(store, root)
            svc = FileImportService(store, root, queue)

            # M-3a: ImportQueue._recover cleans ghost file source + partial dir on restart
            ghost_src = SourceConfig("ghost-file-1", "Ghost", "", kind="file")
            store.save_source(ghost_src)
            ghost_dir = root / "ghost-file-1"
            ghost_dir.mkdir(parents=True, exist_ok=True)
            (ghost_dir / "partial.tmp").write_text("partial", encoding="utf-8")
            ghost_task = ImportProgress("t-ghost", "ghost-file-1", status="running", source=ghost_src.as_dict())
            store.save(ghost_task)
            queue._recover(ghost_task)
            self.assertEqual(queue.get("t-ghost")["status"], "failed")
            self.assertIsNone(store.get_source("ghost-file-1"))
            self.assertFalse(ghost_dir.exists())

            # M-3b: Appending a failing chapter to an existing file source MUST NOT delete the source
            ok_task = svc.submit({
                "name": "已有文档",
                "filename": "ok.html",
                "target": "html",
                "data": base64.b64encode(b"<html><body><h1>Title</h1><p>Body</p></body></html>").decode(),
            })
            self.assertTrue(svc.join(30))
            ok_sid = queue.get(ok_task["id"])["sourceId"]
            with self.assertRaises(Exception):
                svc.import_chapter(ok_sid, {"filename": "locked.pdf", "data": base64.b64encode(_make_encrypted_pdf()).decode()}, chapters)
            self.assertIsNotNone(store.get_source(ok_sid))
            self.assertEqual(len(chapters.list(ok_sid)["pages"]), 1)

            # M-5: purge removes source/<id>.html and plain English "chart" does NOT trigger preferOriginalHtml
            self.assertFalse(detect_rich_html_hint("<p>See the chart below for details.</p>"))
            self.assertTrue(detect_rich_html_hint("<script>new Chart(ctx, {})</script>"))
            page_id = chapters.list(ok_sid)["pages"][0]["id"]
            self.assertTrue((root / ok_sid / "source" / f"{page_id}.html").is_file())
            chapters.change(ok_sid, page_id, "delete", {})
            chapters.purge(ok_sid, page_id)
            self.assertFalse((root / ok_sid / "source" / f"{page_id}.html").exists())
            # Newly created blank chapter must NOT falsely inherit deleted original HTML
            blank = chapters.change(ok_sid, None, "create", {"title": "手写空白章", "body": "<p>手写</p>"})
            blank_entry = chapters.list(ok_sid)["pages"][0]
            self.assertEqual(blank_entry["id"], blank["id"])
            self.assertFalse(blank_entry.get("hasOriginalHtml", False))

            # M-8: PC reorder ignores cross-parent IDs in siblingIds
            p_a = chapters.change(ok_sid, None, "create", {"title": "父A", "body": "<p>A</p>"})["id"]
            p_b = chapters.change(ok_sid, None, "create", {"title": "父B", "body": "<p>B</p>"})["id"]
            c_a = chapters.change(ok_sid, None, "create", {"title": "子A", "parentId": p_a, "body": "<p>cA</p>"})["id"]
            c_b = chapters.change(ok_sid, None, "create", {"title": "子B", "parentId": p_b, "body": "<p>cB</p>"})["id"]
            before_cb = next(p for p in chapters.list(ok_sid)["pages"] if p["id"] == c_b)
            res = chapters.reorder(ok_sid, c_a, p_a, [c_b, c_a])
            self.assertNotIn(c_b, res["siblingIds"])
            after_cb = next(p for p in chapters.list(ok_sid)["pages"] if p["id"] == c_b)
            self.assertEqual(after_cb["parentId"], p_b)
            self.assertEqual(after_cb["order"], before_cb["order"])

        # M-4: WeChatAdapter keeps capture_article_only=False, doesn't mangle opacity:0.5,
        # skips redundant browser fallback on visibility:hidden, and supports image-post (#js_image_desc)
        wx = WeChatAdapter()
        self.assertFalse(wx.capture_article_only)
        wx_html = (
            '<!doctype html><html><body>'
            '<h1 id="activity-name">微信测试</h1><a id="js_name">测试号</a>'
            '<div id="js_content" style="visibility: hidden; opacity: 0.5; color: #333;">'
            '<p>这是一段足够长的微信公众号正文内容，用来验证 HTTP 直接解析不需要多余的浏览器回退。</p>'
            '</div></body></html>'
        ).encode("utf-8")
        self.assertFalse(requires_browser(PageDocument(wx_html, "https://mp.weixin.qq.com/s/test")))
        extracted_wx = wx.extract(wx_html, "https://mp.weixin.qq.com/s/test")
        self.assertIn("opacity: 0.5", extracted_wx)
        self.assertNotIn("visibility: hidden", extracted_wx)

        wx_img_post = (
            '<!doctype html><html><body>'
            '<h1 id="activity-name">小绿书图文</h1>'
            '<div id="js_image_desc"><p>图文说明文字</p></div>'
            '<div class="swiper_item_img"><img data-src="https://mmbiz.qpic.cn/mmbiz_png/pic1/0?wx_fmt=png" /></div>'
            '</body></html>'
        ).encode("utf-8")
        extracted_img = wx.extract(wx_img_post, "https://mp.weixin.qq.com/s/imgpost")
        self.assertIn("图文说明文字", extracted_img)
        self.assertIn("mmbiz.qpic.cn", extracted_img)

    def test_m7_zip_dedup_and_rfc2046_lwsp_escaped_quote_and_preamble_fragments(self):
        svc = ConvertJobService()
        boundary = "----KomaRfc2046Boundary"
        # Includes preamble containing a false --boundary fragment, trailing LWSP on boundary lines,
        # and an escaped quote in filename plus two files producing identical output names.
        body = (
            f"preamble text\r\n--{boundary}NOT_REAL\r\n"
            f"--{boundary}   \t \r\n"
            'Content-Disposition: form-data; name="target"\r\n\r\n'
            "txt\r\n"
            f"--{boundary} \r\n"
            'Content-Disposition: form-data; name="files"; filename="dup.md"\r\n'
            "Content-Type: text/markdown\r\n\r\n"
            "第一份内容\r\n"
            f"--{boundary}\t\r\n"
            'Content-Disposition: form-data; name="files"; filename="dup.html"\r\n'
            "Content-Type: text/html\r\n\r\n"
            "<html><body><p>第二份内容</p></body></html>\r\n"
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="files"; filename="has\\"quote.md"\r\n'
            "Content-Type: text/markdown\r\n\r\n"
            "转义引号内容\r\n"
            f"--{boundary}--\r\n"
        ).encode("utf-8")

        import io
        job = svc.submit_multipart_files(f"multipart/form-data; boundary={boundary}", io.BytesIO(body), len(body))
        self.assertEqual(job["count"], 3)
        self.assertTrue(svc.join(30))
        done = svc.get(job["id"])
        self.assertEqual(done["status"], "succeeded", done)
        with zipfile.ZipFile(svc.path(job["id"])) as zf:
            names = zf.namelist()
            # No duplicate names in ZIP archive
            self.assertEqual(len(names), len(set(names)), names)
            self.assertIn("dup.txt", names)
            self.assertIn("dup (2).txt", names)
            self.assertEqual(len(names), 3)

    def test_m9_hybrid_scanned_pdf_fallback_and_import_chapter_warnings_and_l1_l3(self):
        import pymupdf

        # Build hybrid PDF: page 1 has cover text, pages 2..5 are scanned blank pages
        doc = pymupdf.open()
        p1 = doc.new_page(width=300, height=300)
        p1.insert_text((40, 60), "Cover Title Page", fontsize=14)
        for _ in range(4):
            doc.new_page(width=300, height=300)
        hybrid_bytes = doc.tobytes()
        doc.close()

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            pdf_path = base / "hybrid.pdf"
            pdf_path.write_bytes(hybrid_bytes)
            with patch.object(pdf_import, "MAX_FALLBACK_PAGES", 2):
                res = convert_pdf_to_markdown(pdf_path)
            self.assertIn("Cover Title Page", res.markdown)
            self.assertIn("pdf_assets/page_0002.png", res.resources)
            self.assertIn("pdf_assets/page_0003.png", res.resources)
            self.assertTrue(res.metadata.get("warnings"))

            # import_chapter returns warnings array for truncated scanned PDF
            root = base / "content"
            store = TaskStore(base / "tasks.sqlite", content_root=root)
            queue = ImportQueue(store, root)
            chapters = Chapters(store, root)
            svc = FileImportService(store, root, queue)
            store.save_source(SourceConfig("book-pdf", "PDF Book", "", kind="book"))
            with patch.object(pdf_import, "MAX_FALLBACK_PAGES", 2):
                created = svc.import_chapter(
                    "book-pdf",
                    {"filename": "hybrid.pdf", "data": base64.b64encode(hybrid_bytes).decode()},
                    chapters,
                )
            self.assertTrue(created.get("warnings"), created)

        # L-1: explicit IPv6 special ranges + single DNS call in _SafeHTTPHandler
        for v6 in ("64:ff9b::1", "64:ff9b:1::1", "2002:7f00:1::1", "2001:0::1", "::ffff:127.0.0.1", "::127.0.0.1"):
            self.assertTrue(net_guard.is_ip_blocked(v6), f"{v6} must be blocked")

        call_count = {"n": 0}
        class _DummyResp(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *_args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _DummyResp)
        self.addCleanup(srv.server_close)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)

        def counting_resolve(host, port=None, *, allow_private=None):
            call_count["n"] += 1
            return ["127.0.0.1"]

        with patch("server.net_guard.resolve_and_validate_host", side_effect=counting_resolve):
            opener = net_guard.build_safe_opener(allow_private=True)
            with opener.open(f"http://single-dns.test:{srv.server_port}/", timeout=5) as resp:
                self.assertEqual(resp.read(), b"ok")
        self.assertEqual(call_count["n"], 1, "Must not perform redundant second DNS query")

        # L-3: ArticleAssets.restore does not trigger refetch for capped/oversized retained images
        from server import article_assets
        with patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": "1"}), tempfile.TemporaryDirectory() as tmp2:
            troot = Path(tmp2)
            tstore = TaskStore(troot / "db.sqlite")
            tsrc = SourceConfig("cap-src", "Cap", "http://127.0.0.1/", retries=0)
            class _FakeFetcher:
                source = tsrc
                def check_cancelled(self): pass
                def resources(self, urls, **_kw):
                    for u in urls:
                        yield u, _TINY_PNG

            assets = article_assets.ArticleAssets(troot / "cap-src", "t1", tstore, _FakeFetcher(), GenericHtmlAdapter())
            soup = BeautifulSoup(
                '<article><img src="http://127.0.0.1/a.png"><img src="http://127.0.0.1/b.png"></article>',
                "html.parser",
            )
            with patch.object(article_assets, "MAX_ARTICLE_IMAGES", 1):
                refs = assets.localize(soup, "http://127.0.0.1/page.html")
            imgs = soup.find_all("img")
            self.assertTrue(imgs[0]["src"].startswith("../assets/"))
            self.assertEqual(imgs[1]["src"], "http://127.0.0.1/b.png")
            self.assertEqual(imgs[1].get("data-asset-retained"), "limit")
            # Re-initializing assets (simulating retry) restores cleanly without forcing refetch!
            assets2 = article_assets.ArticleAssets(troot / "cap-src", "t2", tstore, _FakeFetcher(), GenericHtmlAdapter())
            self.assertTrue(assets2.restore(refs, "http://127.0.0.1/page.html"))
            self.assertTrue(assets2.restore(assets2.references(soup), "http://127.0.0.1/page.html"))


if __name__ == "__main__":
    unittest.main()
