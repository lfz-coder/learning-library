import os
import sys
import types
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from server.fetching import PageFetcher
from server.models import SourceConfig
from server.page_content import PageAccessError, PageDocument
from server.stealth_session import StealthSession

ARTICLE = ("<html><body><article><h1>标题</h1>" + "<p>这是一段足够长的正文内容。</p>" * 20 + "</article></body></html>").encode()
WALL = "<html><body><form><input type=password></form>请先登录</body></html>".encode()


def fake_scrapling(status=200, body=ARTICLE, error=None):
    class StealthyFetcher:
        calls = []

        @classmethod
        def fetch(cls, url, headless=True, network_idle=False, solve_cloudflare=False, timeout=30000):
            cls.calls.append(dict(url=url, headless=headless, solve_cloudflare=solve_cloudflare, timeout=timeout))
            if error:
                raise error
            return types.SimpleNamespace(status=status, body=body, url=url)

    module = types.ModuleType("scrapling")
    fetchers = types.ModuleType("scrapling.fetchers")
    fetchers.StealthyFetcher = StealthyFetcher
    module.fetchers = fetchers
    return {"scrapling": module, "scrapling.fetchers": fetchers}, StealthyFetcher


class StealthFallbackTests(unittest.TestCase):
    def fetcher(self, **kwargs):
        source = SourceConfig("s", "S", "https://example.com/a", timeout=5, importMode="auto")
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        statuses = []
        fetcher = PageFetcher(source, Path(directory.name), Event(), lambda *a: None, preview=True,
                              on_stealth=lambda url, message: statuses.append(message), **kwargs)
        self.addCleanup(fetcher.direct.close)
        return fetcher, statuses

    def blocked(self, fetcher):
        return patch.object(fetcher.direct, "request", side_effect=PageAccessError("页面需要浏览器访问（HTTP 403）"))

    def test_disabled_by_env_or_missing_package(self):
        with patch.dict(os.environ, {"LEARNING_LIBRARY_STEALTH": "off"}):
            self.assertFalse(StealthSession.enabled())
        with patch.dict(os.environ, {"LEARNING_LIBRARY_STEALTH": "auto"}), \
                patch("importlib.util.find_spec", return_value=None):
            self.assertFalse(StealthSession.enabled())

    def test_challenge_is_passed_without_starting_the_interactive_browser(self):
        modules, fetcher_cls = fake_scrapling()
        with patch.dict(sys.modules, modules), patch.dict(os.environ, {"LEARNING_LIBRARY_STEALTH": "auto"}), \
                patch.object(StealthSession, "enabled", return_value=True):
            fetcher, statuses = self.fetcher()
            with self.blocked(fetcher), patch.object(fetcher, "use_browser") as browser:
                document = fetcher._request("https://example.com/a", html=True)
        self.assertIn("正文内容", document.html.decode())
        browser.assert_not_called()
        self.assertEqual(fetcher_cls.calls[0]["solve_cloudflare"], True)
        self.assertEqual(fetcher_cls.calls[0]["timeout"], 5000)
        self.assertTrue(statuses)

    def test_login_wall_still_falls_back_to_the_interactive_browser(self):
        modules, _ = fake_scrapling(body=WALL)
        with patch.dict(sys.modules, modules), patch.object(StealthSession, "enabled", return_value=True):
            fetcher, _ = self.fetcher()
            with self.blocked(fetcher), self.assertRaises(PageAccessError):
                fetcher._request("https://example.com/a", html=True)

    def test_http_error_status_is_not_accepted(self):
        modules, _ = fake_scrapling(status=403)
        with patch.dict(sys.modules, modules), patch.object(StealthSession, "enabled", return_value=True):
            fetcher, _ = self.fetcher()
            with self.blocked(fetcher), self.assertRaises(PageAccessError):
                fetcher._request("https://example.com/a", html=True)

    def test_missing_browser_binaries_disable_stealth_for_the_run(self):
        modules, fetcher_cls = fake_scrapling(error=RuntimeError("browser not installed"))
        with patch.dict(sys.modules, modules), patch.object(StealthSession, "enabled", return_value=True):
            fetcher, statuses = self.fetcher()
            with self.blocked(fetcher):
                for _ in range(2):
                    with self.assertRaises(PageAccessError):
                        fetcher._request("https://example.com/a", html=True)
        self.assertEqual(len(fetcher_cls.calls), 1)
        self.assertTrue(fetcher.stealth.broken)
        self.assertIn("不可用", statuses[0])

    def test_resources_never_use_stealth(self):
        modules, fetcher_cls = fake_scrapling()
        with patch.dict(sys.modules, modules), patch.object(StealthSession, "enabled", return_value=True):
            fetcher, _ = self.fetcher()
            with self.blocked(fetcher), self.assertRaises(PageAccessError):
                fetcher._request("https://example.com/a.png", html=False)
        self.assertEqual(fetcher_cls.calls, [])


if __name__ == "__main__":
    unittest.main()
