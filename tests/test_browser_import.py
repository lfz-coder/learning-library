import os
import os as _os
_os.environ.setdefault("LEARNING_LIBRARY_STEALTH", "off")
import tempfile
import threading
import time
import unittest
from collections import Counter
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from bs4 import BeautifulSoup

from server.adapters import GenericHtmlAdapter, adapter_for
from server.browser_session import BrowserSession, BrowserSessionError
from server.crawler import Crawler
from server.fetching import PageFetcher, browser_for
from server.import_queue import ImportQueue
from server.live_preview import live_preview
from server.models import ImportProgress, SourceConfig
from server.page_content import PageAccessError, PageDocument, looks_like_access_challenge, validate_article
from server.task_store import TaskStore


class BrowserConfigTests(unittest.TestCase):
    def test_profile_is_private_and_authored_settings_apply_on_first_run(self):
        source = SourceConfig("book", "Book", "https://example.com", importMode="browser",
                              timeout=1, retries=-1, pageConcurrency=200, browserProfile=None)
        self.assertEqual((source.timeout, source.retries, source.pageConcurrency), (3, 0, 16))
        data = Path("/private/library-data")
        session = browser_for(source, data, threading.Event(), lambda *_: None)
        self.assertEqual(session.profile, (data / "browser-profiles/book").resolve())
        with self.assertRaisesRegex(BrowserSessionError, "私有目录"):
            browser_for(replace(source, browserProfile="public/browser-profiles/book"),
                        data, threading.Event(), lambda *_: None)

    def test_source_config_rejects_unknown_import_mode(self):
        with self.assertRaises(ValueError):
            SourceConfig("bad", "Bad", "https://example.com", importMode="unknown")

    def test_unavailable_dependency_errors_are_actionable_and_can_recover(self):
        with patch("server.browser_session.sync_playwright", None):
            self.assertIn("pip install", BrowserSession.dependency_error())
        with (
            patch.object(BrowserSession, "_executable", None),
            patch.object(BrowserSession, "_channel", None),
            patch.object(BrowserSession, "_find_system_chrome", return_value=None),
            patch("server.browser_session.sync_playwright") as driver,
        ):
            browser = driver.return_value.__enter__.return_value.chromium
            browser.executable_path = "/missing/chromium"
            self.assertIn("playwright install chromium", BrowserSession.dependency_error())
            import sys
            browser.executable_path = sys.executable
            self.assertIsNone(BrowserSession.dependency_error())
            self.assertIsNone(BrowserSession.dependency_error())
            self.assertEqual(driver.call_count, 2)

    def test_prefers_system_chrome_channel_when_installed(self):
        import sys
        chrome = Path(sys.executable)
        with (
            patch.object(BrowserSession, "_executable", None),
            patch.object(BrowserSession, "_channel", None),
            patch.object(BrowserSession, "_find_system_chrome", return_value=chrome),
            patch("server.browser_session.sync_playwright") as driver,
        ):
            self.assertIsNone(BrowserSession.dependency_error())
            self.assertEqual(BrowserSession._channel, "chrome")
            self.assertEqual(BrowserSession._executable, chrome)
            driver.assert_not_called()

    def test_direct_session_uses_browser_headers_and_supports_both_backends(self):
        import os
        from server.direct_session import DirectSession
        seen_headers: list[dict[str, str]] = []

        class HeaderHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                seen_headers.append({k.lower(): v for k, v in self.headers.items()})
                body = "<html><head><title>Hi</title></head><body><p>测试内容</p></body></html>".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), HeaderHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/article"
            source = SourceConfig("hdr", "HeaderTest", url, timeout=5)
            for backend in ("auto", "aiohttp"):
                with patch.dict(os.environ, {"LEARNING_LIBRARY_HTTP_BACKEND": backend, "LEARNING_ALLOW_PRIVATE_FETCH": "1"}):
                    session = DirectSession(source)
                    try:
                        doc = session.request(url, html=True)
                        self.assertIn("测试内容", doc.html.decode("utf-8"))
                    finally:
                        session.close()
            self.assertEqual(len(seen_headers), 2)
            for headers in seen_headers:
                self.assertIn("Chrome/", headers.get("user-agent", ""))
                self.assertIn("zh-CN", headers.get("accept-language", ""))
        finally:
            server.shutdown()
            server.server_close()

    def test_direct_detection_ignores_hidden_widgets_and_tutorials(self):
        html = """<article><h1>Login tutorial</h1><p>如何使用验证码 captcha</p>
            <pre>please log in</pre><script>let captcha = true</script>
            <div hidden><input type=password></div></article>"""
        self.assertFalse(looks_like_access_challenge(html.encode(), "https://example.org/login-guide"))
        for text in ("请先登录", "安全验证", "Verify you are human", '<form><input type="password"></form>'):
            self.assertTrue(looks_like_access_challenge(f"<body>{text}</body>".encode()), text)

    def test_gateway_rejections_and_read_prompts_are_distinct_from_tutorials(self):
        for markup in (
            "<title>403 Forbidden</title><main><h1>403 Forbidden</h1>WAF</main>",
            "<h1>403 Forbidden</h1><p>You don't have permission to access this resource.</p>",
            "<title>404 Not Found</title><p>The requested URL was not found on this server.</p>",
            "<h1>Access Denied</h1><p>Cloudflare</p>",
            "<article>摘要</article><button>请登录后继续浏览剩余内容</button>",
            "<article>摘要</article><dialog open>请登录后阅读</dialog>",
        ):
            with self.subTest(markup=markup):
                self.assertTrue(looks_like_access_challenge(markup.encode()))
        guide = "<article><h1>403 Forbidden</h1><p>用 nginx 配置访问权限</p></article>"
        self.assertFalse(looks_like_access_challenge(guide.encode()))

    def test_long_teasers_are_checked_outside_the_article_and_examples_are_ignored(self):
        article = "<article><p>" + "文章摘要。" * 150 + "</p></article>"
        for action in ("登录后阅读全文", "请登录后继续阅读", "Sign in to continue reading", "<span>登录</span>后查看全文",
                       "登录后展开剩余 80% 内容", "请先登录后查看完整文章", "登录后查看剩余正文",
                       "请登录，以查看此文章", "登\u200b录后查看全文"):
            with self.subTest(action=action):
                self.assertTrue(looks_like_access_challenge((article + f"<button>{action}</button>").encode()))
        for tag in ("pre", "code", "aside", "blockquote"):
            sample = f"<article><{tag}>登录后阅读全文</{tag}><p>完整教程</p></article>"
            self.assertFalse(looks_like_access_challenge(sample.encode()), tag)
        self.assertFalse(looks_like_access_challenge((article + "<button hidden>登录后阅读全文</button>").encode()))
        self.assertTrue(looks_like_access_challenge(b'<div id="app"><main><h1>Title</h1></main></div>'))

    def test_decoded_and_split_access_prompts_outside_a_long_article(self):
        article = "<article><p>" + "正常段落。" * 100 + "</p></article>"
        prompts = ("Sign <span>in to continue reading</span>", "&#30331;&#24405;后阅读全文",
                   "Subscribe <b>to continue reading</b>", "<b>登</b><span>录</span>后查看全文",
                   "登录后可阅读剩余 80% 的内容", "请登录后继续阅读本文")
        for prompt in prompts:
            with self.subTest(prompt=prompt):
                self.assertTrue(looks_like_access_challenge((article + f"<button>{prompt}</button>").encode()))
                self.assertFalse(looks_like_access_challenge((article + f"<pre>{prompt}</pre>").encode()))
        gbk = '<meta charset="gbk">' + article + '<button>登录后阅读全文</button>'
        self.assertTrue(looks_like_access_challenge(gbk.encode("gbk")))
        closed = article + '<dialog><form><input type=password></form>登录后阅读全文</dialog>'
        self.assertFalse(looks_like_access_challenge(closed.encode()))

    def test_split_loading_text_and_access_checks_are_not_articles(self):
        for text in ("<b>正在</b>加载正文…", "请稍候...", "重新检查阅读权限", "Please <em>wait</em>…",
                     "正在加载中…", "正文正在加载中", "正\u200b在加载"):
            html = f"<article><h1>标题</h1><div>{text}</div></article>"
            with self.subTest(text=text):
                self.assertTrue(looks_like_access_challenge(html.encode()))
                with self.assertRaisesRegex(PageAccessError, "正文为空"):
                    validate_article(html, "https://example.org/post")
        tutorial = "<pre>" + "<span>登录后阅读全文</span>" * 1000 + "</pre>"
        self.assertFalse(looks_like_access_challenge(tutorial.encode()))
        self.assertTrue(looks_like_access_challenge((tutorial + "<button>登录后阅读全文</button>").encode()))

    def test_adapter_selector_skips_empty_sibling_but_never_publishes_outer_layout(self):
        url = "https://blog.csdn.net/author/article/details/12"
        adapter = adapter_for(url)
        template = '<article>外层工具栏<div id="content_views">加载中…</div></article>'
        with self.assertRaisesRegex(PageAccessError, "正文为空"):
            adapter.extract_document(PageDocument(template.encode(), url))
        filled = template + '<div id="article_content"><p>实际正文</p></div>'
        self.assertEqual(adapter.extract_document(PageDocument(filled.encode(), url)).text, "实际正文")

    def test_full_text_restrictions_are_checked_before_extracting_the_article(self):
        article = '<article><div id="content_views"><p>' + '文章摘要。' * 120 + '</p></div></article>'
        for gate in ('<div class="hide-article-box simple-vip-paywall">最低0.47元/天 解锁文章</div>',
                     '<div class="hide-article-box"><a class="vip-mask">会员专享</a></div>',
                     '<section data-testid="paywall">Members only</section>',
                     '<div>Subscribe to continue reading</div>', '<div>开通 VIP 后查看全文</div>'):
            self.assertTrue(looks_like_access_challenge((article + gate).encode()), gate)
        for gate in ('<div class="simple-vip-paywall" hidden>解锁文章</div>',
                     '<aside><div class="paywall">订阅后阅读全文</div></aside>',
                     '<pre><span class="paywall">Subscribe to continue reading</span></pre>',
                     '<script>var isVipArticle = true</script>'):
            self.assertFalse(looks_like_access_challenge((article + gate).encode()), gate)

    def test_split_read_gates_and_sidebar_content_do_not_confuse_article_detection(self):
        article = "<article><h1>标题</h1><p>" + "示例段落。" * 90 + "</p></article>"
        for gate in ('<div><span>登录</span>后可继续阅读全文</div>', '<dialog open>Sign in</dialog>',
                     '<div role="dialog">登录</div>'):
            self.assertTrue(looks_like_access_challenge((article + gate).encode()), gate)
        examples = '<article><pre><input type="password"></pre><p>教程</p></article>'
        self.assertFalse(looks_like_access_challenge(examples.encode()))
        sidebar = '<aside><div class="markdown-body">推荐内容</div></aside>'
        doc = PageDocument((sidebar + article).encode(), "")
        self.assertEqual(doc.root.name, "article")
        for extra in (sidebar, '<footer>页脚</footer>', '<div class="comments">回复</div>',
                      '<button>复制</button>', '<div role="toolbar">分享</div><p>加载中…</p>',
                      '<header><img src="/logo.png"></header>'):
            with self.subTest(extra=extra), self.assertRaises(PageAccessError):
                validate_article("<main><h1>标题</h1>" + extra + "</main>", "")

    def test_access_checks_distinguish_readable_articles_from_login_and_loading_pages(self):
        html = '<aside><form><input type="password"></form></aside><article><p>可直接阅读</p></article>'
        self.assertFalse(looks_like_access_challenge(html.encode()))
        modal = '<dialog open><input type="password"></dialog><article><p>需要登录</p></article>'
        self.assertTrue(looks_like_access_challenge(modal.encode()))
        self.assertTrue(looks_like_access_challenge(b'<main><p>Continue via SMS</p></main>',
                                                    'https://example.org/signin?next=post'))
        self.assertTrue(looks_like_access_challenge(b'<article aria-busy="true"><p>stub</p></article>'))
        self.assertTrue(looks_like_access_challenge('<main>正在加载正文…</main>'.encode()))
        for empty in ('<h1>标题</h1><div hidden>模板</div>', '<p style="visibility: hidden">模板</p>',
                      '<p>加载中...</p>', '<h1>标题</h1><img hidden src="/logo.png">',
                      '<h1>标题</h1><p>\u200b\ufeff\u200d</p>'):
            with self.subTest(empty=empty), self.assertRaises(PageAccessError):
                validate_article(empty, "https://example.org/post")

    def test_custom_byte_adapter_keeps_its_extraction_contract(self):
        class Plugin(GenericHtmlAdapter):
            def discover(self, html, url):
                return [html.decode(), url]

            def extract(self, html, url):
                return "<p>" + html.decode().upper() + "</p>"

        document = PageDocument(b"plugin", "https://example.org/post")
        self.assertEqual(Plugin().extract_document(document).text, "PLUGIN")
        self.assertEqual(Plugin().discover_document(document, None), ["plugin", document.url])

    def test_dialog_loading_and_selector_priority(self):
        article = "<article><p>" + "完整段落" * 40 + "</p></article>"
        for html in (article + '<dialog open>请登录后阅读</dialog>',
                     '<main><p>内容加载中…</p></main>',
                     '<main><div class="geetest_panel">请拖动滑块</div></main>'):
            self.assertTrue(looks_like_access_challenge(html.encode()))
        self.assertFalse(looks_like_access_challenge((article + '<div role="dialog" hidden>请先登录</div>').encode()))
        html = '<main>导航<div class="document"><div class="body"><p>文档</p></div></div></main>'
        self.assertEqual(PageDocument(html.encode(), "").root.get_text(), "文档")

    def test_external_verification_and_empty_article_templates(self):
        article = '<article><h1>标题</h1><p>尚未验证的摘要</p></article>'
        challenge = '<div class="geetest_panel">请完成验证</div>'
        self.assertTrue(looks_like_access_challenge((article + challenge).encode()))
        for wrapper in ("<aside>{}</aside>", "<pre>{}</pre>", "<div hidden>{}</div>"):
            self.assertFalse(looks_like_access_challenge((article + wrapper.format(challenge)).encode()))
        templates = '<main><article><h1>模板</h1></article>' + article + '</main>'
        doc = PageDocument(templates.encode(), "https://example.org/templates")
        self.assertIn("摘要", GenericHtmlAdapter().extract_document(doc).text)

    def test_passwordless_login_and_spa_challenge_do_not_become_chapters(self):
        for url, markup in (
            ("/access", "<title>登录</title><main><h1>账号登录</h1><form>获取短信验证码</form>"
                        "<a href='/register'>立即注册</a></main>"),
            ("/#/login?next=docs", "<main>Continue using your phone</main>"),
            ("/auth", "<main><h1>Sign in</h1><form><input type=email></form><a>Register</a></main>"),
            ("/access", "<title>用户登录 - 站点</title><main><h1>请先登录</h1><p>欢迎使用本站</p>"
                        "<form><input type=email></form></main>"),
            ("/access", "<main><h1>登录</h1><p>使用微信扫码继续</p></main>"),
            ("/access", "<main><h1>Welcome back</h1><p>Sign in with Google</p></main>"),
            ("/access", "<main><h1>安全验证</h1><p>请按提示操作</p></main>"),
            ("/access", "<main><h1>Just a moment...</h1><p>" + "Checking connection. " * 10 + "</p></main>"),
            ("/access", "<main><h1>安全验证</h1><p>" + "请稍后，正在验证。" * 25 + "</p></main>"),
            ("/access", "<article>摘要</article><dialog open><button>关闭</button>请先登录</dialog>"),
        ):
            with self.subTest(url=url):
                self.assertTrue(looks_like_access_challenge(markup.encode(), "https://example.org" + url))
        for url, markup in (
            ("/guide#login", "<article><h1>Login tutorial</h1><p>Short example</p></article>"),
            ("/guide", "<article><h1>登录</h1><p>介绍用户认证流程</p></article>"),
        ):
            self.assertFalse(looks_like_access_challenge(markup.encode(), "https://example.org" + url))

    def test_empty_high_priority_template_does_not_hide_a_sibling_article(self):
        html = ('<main><article><div class="entry-content"></div></article>'
                '<article><h1>独立文章</h1><p>真正的文章</p></article></main>')
        document = PageDocument(html.encode(), "https://example.org/post")
        self.assertIn("真正的文章", GenericHtmlAdapter().extract_document(document).text)
        loading = '<main>导航区域<article><div class="entry-content">加载中…</div></article></main>'
        self.assertTrue(looks_like_access_challenge(loading.encode()))

    def test_browser_start_is_cancellable_and_releases_the_profile(self):
        import asyncio

        event = threading.Event()
        async def slow_launch():
            event.set()
            await asyncio.sleep(20)

        with tempfile.TemporaryDirectory() as directory:
            browser = BrowserSession(directory, 20, event, MagicMock())
            with patch.object(browser, "dependency_error", return_value=None), patch.object(browser, "_start", slow_launch):
                start = time.monotonic()
                with self.assertRaisesRegex(BrowserSessionError, "取消"):
                    browser.fetch_html("https://example.org")
                self.assertLess(time.monotonic() - start, 2)
                self.assertNotIn(browser.profile, BrowserSession._profiles)

    def test_profile_contention_and_launch_failure_release_the_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            first = BrowserSession(directory, 3, threading.Event(), MagicMock())
            second = BrowserSession(directory, 3, threading.Event(), MagicMock(), interactive=False)
            first._acquire_profile()
            try:
                with self.assertRaisesRegex(BrowserSessionError, "正在使用"):
                    second._acquire_profile()
            finally:
                first.close()
            with patch.object(BrowserSession, "dependency_error", return_value=None), patch("server.browser_session.async_playwright") as driver:
                playwright = MagicMock()
                driver.return_value.start = AsyncMock(return_value=playwright)
                playwright.stop = AsyncMock()
                playwright.chromium.launch_persistent_context = AsyncMock(side_effect=RuntimeError("busy"))
                with self.assertRaisesRegex(BrowserSessionError, "会话目录"):
                    second.fetch_html("https://example.org")
                playwright.stop.assert_awaited_once()
            self.assertNotIn(first.profile, BrowserSession._profiles)


class FixtureSite(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.hits[self.path] += 1
        logged_in = "session=active" in self.headers.get("Cookie", "")
        status, kind = 200, "text/html; charset=utf-8"
        if self.path == "/robots.txt":
            kind, body = "text/plain", "User-agent: *\nAllow: /"
        elif self.path == "/catalog":
            if "HeadlessChrome" not in self.headers.get("User-Agent", ""):
                status, body = 521, "<script></script>"
            elif not logged_in:
                self.send_response(302)
                self.send_header("Location", "/login")
                self.end_headers()
                return
            else:
                body = '<main><a href="/course/login-guide">浏览器教程</a></main>'
        elif self.path == "/login":
            body = """<form>请先登录<input type=password></form>
                <script>setTimeout(() => {
                    document.cookie='session=active; path=/; max-age=120';
                    location.replace('/account')
                }, 550)</script>"""
        elif self.path == "/account":
            body = "<main><h1>个人中心</h1><p>登录成功，管理个人资料</p></main>"
        elif self.path == "/delayed-landing":
            if logged_in:
                body = "<article><p>验证后返回的原文</p></article>"
            else:
                body = """<form>登录<input type=password></form>
                    <script>
                    setTimeout(() => document.body.innerHTML = '<main aria-busy="true">正在跳转</main>', 200)
                    setTimeout(async () => {
                        await fetch('/finish-verification')
                        location.replace('/account')
                    }, 700)
                    </script>"""
        elif self.path == "/popup-auth":
            if logged_in:
                body = "<article><p>授权后正文</p></article>"
            else:
                body = """<main><p>文章摘要</p></main><dialog open>请登录后阅读</dialog>
                <script>setTimeout(() => window.open('/popup-finish'), 400)</script>"""
        elif self.path == "/popup-finish":
            body = """<script>
                document.cookie='session=active; path=/; max-age=120';
                setTimeout(() => window.close(), 200);
            </script>"""
        elif self.path == "/dismiss-dialog":
            body = """<article><p>只有摘要</p></article><dialog open>请登录后阅读</dialog>
                <script>setTimeout(() => document.querySelector('dialog').remove(), 450)</script>"""
        elif self.path == "/tab-auth":
            if logged_in:
                body = '<article><p>新标签页登录后的正文</p></article>'
            else:
                body = """<dialog open>请登录后阅读<input type=email autofocus></dialog>
                <script>setTimeout(() => window.open('/tab-finish', '_blank', 'noopener'), 450)</script>"""
        elif self.path == "/tab-finish":
            body = """<main>已登录</main><script>
                document.cookie='session=active; path=/; max-age=120'
            </script>"""
        elif self.path == "/storage-auth":
            body = """<article>预览</article><dialog open>请先登录</dialog>
                <script>
                if (localStorage.getItem('authorized')) {
                    document.body.innerHTML = '<article>跨标签页授权成功</article>'
                } else {
                    setTimeout(() => window.open('/storage-finish', '_blank', 'noopener'), 500)
                }
                </script>"""
        elif self.path == "/storage-finish":
            body = """<main>已登录</main><script>
                setTimeout(() => localStorage.setItem('authorized', 'yes'), 200)
                </script>"""
        elif self.path == "/same-tab":
            if logged_in:
                body = "<article><p>原标签验证后的全文</p></article>"
            else:
                body = """<main><div class="captcha">安全验证</div></main>
                    <script>setTimeout(() => fetch('/finish-verification'), 450)</script>"""
        elif self.path == "/finish-verification":
            self.send_response(204)
            self.send_header("Set-Cookie", "session=active; path=/; HttpOnly; Max-Age=120")
            self.end_headers()
            return
        elif self.path == "/two-gates":
            body = """<article><p>仍是摘要</p></article><div class="captcha">安全验证</div>
                <script>
                const gate = document.querySelector('.captcha')
                setTimeout(() => { gate.className='paywall'; gate.innerText='登录后阅读全文' }, 450)
                setTimeout(() => gate.remove(), 1250)
                </script>"""
        elif self.path == "/gate-before-excerpt":
            body = """<article>正在加载正文…</article><div class="paywall">登录后阅读全文</div>
                <script>
                setTimeout(() => document.querySelector('article').innerText = '只有摘要', 250)
                setTimeout(() => document.querySelector('.paywall').remove(), 1050)
                </script>"""
        elif self.path == "/login-after-refresh":
            if logged_in:
                body = "<article>原文已恢复</article>"
            elif "startup=yes" in self.headers.get("Cookie", ""):
                body = """<div class="captcha">安全验证</div><script>
                    setTimeout(async () => {
                        await fetch('/finish-verification')
                        location.replace('/account')
                    }, 500)
                    </script>"""
            else:
                body = """<div class="captcha">安全验证</div><script>
                    setTimeout(() => document.cookie = 'startup=yes; path=/', 300)
                    </script>"""
        elif self.path == "/slow-login-return":
            if logged_in:
                self.server.started.set()
                self.server.release.wait(5)
                body = "<article><p>全文</p></article>"
            else:
                body = """<article>摘要</article><div class="paywall">登录后阅读全文</div>
                    <script>setTimeout(() => fetch('/finish-verification'), 450)</script>"""
        elif self.path == "/noisy-session":
            if logged_in:
                body = "<article><p>验证后的文章</p></article>"
            else:
                body = """<article>摘要</article><div class="paywall">登录后阅读全文</div>
                    <script>
                    const visit = Number(sessionStorage.getItem('visit') || 0) + 1
                    sessionStorage.setItem('visit', visit)
                    setInterval(() => document.cookie = 'activity' + visit + '=' + Date.now() + '; path=/', 120)
                    setTimeout(() => fetch('/finish-verification'), 1600)
                    </script>"""
        elif self.path == "/repeat-parts":
            # Distinct POSTs to the same URL can both update one article.
            body = """<article>开头</article><script>
                for (let i=0; i<2; i++)
                    fetch('/repeat-data', {method:'POST', body:'page=1'}).then(r => r.text())
                        .then(text => document.querySelector('article').append(text))
                </script>"""
        elif self.path == "/retried-data":
            body = """<article>开头</article><script>
                fetch('/retry-data').catch(() => fetch('/retry-data')).then(r => r.text())
                    .then(text => document.querySelector('article').append(text))
                </script>"""
        elif self.path == "/delayed-retry":
            body = """<article>第一段</article><script>
                fetch('/part-retry').then(() => setTimeout(async () => {
                    const response = await fetch('/part-retry')
                    document.querySelector('article').append(await response.text())
                }, 250))
                </script>"""
        elif self.path == "/part-retry":
            time.sleep(0.65)
            if self.server.hits[self.path] == 1:
                return self.send_error(503)
            body = "重试取得的末段"
        elif self.path == "/retry-data":
            if self.server.hits[self.path] == 1:
                self.close_connection = True
                return
            time.sleep(1)
            body = "重试后的正文"
        elif self.path == "/embedded-widget":
            body = """<article>完整的文章</article><iframe src="/widget"></iframe>"""
        elif self.path == "/widget":
            body = """<script>fetch('/pending')</script>"""
        elif self.path == "/typing":
            body = """<form><input type="password" autofocus></form><script>
                document.querySelector("input").value = "fixture"
                setTimeout(() => { document.cookie = "activity=1; path=/" }, 400)
                setTimeout(() => {
                    document.body.innerHTML = '<article><p>输入完成</p></article>'
                }, 1700)
                </script>"""
        elif self.path == "/submitted":
            if logged_in:
                body = "<article>表单提交后可见的正文</article>"
            else:
                body = """<form><input type=password autofocus></form><script>
                    const form = document.querySelector('form')
                    form.onsubmit = event => {
                        event.preventDefault()
                        fetch('/finish-verification')
                    }
                    setTimeout(() => form.requestSubmit(), 450)
                    </script>"""
        elif self.path == "/live-sidebar":
            body = """<article><p>文章已加载</p><aside><span>0</span></aside>
                <div class="comments"></div></article>
                <script>setInterval(() => {
                    document.querySelector('aside span').innerText = Date.now()
                    document.querySelector('.comments').innerText = Date.now()
                }, 40)</script>"""
        elif self.path == "/busy-teaser":
            body = """<article aria-busy="true"><p>仍然只有摘要</p></article>
                <button class="paywall">登录后查看完整文章</button>
                <script>setTimeout(() => {
                    document.querySelector('article').removeAttribute('aria-busy')
                    document.querySelector('button').remove()
                }, 450)</script>"""
        elif self.path == "/transient-teaser":
            body = """<title>验证文章</title><article>仅摘要</article><div class="paywall">登录后阅读全文</div>
                <script>
                setTimeout(() => {
                    document.querySelector(".paywall").remove()
                    document.querySelector("article").innerText = "正在查询账户信息"
                }, 450)
                setTimeout(() => document.querySelector("article").innerText = "仅摘要", 865)
                </script>"""
        elif self.path == "/delayed-unlock":
            body = """<article>原始摘要</article><div class="paywall">登录后阅读全文</div>
                <script>
                const article = document.querySelector('article')
                setTimeout(() => {
                    document.querySelector('.paywall').remove()
                    article.innerText = "重新检查阅读权限"
                }, 400)
                setTimeout(() => article.innerText = "原始摘要", 1300)
                setTimeout(() => article.innerText = "真实的完整正文", 2100)
                </script>"""
        elif self.path == "/paginated":
            body = """<article>第一段</article><script>
                fetch('/parts?page=1').then(() => fetch('/parts?page=2'))
                    .then(response => response.text()).then(html => {
                        document.querySelector('article').insertAdjacentHTML('beforeend', html)
                    })
                </script>"""
        elif self.path == "/parts?page=1":
            body = "ok"
        elif self.path == "/parts?page=2":
            time.sleep(2.6)
            body = "<p>分页末段</p>"
        elif self.path == "/passwordless":
            body = """<main><h1>Sign in</h1><form><input type=email></form>
                <a href="/read">Register</a></main>"""
        elif self.path == "/sibling-article":
            body = """<main><article><div class="entry-content"></div></article>
                <article><h1>独立文章</h1><p>真正的文章</p></article></main>"""
        elif self.path == "/text-only":
            body = '<title>独立文档</title><article><div class="post-content">一段短文</div></article>'
        elif self.path == "/inline-wall":
            body = """<article><p>尚未解锁的摘要</p>
                <div class="paywall">登录后阅读全文</div></article>
                <script>setTimeout(() => document.querySelector('.paywall').remove(), 420)</script>"""
        elif self.path == "/split-inline-wall":
            body = """<article>尚未解锁的摘要 <span>登录</span><span>后展开剩余 80% 内容</span></article>
                <script>setTimeout(() => document.querySelectorAll('span').forEach(el => el.remove()), 400)</script>"""
        elif self.path == "/qr-login":
            body = "<main><h1>登录</h1><p>使用微信扫码继续</p></main>"
        elif self.path == "/docs-body":
            body = """<main><div>操作栏</div><div class="docs-content"></div></main>
                <script>setTimeout(() => {
                    document.querySelector('.docs-content').innerHTML = '<p>延迟渲染的文档</p>'
                }, 700)</script>"""
        elif self.path == "/templates":
            body = """<main><article><h1>空模板</h1></article>
                <article><h1>文档</h1><p>实际正文</p></article></main>"""
        elif self.path == "/external-verification":
            body = """<article><p>摘要</p></article><div class="geetest_panel">请完成验证</div>"""
        elif self.path == "/slow-render":
            body = """<article><p>第一段</p></article><script>
                fetch('/slow-part').then(r => r.text()).then(part => setTimeout(() => {
                    document.querySelector('article').innerHTML += part
                }, 150))
            </script>"""
        elif self.path == "/slow-part":
            time.sleep(1.75)
            body = "<p>第二段</p>"
        elif self.path == "/delayed-paint":
            body = """<article>第一段</article><script>
                fetch('/parts?page=1').then(r => r.text()).then(() => setTimeout(() => {
                    document.querySelector('article').append('延迟渲染的末段')
                }, 370))
                </script>"""
        elif self.path == "/late-body":
            body = """<article><p>第一段</p></article><script>
                fetch('/late-part').then(r => r.text()).then(html => {
                    document.querySelector('article').insertAdjacentHTML('beforeend', html)
                })
            </script>"""
        elif self.path == "/late-part":
            time.sleep(4.35)
            body = "<p>最后一段</p>"
        elif self.path == "/unfinished":
            body = """<article><p>第一段</p></article>
                <script>fetch('/pending').then(r => r.text()).then(part => {
                    document.querySelector('article').innerHTML += part
                })</script>"""
        elif self.path == "/polling":
            body = """<article><p>已完整加载</p></article>
                <script>setInterval(() => fetch('/tick?ts=' + Date.now()), 100)</script>"""
        elif self.path.startswith("/tick?"):
            body = "ok"
        elif self.path == "/sidebar":
            body = """<aside><div class="markdown-body">推荐阅读</div></aside>
                <article><h1>正文</h1><div class="comments">旧评论</div></article>
                <script>setTimeout(() => {
                    document.querySelector('article').innerHTML += '<p>迟到的正文</p>'
                }, 850)</script>"""
        elif self.path == "/split-gate":
            body = """<article><p>摘要</p></article><div><span>登录</span>后可继续阅读全文</div>
                <script>setTimeout(() => {
                    document.body.innerHTML = '<article><p>验证后完整文章</p></article>'
                }, 800)</script>"""
        elif self.path == "/delayed-challenge":
            status, body = 521, "<script>setTimeout(() => location.replace('/read'), 1800)</script>"
        elif self.path == "/http-503-verification":
            status, body = 503, '<form id="challenge-form">请完成验证</form>'
        elif self.path == "/missing":
            status, body = 404, "<main>Not found</main>"
        elif self.path == "/course/login-guide":
            body = """<header>账户菜单</header><main><input type=password style="display:none">
                <article><h1>浏览器教程</h1><div class="entry-content">加载中…</div></article></main>
                <script>setTimeout(() => {
                    document.querySelector('.entry-content').innerHTML =
                        '<p>正文介绍 captcha 和安全验证</p><img src="/image.svg"><img src="/image.svg">'
                }, 450)</script>"""
        elif self.path == "/image.svg" and logged_in:
            body, kind = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>', "image/svg+xml"
        elif self.path.startswith("/assets/"):
            if self.path == "/assets/slow.svg":
                self.server.started.set()
                if not self.server.release.wait(3):
                    return self.send_error(504)
            elif self.path == "/assets/release.svg":
                self.server.release.set()
            elif self.path.startswith("/assets/retry") and self.server.hits[self.path] == 1:
                return self.send_error(502)
            elif self.path == "/assets/missing.svg":
                return self.send_error(404)
            kind, body = "image/svg+xml", "<svg/>"
        elif self.path == "/challenge":
            body = '<main><div class="captcha">安全验证</div></main>'
        elif self.path == "/empty":
            body = "<nav>这是导航</nav><main><h1>仅有标题</h1></main>"
        elif self.path == "/invisible-placeholder":
            body = """<article><h1>标题</h1><p>\u200b\ufeff\u200d</p></article>
                <script>
                const p = document.querySelector('p')
                setTimeout(() => p.textContent = '正在加载中…', 750)
                setTimeout(() => p.textContent = '文档已就绪', 1500)
                </script>"""
        elif self.path == "/generic-dialog":
            body = """<article><p>这是摘要</p></article><dialog open>请先登录</dialog>
                <script>setTimeout(() => document.querySelector('dialog').remove(), 450)</script>"""
        elif self.path == "/teaser":
            body = "<article><p>" + "文章摘要。" * 150 + "</p></article>" + """
                <button><span>登录</span>后阅读全文</button>
                <script>setTimeout(() => {
                    document.querySelector('button').remove()
                    document.querySelector('article').innerHTML = '<p>完整正文</p>'
                }, 900)</script>"""
        elif self.path in ("/restricted", "/dismiss-only"):
            body = """<article><div id="content_views"><p>截断的代码示例</p></div></article>
                <div class="hide-article-box simple-vip-paywall">最低0.47元/天 解锁文章</div>
                <script>setTimeout(() => document.querySelector('.hide-article-box').remove(), 400)</script>"""
            if self.path == "/restricted":
                body += """<script>setTimeout(() => {
                    document.getElementById('content_views').innerHTML = '<p>作者登录后的完整代码示例</p>'
                }, 550)</script>"""
        elif self.path == "/tutorial":
            body = """<header>独立标题</header><article><p>登录示例</p>
                <pre>登录后阅读全文</pre><aside>Sign in to continue reading</aside></article>
                <div hidden>登录后阅读全文</div><footer>相关内容</footer>"""
        elif self.path == "/dynamic-catalog":
            body = """<div id="app"><main><h1>目录</h1></main></div>
                <script>
                const main = document.querySelector('main')
                setTimeout(() => main.innerHTML += '<a href="/stub">文章</a>', 650)
                setTimeout(() => main.querySelector('a').href = '/fake', 1000)
                setTimeout(() => main.querySelector('a').href = '/read', 1320)
                </script>"""
        elif self.path == "/hidden-catalog":
            body = """<style>.old {display: none}</style><main>
                <div class="old"><a href="/missing">废弃的模板</a></div>
                <a href="/read">实际文章</a>
                </main>"""
        elif self.path == "/large-layout":
            body = '<header>' + '站点导航' * 30000 + '</header><article><p>有效正文</p></article>'
        elif self.path == "/shared-missing":
            body = ''.join(f'<a href="/with-missing/{n}">章节 {n}</a>' for n in range(8))
        elif self.path.startswith("/with-missing/"):
            body = '<article><p>有效正文</p><img data-src="/assets/missing.svg"></article>'
        elif self.path == "/partial-book":
            body = """<main><a href="/read">第一篇</a><a href="/partial-book/member">第二篇</a>
                    <a href="/end">第三篇</a></main>"""
        elif self.path == "/partial-book/member":
            if logged_in:
                body = '<article><p>作者验证后的全文</p><img src="/image.svg"></article>'
            else:
                body = '<article><p>未完成的摘要</p></article><div class="paywall">登录后阅读全文</div>'
                if self.server.release.is_set():
                    body += "<script>setTimeout(() => fetch('/finish-verification'), 250)</script>"
        elif self.path == "/blocked":
            status, body = 403, "<h1>403 Forbidden</h1>WAF"
        elif self.path == "/soft-block":
            body = "<title>403 Forbidden</title><main><h1>403 Forbidden</h1>WAF</main>"
        elif self.path == "/timed-paint":
            body = """<article>开头</article>
                <script>setTimeout(() => document.querySelector('article').append('定时渲染的结尾'), 395)</script>"""
        elif self.path == "/parallel-book":
            body = '<main><a href="/stall-http">慢章节</a><a href="/verify-http">受限章节</a></main>'
        elif self.path in ("/stall-http", "/verify-http"):
            if "HeadlessChrome" not in self.headers.get("User-Agent", ""):
                if self.path == "/stall-http":
                    self.server.started.set()
                    self.server.release.wait(10)
                    return
                if not self.server.started.wait(3):
                    return self.send_error(500)
                status, body = 521, "verification"
            else:
                self.server.release.set()
                body = "<article>已在浏览器中读取</article>"
        elif self.path == "/redirect":
            status, body = 521, "<script>setTimeout(() => location.replace('/read'), 250)</script>"
        elif self.path == "/read":
            body = '<article><h1>文章</h1><p>短文</p></article>'
        elif self.path == "/mixed":
            body = '<main><a href="/read">普通文章</a><a href="/staged">分段加载</a><a href="/end">末篇</a></main>'
        elif self.path == "/end":
            body = '<article><p>最后一篇</p></article>'
        elif self.path == "/staged":
            body = """<style>.template {display:none}</style>
                <article class="template"><p>不能误选隐藏的文章模板</p></article>
                <article aria-busy="true"><p>第一段</p></article>
                <script>
                    const node = document.querySelector('article[aria-busy]');
                    node.removeAttribute('aria-busy');
                    fetch('/second-part').then(r => r.text()).then(part => node.innerHTML += part);
                </script>"""
        elif self.path == "/second-part":
            time.sleep(0.6)
            body = '<p>第二段</p>'
        elif self.path == "/pending":
            self.server.started.set()
            self.server.release.wait(8)
            return
        elif self.path == "/empty-after-auth":
            body = """<main class="captcha">安全验证</main><script>setTimeout(() => {
                document.body.innerHTML = '<article><h1>只有标题</h1></article>'
            }, 300)</script>"""
        elif self.path == "/misdirected":
            self.send_response(302)
            self.send_header("Location", "/account" if logged_in else "/login")
            self.end_headers()
            return
        elif self.path == "/offsite":
            self.send_response(302)
            self.send_header("Location", f"http://localhost:{self.server.server_port}/read")
            self.end_headers()
            return
        elif self.path == "/moved":
            self.send_response(302)
            self.send_header("Location", "/docs/index.html")
            self.end_headers()
            return
        elif self.path == "/docs/index.html":
            body = '<main><a href="page">新地址</a></main>'
        elif self.path == "/docs/page":
            body = '<main><p>相对路径正确</p></main>'
        elif self.path == "/spa":
            body = """<header>导航</header><div id="app"></div>
                <script>setTimeout(() => document.getElementById('app').innerHTML =
                    '<article><h1>动态标题</h1><p>异步加载正文</p></article>', 450)</script>"""
        else:
            self.send_error(404)
            return
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.end_headers()
        try:
            self.wfile.write(body.encode())
        except (BrokenPipeError, ConnectionResetError):
            pass  # The cancellation tests deliberately disconnect during a transfer.

    def do_POST(self):
        if self.path != "/repeat-data":
            return self.send_error(404)
        self.rfile.read(int(self.headers["content-length"]))
        self.server.hits[self.path] += 1
        first = self.server.hits[self.path] == 1
        time.sleep(0.1 if first else 1)
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        self.wfile.write(("第一段" if first else "最后一段").encode())


@unittest.skipUnless(BrowserSession.dependency_error() is None, "Playwright Chromium is unavailable")
class BrowserImportTests(unittest.TestCase):
    def setUp(self):
        env_patch = patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": "1"})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.site = ThreadingHTTPServer(("127.0.0.1", 0), FixtureSite)
        self.site.hits = Counter()
        self.site.started = threading.Event()
        self.site.release = threading.Event()
        self.addCleanup(self.site.release.set)
        self.addCleanup(self.site.server_close)
        threading.Thread(target=self.site.serve_forever, daemon=True).start()
        self.addCleanup(self.site.shutdown)
        self.url = f"http://127.0.0.1:{self.site.server_port}"
        self.cancel = threading.Event()
        self.states = []
        self.profile = str(self.root / "profile")
        self.session = BrowserSession(self.profile, 4, self.cancel, self.on_status, headless=True)
        self.addCleanup(self.session.close)
        self.store = TaskStore(self.root / "data/tasks.sqlite")

    def on_status(self, status, message):
        self.states.append(status)

    def test_auto_fallback_login_resume_dynamic_article_and_cookie_protected_image(self):
        source = SourceConfig("book", "Book", self.url + "/catalog", retries=3, browserProfile=self.profile)
        task = ImportProgress("task", "book", status="running")
        crawler = Crawler(source, self.root / "content", task, self.cancel, self.store)
        original = self.store.save

        def remember(progress):
            original(progress)
            self.states.append(self.store.get(progress.task_id).status)

        with patch("server.fetching.BrowserSession", side_effect=lambda *a, **kw: BrowserSession(*a, **kw, headless=True)), \
                patch.object(self.store, "save", side_effect=remember):
            manifest = crawler.run(adapter_for(source.homepage))
        self.assertEqual(self.states.count("waiting_login"), 1)
        self.assertEqual(self.states[-1], "running")
        self.assertEqual(len(manifest["pages"]), 1)
        page = manifest["pages"][0]
        self.assertEqual(page["title"], "浏览器教程")
        path = self.root / "content/book" / page["local_path"]
        article = BeautifulSoup(path.read_text(), "html.parser")
        self.assertIn("正文介绍", article.text)
        self.assertNotIn("账户菜单", article.text)
        self.assertNotIn("个人中心", article.text)
        self.assertEqual(self.site.hits["/image.svg"], 1)
        self.assertTrue((path.parent / article.img["src"]).is_file())
        self.assertEqual(self.store.content_counts()["assets"], 1)
        self.assertEqual(self.site.hits["/catalog"], 3)
        self.assertEqual(self.site.hits["/login"], 1)
        self.session.fetch_html(source.homepage, catalog=True)
        self.assertEqual(self.site.hits["/login"], 1)
        self.assertIn(b"<svg", self.session.fetch_resource(self.url + "/image.svg"))

    def test_cancel_and_timeout_do_not_retry_login_or_publish_a_challenge(self):
        self.session.on_status = lambda *_: self.cancel.set()
        with self.assertRaisesRegex(BrowserSessionError, "取消"):
            self.session.fetch_html(self.url + "/challenge")
        self.cancel.clear()
        self.session.on_status = self.on_status
        self.session.LOGIN_TIMEOUT = 0.2
        with self.assertRaisesRegex(BrowserSessionError, "超时"):
            self.session.fetch_html(self.url + "/challenge")
        self.assertEqual(self.states, ["waiting_login"])
        self.session.interactive = False
        with self.assertRaisesRegex(BrowserSessionError, "开始在线导入"):
            self.session.fetch_html(self.url + "/challenge")

    def test_script_redirect_short_content_empty_article_and_http_error(self):
        data = self.session.fetch_html(self.url + "/redirect")
        self.assertIn("短文", data.decode())
        self.session.timeout = 0.6
        for path, expected in (("/empty", "正文为空"), ("/blocked", "HTTP 403")):
            with self.assertRaisesRegex(PageAccessError, expected):
                self.session.fetch_html(self.url + path)
        self.assertEqual(self.states, [])

    def test_popup_authorization_resumes_in_the_original_tab(self):
        self.session.LOGIN_TIMEOUT = 5
        data = self.session.fetch_html(self.url + "/popup-auth")
        self.assertIn("授权后正文", data.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.assertEqual(self.site.hits["/popup-auth"], 2)

    def test_dismissing_a_login_to_read_dialog_does_not_publish_a_teaser(self):
        self.session.LOGIN_TIMEOUT = 2
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/dismiss-dialog", selector="article", article_only=True)
        self.assertEqual(self.states, ["waiting_login"])
        self.assertFalse(self.session.page_url.endswith("/account"))

    def test_generic_login_modal_dismissal_does_not_publish_unchanged_article(self):
        self.session.LOGIN_TIMEOUT = 2
        with self.assertRaisesRegex(BrowserSessionError, "等待登录或验证超时"):
            self.session.fetch_html(self.url + "/generic-dialog", selector="article")
        self.assertEqual(self.states, ["waiting_login"])
        self.assertEqual(self.session._reader.captured_url, "")

    def test_browser_waits_past_invisible_text_and_split_loading_placeholders(self):
        data = self.session.fetch_html(self.url + "/invisible-placeholder", selector="article", article_only=True)
        self.assertIn("文档已就绪", data.decode())

    def test_http_200_gateway_error_never_reaches_preview_or_chapter_storage(self):
        source = SourceConfig("gateway", "Gateway", self.url + "/soft-block", timeout=3, retries=2)
        with self.assertRaisesRegex(BrowserSessionError, "开始在线导入"):
            live_preview(source, source.homepage, self.root)
        queue = ImportQueue(self.store, self.root)
        task = queue.start(source)
        with patch("server.fetching.BrowserSession", return_value=self.session):
            queue.run_next()
        result = queue.get(task["id"])
        self.assertEqual(result["status"], "needs_reimport")
        self.assertIn("网站拒绝", result["error"])
        self.assertEqual(self.site.hits["/soft-block"], 4)
        self.assertEqual(self.store.content_counts()["pages"], 0)
        self.assertFalse((self.root / "gateway/manifest.json").exists())

    def test_browser_handoff_interrupts_stalled_parallel_http_and_keeps_catalog_order(self):
        source = SourceConfig("book", "Book", self.url + "/parallel-book", timeout=20, pageConcurrency=2)
        crawler = Crawler(source, self.root, ImportProgress("parallel", "book"), self.cancel, self.store)
        self.session._ensure_started()
        start = time.monotonic()
        try:
            with patch("server.fetching.BrowserSession", return_value=self.session):
                manifest = crawler.run(GenericHtmlAdapter())
        finally:
            self.site.release.set()
        self.assertLess(time.monotonic() - start, 6)
        self.assertEqual([p["title"] for p in manifest["pages"]], ["慢章节", "受限章节"])
        self.assertEqual(self.site.hits["/parallel-book"], 1)
        self.assertEqual(self.site.hits["/stall-http"], 2)
        self.assertEqual(self.site.hits["/verify-http"], 2)
        self.assertEqual([d["code"] for d in self.store.list_diagnostics()], ["browser_fallback"])

    def test_login_in_another_tab_resumes_even_if_it_stays_open(self):
        self.session.LOGIN_TIMEOUT = 5
        data = self.session.fetch_html(self.url + "/tab-auth")
        self.assertIn("新标签页登录后的正文", data.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.assertEqual(self.site.hits["/tab-auth"], 2)

    def test_another_tab_can_authorize_using_local_storage_alone(self):
        self.session.LOGIN_TIMEOUT = 5
        data = self.session.fetch_html(self.url + "/storage-auth", selector="article", article_only=True)
        self.assertIn("跨标签页授权成功", data.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.assertEqual(self.site.hits["/storage-auth"], 2)

    def test_same_tab_http_only_cookie_resumes_without_a_popup_or_dom_change(self):
        self.session.LOGIN_TIMEOUT = 4
        html = self.session.fetch_html(self.url + "/same-tab", article_only=True)
        self.assertIn("原标签验证后的全文", html.decode())
        self.assertEqual(self.site.hits["/same-tab"], 2)
        self.assertEqual(self.states, ["waiting_login", "running"])

    def test_rolling_cookie_does_not_refresh_away_a_later_login(self):
        self.session.LOGIN_TIMEOUT = 8
        data = self.session.fetch_html(self.url + "/noisy-session", selector="article", article_only=True)
        self.assertIn("验证后的文章", data.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.assertLessEqual(self.site.hits["/noisy-session"], 3)

    def test_login_landing_returns_to_original_even_after_an_earlier_cookie_refresh(self):
        self.session.LOGIN_TIMEOUT = 6
        html = self.session.fetch_html(self.url + "/login-after-refresh", article_only=True)
        self.assertIn("原文已恢复", html.decode())
        self.assertEqual(self.site.hits["/login-after-refresh"], 3)
        self.assertEqual(self.states, ["waiting_login", "running"])

    def test_login_placeholder_before_redirect_cannot_publish_an_account_page(self):
        self.session.LOGIN_TIMEOUT = 5
        html = self.session.fetch_html(self.url + "/delayed-landing").decode()
        self.assertIn("验证后返回的原文", html)
        self.assertNotIn("个人中心", html)
        self.assertEqual(self.session.page_url, self.url + "/delayed-landing")
        self.assertEqual(self.states, ["waiting_login", "running"])

    def test_a_gate_before_a_late_excerpt_must_not_publish_the_excerpt_after_dismissal(self):
        self.session.LOGIN_TIMEOUT = 2.6
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/gate-before-excerpt", selector="article")
        self.assertEqual(self.states, ["waiting_login"])

    def test_second_gate_after_captcha_does_not_publish_a_dismissed_teaser(self):
        self.session.LOGIN_TIMEOUT = 2.7
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/two-gates")
        self.assertNotIn("running", self.states)

    def test_cookie_updates_do_not_interrupt_form_input(self):
        self.session.LOGIN_TIMEOUT = 4
        self.assertIn("输入完成", self.session.fetch_html(self.url + "/typing").decode())
        self.assertEqual(self.site.hits["/typing"], 1)

    def test_submitted_login_can_complete_with_focus_still_in_the_form(self):
        self.session.LOGIN_TIMEOUT = 4
        result = self.session.fetch_html(self.url + "/submitted", article_only=True)
        self.assertIn("表单提交后可见的正文", result.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.assertEqual(self.site.hits["/submitted"], 2)

    def test_background_dom_updates_do_not_restart_the_article_wait(self):
        self.session.timeout = 2
        result = self.session.fetch_html(self.url + "/live-sidebar", article_only=True)
        self.assertIn("文章已加载", result.decode())
        self.assertEqual(self.site.hits["/live-sidebar"], 1)

    def test_busy_article_must_not_publish_an_unchanged_teaser(self):
        self.session.LOGIN_TIMEOUT = 2
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/busy-teaser", selector="article", article_only=True)
        self.assertEqual(self.states, ["waiting_login"])

    def test_temporary_status_text_does_not_unlock_the_same_teaser(self):
        self.session.LOGIN_TIMEOUT = 2.5
        messages = []
        self.session.on_status = lambda status, message: messages.append((status, message))
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/transient-teaser", selector="article")
        self.assertEqual([status for status, _ in messages], ["waiting_login"])
        self.assertIn("验证文章", messages[0][1])

    def test_transient_permission_text_and_returning_teaser_wait_for_real_unlock(self):
        self.session.LOGIN_TIMEOUT = 5
        html = self.session.fetch_html(self.url + "/delayed-unlock", selector="article", article_only=True)
        self.assertIn("真实的完整正文", html.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])

    def test_same_endpoint_with_different_page_numbers_waits_for_the_last_response(self):
        self.session.timeout = 5
        html = self.session.fetch_html(self.url + "/paginated", selector="article", article_only=True)
        self.assertIn("分页末段", html.decode())

    def test_simultaneous_identical_requests_both_contribute_to_the_snapshot(self):
        html = self.session.fetch_html(self.url + "/repeat-parts", selector="article", article_only=True)
        self.assertIn("第一段最后一段", html.decode())
        self.assertEqual(self.site.hits["/repeat-data"], 2)

    def test_background_frame_does_not_hold_a_complete_article_open(self):
        self.session.timeout = 2
        try:
            html = self.session.fetch_html(self.url + "/embedded-widget", selector="article", article_only=True)
            self.assertIn("完整的文章", html.decode())
            self.assertTrue(self.site.started.is_set())
        finally:
            self.site.release.set()

    def test_failed_initial_request_does_not_hide_a_slow_site_retry(self):
        data = self.session.fetch_html(self.url + "/retried-data", selector="article", article_only=True)
        self.assertIn("重试后的正文", data.decode())
        self.assertGreaterEqual(self.site.hits["/retry-data"], 2)

    def test_slow_failed_data_request_leaves_time_for_a_delayed_site_retry(self):
        data = self.session.fetch_html(self.url + "/delayed-retry", selector="article", article_only=True)
        self.assertIn("重试取得的末段", data.decode())
        self.assertEqual(self.site.hits["/part-retry"], 2)

    def test_slow_return_to_article_cannot_restart_an_expired_login(self):
        source = SourceConfig("slow", "Slow", self.url + "/slow-login-return", importMode="browser", retries=2)
        self.session.LOGIN_TIMEOUT = 2
        with patch("server.fetching.BrowserSession", return_value=self.session):
            with PageFetcher(source, self.root, self.cancel, self.on_status) as fetcher:
                try:
                    with self.assertRaisesRegex(BrowserSessionError, "等待登录或验证超时"):
                        fetcher.page(GenericHtmlAdapter(), source.homepage)
                    self.assertTrue(self.site.started.is_set())
                    self.assertEqual(self.states, ["waiting_login"])
                    self.assertEqual(self.site.hits["/slow-login-return"], 2)
                finally:
                    self.site.release.set()

    def test_blocked_headless_preview_explains_interactive_import(self):
        self.session.interactive = False
        with self.assertRaisesRegex(BrowserSessionError, "HTTP 403.*开始在线导入"):
            self.session.fetch_html(self.url + "/blocked")
        self.assertEqual(self.site.hits["/blocked"], 1)
        self.assertEqual(self.states, [])

    def test_browser_recognizes_passwordless_login_and_nonempty_sibling(self):
        self.session.interactive = False
        for path in ("/passwordless", "/qr-login"):
            with self.assertRaisesRegex(BrowserSessionError, "登录或验证"):
                self.session.fetch_html(self.url + path, catalog=True)
        self.session.timeout = 2
        html = self.session.fetch_html(self.url + "/sibling-article", article_only=True)
        self.assertIn("真正的文章", html.decode())
        html = self.session.fetch_html(self.url + "/docs-body", article_only=True)
        self.assertIn("延迟渲染的文档", html.decode())
        self.assertNotIn("操作栏", html.decode())

    def test_split_inline_gate_cannot_turn_an_unchanged_teaser_into_a_chapter(self):
        self.session.LOGIN_TIMEOUT = 1.8
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/split-inline-wall", selector="article")
        self.assertEqual(self.states, ["waiting_login"])

    def test_standalone_document_with_no_headings_or_links_is_importable(self):
        for mode in ("direct", "browser"):
            source = SourceConfig(mode, mode, self.url + "/text-only", importMode=mode)
            crawler = Crawler(source, self.root, ImportProgress(mode, mode), self.cancel, self.store)
            with patch("server.fetching.BrowserSession", return_value=self.session):
                manifest = crawler.run(GenericHtmlAdapter())
            self.assertEqual([page["title"] for page in manifest["pages"]], ["独立文档"])
            path = self.root / mode / manifest["pages"][0]["local_path"]
            self.assertIn("一段短文", path.read_text())
        self.assertEqual(self.site.hits["/text-only"], 2)

    def test_closing_an_inline_wall_does_not_make_the_teaser_complete(self):
        self.session.LOGIN_TIMEOUT = 2.5
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/inline-wall", selector="article")
        self.assertEqual(self.states, ["waiting_login"])

    def test_browser_rejects_external_challenge_and_picks_the_populated_article(self):
        self.session.interactive = False
        with self.assertRaisesRegex(BrowserSessionError, "完成登录或验证"):
            self.session.fetch_html(self.url + "/external-verification")
        self.session.timeout = 2
        for scoped in (False, True):
            html = self.session.fetch_html(self.url + "/templates", article_only=scoped)
            doc = PageDocument(html, self.session.page_url)
            self.assertIn("实际正文", GenericHtmlAdapter().extract_document(doc).text)

    def test_teaser_waits_for_the_full_article_and_scoped_capture_skips_layout(self):
        self.session.LOGIN_TIMEOUT = 3
        text = self.session.fetch_html(self.url + "/teaser", selector="article", article_only=True).decode()
        self.assertIn("完整正文", text)
        self.assertNotIn("文章摘要", text)
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.session.interactive = False
        text = self.session.fetch_html(self.url + "/tutorial", selector="article", article_only=True).decode()
        self.assertIn("登录后阅读全文", text)
        self.assertNotIn("独立标题", text)
        self.assertNotIn("相关内容", text)
        full = self.session.fetch_html(self.url + "/tutorial", catalog=True).decode()
        self.assertIn("独立标题", full)

    def test_restricted_article_needs_actual_content_after_the_gate_disappears(self):
        self.session.LOGIN_TIMEOUT = 3
        result = self.session.fetch_html(self.url + "/restricted", selector="#content_views", article_only=True)
        self.assertIn("作者登录后的完整代码示例", result.decode())
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.session.LOGIN_TIMEOUT = 1.7
        with self.assertRaisesRegex(BrowserSessionError, "全文访问权限"):
            self.session.fetch_html(self.url + "/dismiss-only", selector="#content_views", article_only=True)
        self.assertEqual(self.states[-1], "waiting_login")
        self.session.interactive = False
        with self.assertRaisesRegex(BrowserSessionError, "全文权限"):
            self.session.fetch_html(self.url + "/restricted", selector="#content_views")

    def test_preview_cache_is_temporary_and_login_persists_after_close(self):
        self.session.fetch_html(self.url + "/catalog", catalog=True)
        cache = Path(self.session._cache.name)
        self.assertTrue(cache.exists())
        self.session.close()
        self.assertFalse(cache.exists())
        source = SourceConfig("book", "Book", self.url + "/catalog", importMode="browser", browserProfile=self.profile)
        with PageFetcher(source, self.root, self.cancel, self.on_status, preview=True) as fetcher:
            self.assertTrue(fetcher.browser.headless)
            page = fetcher.page(GenericHtmlAdapter(), source.homepage, catalog=True)
            self.assertIn("浏览器教程", page.soup.text)
        self.assertEqual(self.site.hits["/login"], 1)

    def test_browser_resource_slots_refill_and_only_transient_errors_retry(self):
        source = SourceConfig("book", "Book", self.url + "/read", importMode="browser",
                              pageConcurrency=2, retries=1)
        urls = [self.url + "/assets/" + name + ".svg" for name in ("slow", "fast", "release", "retry", "missing")]
        with patch("server.fetching.BrowserSession", return_value=self.session):
            with PageFetcher(source, self.root, self.cancel, self.on_status) as fetcher:
                fetcher.page(GenericHtmlAdapter(), source.homepage)
                results = dict(fetcher.resources(urls))
        self.assertTrue(self.site.started.is_set())
        for url in urls[:-1]:
            self.assertEqual(results[url], b"<svg/>")
        self.assertIsInstance(results[urls[-1]], PageAccessError)
        self.assertEqual(self.site.hits["/assets/slow.svg"], 1)
        self.assertEqual(self.site.hits["/assets/retry.svg"], 2)
        self.assertEqual(self.site.hits["/assets/missing.svg"], 1)

    def test_cancel_during_parallel_resource_download_drains_pending_reads(self):
        self.session.fetch_html(self.url + "/read")
        urls = [self.url + "/assets/slow.svg", self.url + "/assets/fast.svg"]
        def cancel():
            if self.site.started.wait(3):
                self.cancel.set()
        thread = threading.Thread(target=cancel, daemon=True)
        thread.start()
        try:
            with self.assertRaisesRegex(BrowserSessionError, "取消"):
                list(self.session.iter_resources(urls, 2))
            self.cancel.clear()
            self.assertEqual(self.session.fetch_resource(urls[1]), b"<svg/>")
        finally:
            self.site.release.set()
            thread.join(5)

    def test_concurrent_resource_retries_share_backoff_and_keep_the_same_limit(self):
        source = SourceConfig("book", "Book", self.url + "/read", importMode="browser",
                              pageConcurrency=2, retries=1)
        urls = [self.url + f"/assets/retry-{n}.svg" for n in range(5)]
        with patch("server.fetching.BrowserSession", return_value=self.session), \
                PageFetcher(source, self.root, self.cancel, self.on_status) as fetcher:
            fetcher.page(GenericHtmlAdapter(), source.homepage)
            with patch.object(self.cancel, "wait", wraps=self.cancel.wait) as wait, \
                    patch.object(self.session, "iter_resources", wraps=self.session.iter_resources) as batches:
                self.assertEqual(dict(fetcher.resources(urls)), {url: b"<svg/>" for url in urls})
            self.assertEqual([call.args[1] for call in batches.call_args_list], [2, 2])
            wait.assert_called_once_with(0.3)
        for n in range(5):
            self.assertEqual(self.site.hits[f"/assets/retry-{n}.svg"], 2)

    def test_auto_mode_waits_for_dynamic_catalog_and_for_same_length_href_changes(self):
        source = SourceConfig("book", "Book", self.url + "/dynamic-catalog", retries=0, timeout=4)
        with patch("server.fetching.BrowserSession", return_value=self.session):
            crawler = Crawler(source, self.root, ImportProgress("task", "book"), self.cancel, self.store)
            manifest = crawler.run(GenericHtmlAdapter())
        self.assertEqual([page["original_url"] for page in manifest["pages"]], [self.url + "/read"])
        self.assertEqual(self.site.hits["/stub"] + self.site.hits["/fake"], 0)

    def test_browser_catalog_does_not_import_css_hidden_template_links(self):
        source = SourceConfig("book", "Book", self.url + "/hidden-catalog", importMode="browser")
        with patch("server.fetching.BrowserSession", return_value=self.session):
            crawler = Crawler(source, self.root, ImportProgress("task", "book"), self.cancel, self.store)
            manifest = crawler.run(GenericHtmlAdapter())
        self.assertEqual([p["title"] for p in manifest["pages"]], ["实际文章"])
        self.assertEqual(self.site.hits["/missing"], 0)

    def test_generic_browser_article_transfers_only_the_selected_content(self):
        source = SourceConfig("book", "Book", self.url + "/large-layout", importMode="browser")
        with patch("server.fetching.BrowserSession", return_value=self.session), \
                PageFetcher(source, self.root, self.cancel, self.on_status) as fetcher:
            adapter = GenericHtmlAdapter()
            doc = fetcher.page(adapter, source.homepage)
            self.assertIn("有效正文", adapter.extract_document(doc).text)
            self.assertLess(len(doc.html), 1024)
            catalog = fetcher.page(adapter, source.homepage, catalog=True)
            self.assertIn(b"<header>", catalog.html)

    def test_shared_missing_resource_is_fetched_once_per_import_in_each_transport(self):
        for mode in ("auto", "browser"):
            with self.subTest(mode=mode), patch("server.fetching.BrowserSession", return_value=self.session):
                self.site.hits.clear()
                source = SourceConfig(mode, mode, self.url + "/shared-missing", importMode=mode)
                task = ImportProgress(mode, mode)
                result = Crawler(source, self.root, task, self.cancel, self.store).run(GenericHtmlAdapter())
                self.assertEqual(len(result["pages"]), 8)
                self.assertEqual(self.site.hits["/assets/missing.svg"], 1)
                self.assertEqual([d["code"] for d in self.store.list_diagnostics(mode)], ["asset_unavailable"])
                path = self.root / mode / result["pages"][0]["local_path"]
                self.assertIn(self.url + "/assets/missing.svg", path.read_text())

    def test_mid_book_login_timeout_then_service_restart_and_retry_reuse_saved_article(self):
        source = SourceConfig("book", "Book", self.url + "/partial-book", importMode="browser", retries=2)
        queue = ImportQueue(self.store, self.root)
        task = queue.start(source)["id"]
        with patch("server.fetching.BrowserSession", return_value=self.session):
            self.session.LOGIN_TIMEOUT = 0.5
            queue.run_next()
            self.assertEqual(queue.get(task)["status"], "needs_reimport")
            self.assertIn("全文访问权限", queue.get(task)["error"])
            self.assertFalse((self.root / "book/manifest.json").exists())
            self.assertEqual(len(self.store.completed_pages(task, "book")), 1)
            self.assertEqual(self.site.hits["/partial-book/member"], 1)
            self.assertEqual(self.site.hits["/end"], 0)
            self.assertFalse(self.session._owns_profile)

            restarted = ImportQueue(self.store, self.root)
            restarted.recover()
            self.session.LOGIN_TIMEOUT = 5
            self.site.release.set()
            restarted.retry(task)
            restarted.run_next()

        result = restarted.get(task)
        self.assertEqual((result["status"], result["attempt"], result["progress"]), ("succeeded", 1, 100))
        self.assertEqual(self.site.hits["/read"], 1)
        self.assertEqual(self.site.hits["/image.svg"], 1)
        self.assertEqual(self.site.hits["/end"], 1)
        self.assertTrue((self.root / "book/manifest.json").is_file())
        pages = self.store.completed_pages(task, "book")
        self.assertEqual(len(pages), 3)
        second = next(p for p in pages.values() if p["order"] == 1)
        html = (self.root / "book" / second["local_path"]).read_text()
        self.assertIn("作者验证后的全文", html)
        self.assertNotIn("摘要", html)

    def test_auto_retry_after_login_timeout_reuses_browser_without_another_http_challenge(self):
        source = SourceConfig("auto", "Auto", self.url + "/catalog", retries=0)
        queue = ImportQueue(self.store, self.root)
        task = queue.start(source)["id"]

        def browser(*args, **kwargs):
            session = BrowserSession(*args, **kwargs, headless=True)
            session.LOGIN_TIMEOUT = 0.2 if self.site.hits["/login"] == 0 else 6
            return session

        with patch("server.fetching.BrowserSession", side_effect=browser):
            queue.run_next()
            self.assertEqual(queue.get(task)["status"], "needs_reimport")
            self.assertTrue(self.store.get(task).resume_browser)
            self.assertNotIn("resume_browser", queue.get(task))
            restarted = ImportQueue(self.store, self.root)
            restarted.recover()
            restarted.retry(task)
            with patch("server.direct_session.DirectSession.request", side_effect=AssertionError("duplicate HTTP")):
                restarted.run_next()
        self.assertEqual(restarted.get(task)["status"], "succeeded", restarted.get(task))
        self.assertEqual(self.store.get_source(source.id)["importMode"], "auto")
        self.assertEqual([d["code"] for d in self.store.list_diagnostics(task)].count("browser_fallback"), 1)

    def test_slow_challenge_and_delayed_render_after_fetch(self):
        self.assertIn("短文", self.session.fetch_html(self.url + "/delayed-challenge").decode())
        data = self.session.fetch_html(self.url + "/slow-render")
        self.assertIn("第二段", data.decode())

    def test_matching_selector_does_not_capture_the_first_chunk_before_a_delayed_paint(self):
        data = self.session.fetch_html(self.url + "/delayed-paint", selector="article", article_only=True)
        self.assertIn("延迟渲染的末段", data.decode())
        data = self.session.fetch_html(self.url + "/timed-paint", selector="article", article_only=True)
        self.assertIn("定时渲染的结尾", data.decode())

    def test_slow_initial_data_is_awaited_but_background_polling_does_not_block(self):
        self.session.timeout = 7
        self.session._ensure_started()
        reader = self.session._reader
        with patch.object(reader, "_inspect", wraps=reader._inspect) as inspect:
            data = self.session.fetch_html(self.url + "/late-body", selector="article")
        self.assertLess(inspect.call_count, 12)
        self.assertIn("最后一段", data.decode())
        start = time.monotonic()
        data = self.session.fetch_html(self.url + "/polling")
        self.assertIn("已完整加载", data.decode())
        self.assertLess(time.monotonic() - start, 4)

    def test_pending_initial_request_cannot_publish_partial_content_at_timeout(self):
        self.session.fetch_html(self.url + "/read")
        self.session.timeout = 1.2
        try:
            with self.assertRaisesRegex(PageAccessError, "超时"):
                self.session.fetch_html(self.url + "/unfinished", selector="article")
            self.assertTrue(self.site.started.is_set())
            self.assertEqual(self.session._reader.captured_url, "")
        finally:
            self.site.release.set()

    def test_rendered_sidebars_and_split_read_gates_match_http_checks(self):
        data = self.session.fetch_html(self.url + "/sidebar", article_only=True)
        self.assertIn("迟到的正文", data.decode())
        self.assertNotIn("推荐阅读", data.decode())
        self.session.LOGIN_TIMEOUT = 3
        data = self.session.fetch_html(self.url + "/split-gate", article_only=True)
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.assertIn("验证后完整文章", data.decode())

    def test_permanent_errors_are_not_retried_and_503_wall_uses_browser(self):
        source = SourceConfig("book", "Book", self.url + "/missing", retries=3, importMode="browser")
        with patch("server.fetching.BrowserSession", return_value=self.session):
            with PageFetcher(source, self.root, self.cancel, self.on_status) as fetcher:
                with self.assertRaisesRegex(PageAccessError, "HTTP 404"):
                    fetcher.page(GenericHtmlAdapter(), source.homepage)
            self.assertEqual(self.site.hits["/missing"], 1)
        auto = replace(source, importMode="auto", homepage=self.url + "/http-503-verification")
        with patch("server.fetching.BrowserSession", side_effect=lambda *a, **kw: BrowserSession(*a, **kw, headless=True)):
            with self.assertRaisesRegex(BrowserSessionError, "完成登录或验证"):
                live_preview(auto, auto.homepage, self.root)
        self.assertEqual(self.site.hits["/http-503-verification"], 2)

    def test_preview_and_import_share_dynamic_extraction_and_skip_duplicate_homepage(self):
        source = SourceConfig("spa", "SPA", self.url + "/spa", retries=0)
        with patch("server.fetching.BrowserSession", side_effect=lambda *a, **kw: BrowserSession(*a, **kw, headless=True)):
            preview = live_preview(source, source.homepage, self.store.path.parent)
            self.assertIn("异步加载正文", preview["html"])
            self.assertEqual(preview["title"], "动态标题")
            crawler = Crawler(source, self.root / "content", ImportProgress("spa", "spa"), self.cancel, self.store)
            manifest = crawler.run(GenericHtmlAdapter())
        self.assertEqual(manifest["pages"][0]["title"], "动态标题")
        self.assertEqual(self.site.hits["/spa"], 4)
        with self.assertRaises(ValueError):
            live_preview(source, "https://another.example/preview", self.root)

    def test_mid_import_fallback_reuses_catalog_and_waits_for_the_complete_visible_article(self):
        source = SourceConfig("mixed", "Mixed", self.url + "/mixed", retries=0, pageConcurrency=1)
        crawler = Crawler(source, self.root, ImportProgress("mix", "mixed"), self.cancel, self.store)
        with patch("server.fetching.BrowserSession", side_effect=lambda *a, **kw: BrowserSession(*a, **kw, headless=True)):
            manifest = crawler.run(GenericHtmlAdapter())
        pages = manifest["pages"]
        self.assertEqual([p["title"] for p in pages], ["普通文章", "分段加载", "末篇"])
        self.assertEqual(self.site.hits["/mixed"], 1)
        self.assertEqual(self.site.hits["/read"], 1)
        self.assertEqual(self.site.hits["/staged"], 2)
        self.assertEqual(self.site.hits["/end"], 1)
        result = (self.root / "mixed" / pages[1]["local_path"]).read_text()
        self.assertIn("第一段", result)
        self.assertIn("第二段", result)
        self.assertNotIn("隐藏", result)
        self.assertEqual([d["code"] for d in self.store.list_diagnostics()], ["browser_fallback"])

    def test_cancel_during_navigation_frees_the_profile_without_waiting_for_network_timeout(self):
        self.session.fetch_html(self.url + "/read")
        self.session.timeout = 20
        def cancel_when_connected():
            if self.site.started.wait(3):
                self.cancel.set()

        thread = threading.Thread(target=cancel_when_connected, daemon=True)
        thread.start()
        start = time.monotonic()
        with self.assertRaisesRegex(BrowserSessionError, "取消"):
            self.session.fetch_html(self.url + "/pending")
        self.session.close()
        self.assertLess(time.monotonic() - start, 3)
        self.assertNotIn(Path(self.profile).resolve(), BrowserSession._profiles)
        self.site.release.set()
        thread.join(1)

    def test_import_preempts_a_stalled_preview_using_the_same_profile(self):
        result = []
        def preview():
            browser = BrowserSession(self.profile, 12, threading.Event(), MagicMock(),
                                     headless=True, interactive=False)
            try:
                browser.fetch_html(self.url + "/pending")
            except BrowserSessionError as exc:
                result.append(str(exc))
            finally:
                browser.close()

        thread = threading.Thread(target=preview, daemon=True)
        thread.start()
        try:
            self.assertTrue(self.site.started.wait(5))
            self.assertIn("短文", self.session.fetch_html(self.url + "/read").decode())
            self.assertEqual(result, ["导入已取消"])
        finally:
            self.site.release.set()
            thread.join(5)

    def test_login_landing_page_and_empty_result_are_never_accepted_as_articles(self):
        self.session.LOGIN_TIMEOUT = 5
        with self.assertRaisesRegex(BrowserSessionError, "跳转页"):
            self.session.fetch_html(self.url + "/misdirected")
        self.assertEqual(self.states, ["waiting_login", "running"])
        self.session.timeout = 0.8
        with self.assertRaisesRegex(PageAccessError, "正文为空"):
            self.session.fetch_html(self.url + "/empty-after-auth")
        self.assertEqual(self.states[-2:], ["waiting_login", "running"])

    def test_redirects_use_the_final_base_url_and_enforce_scope_in_preview_and_import(self):
        source = SourceConfig("moved", "Moved", self.url + "/moved", importMode="direct", retries=0)
        manifest = Crawler(source, self.root, ImportProgress("test", "moved"), self.cancel, self.store).run(GenericHtmlAdapter())
        self.assertEqual(manifest["pages"][0]["original_url"], self.url + "/docs/page")
        offsite = replace(source, homepage=self.url + "/offsite")
        with self.assertRaisesRegex(PageAccessError, "资料源范围"):
            live_preview(offsite, offsite.homepage, self.root)
        with self.assertRaisesRegex(PageAccessError, "资料源范围"):
            Crawler(offsite, self.root, ImportProgress("offsite", "moved"), self.cancel, self.store).run(GenericHtmlAdapter())


if __name__ == "__main__":
    unittest.main()
