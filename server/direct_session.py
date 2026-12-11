"""Cancellable HTTP transport with private, reusable connections per import."""
from __future__ import annotations

import asyncio
import os
import re
import ssl
import threading
from functools import lru_cache
from urllib.parse import urljoin, urlparse
from urllib.robotparser import RobotFileParser

import aiohttp
import certifi

try:
    from curl_cffi.requests import AsyncSession as CurlAsyncSession
    from curl_cffi.requests.errors import RequestsError as CurlRequestsError
except ImportError:
    CurlAsyncSession = None
    CurlRequestsError = None

from .import_control import cancellable
from .models import SourceConfig
from .page_content import PageAccessError, PageDocument, PageResponseError, requires_browser, validate_resource


class DirectRequestError(RuntimeError):
    """A transient HTTP or network error that can be retried."""


_CHARSET_RE = re.compile(r"charset\s*=\s*['\"]?([^\s;'\"]+)", re.IGNORECASE)


def _ca_bundle() -> str:
    return os.getenv("REQUESTS_CA_BUNDLE") or os.getenv("CURL_CA_BUNDLE") or certifi.where()


@lru_cache(maxsize=1)
def _tls_context():
    bundle = _ca_bundle()
    if os.path.isdir(bundle):
        return ssl.create_default_context(capath=bundle)
    return ssl.create_default_context(cafile=bundle)


def _parse_content_type(header: str) -> tuple[str, str | None]:
    media_type = header.split(";", 1)[0].strip().lower() if header else ""
    match = _CHARSET_RE.search(header or "")
    return media_type, match.group(1).strip() if match else None


class DirectSession:
    USER_AGENT = (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/136.0.0.0 Safari/537.36"
    )
    DEFAULT_HEADERS = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Upgrade-Insecure-Requests": "1",
    }
    CURL_HEADERS = {
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }

    def __init__(self, source: SourceConfig, check_cancelled=lambda: None):
        self.source = source
        self.check_cancelled = check_cancelled
        self._policies: dict[str, RobotFileParser] = {}
        self._policy_locks: dict[str, threading.Lock] = {}
        self._lock = threading.Lock()
        self._loop = None
        self._session = None
        self._backend: str | None = None
        self._thread = None

    @staticmethod
    def _prefer_curl_cffi() -> bool:
        if CurlAsyncSession is None:
            return False
        backend = os.getenv("LEARNING_LIBRARY_HTTP_BACKEND", "auto").strip().lower()
        return backend != "aiohttp"

    def _start(self):
        # All HTTP workers share one connection pool and cookie jar. Their HTML
        # parsing and disk writes run outside this loop.
        with self._lock:
            if self._loop is None:
                self._loop = asyncio.new_event_loop()
                self._thread = threading.Thread(target=self._loop.run_forever, daemon=True, name="import-http")
                self._thread.start()
            return self._loop

    async def _download(self, url):
        if self._session is None:
            if self._prefer_curl_cffi():
                bundle = _ca_bundle()
                verify = bundle if os.path.isfile(bundle) else True
                self._session = CurlAsyncSession(
                    impersonate="chrome",
                    headers=self.CURL_HEADERS,
                    timeout=self.source.timeout,
                    max_clients=max(1, self.source.pageConcurrency),
                    verify=verify,
                )
                self._backend = "curl_cffi"
            else:
                self._session = aiohttp.ClientSession(
                    headers=self.DEFAULT_HEADERS,
                    timeout=aiohttp.ClientTimeout(total=self.source.timeout),
                    connector=aiohttp.TCPConnector(ssl=_tls_context(), limit=self.source.pageConcurrency),
                    cookie_jar=aiohttp.CookieJar(unsafe=True),
                    trust_env=True,
                )
                self._backend = "aiohttp"

        if self._backend == "curl_cffi":
            response = await self._session.get(url, proxy=self.source.proxy or None)
            content_type, charset = _parse_content_type(response.headers.get("content-type", ""))
            document = PageDocument(response.content, str(response.url), charset)
            return response.status_code, content_type, document

        async with self._session.get(url, proxy=self.source.proxy or None) as response:
            document = PageDocument(await response.read(), str(response.url), response.charset)
            return response.status, response.content_type, document

    def _get(self, url):
        self.check_cancelled()
        loop = self._start()
        operation = cancellable(self._download(url), self.check_cancelled)
        transport_errors: tuple[type[BaseException], ...] = (aiohttp.ClientError, asyncio.TimeoutError)
        if CurlRequestsError is not None:
            transport_errors = (*transport_errors, CurlRequestsError)
        try:
            return asyncio.run_coroutine_threadsafe(operation, loop).result()
        except transport_errors as exc:
            is_timeout = isinstance(exc, asyncio.TimeoutError) or "timed out" in str(exc).lower()
            detail = "请求超时" if is_timeout else str(exc)
            raise DirectRequestError(f"请求失败 {url}：{detail}") from exc

    def policy_for(self, url: str) -> RobotFileParser:
        origin = urljoin(url, "/robots.txt")
        with self._lock:
            lock = self._policy_locks.setdefault(origin, threading.Lock())
        # A slow CDN's robots.txt must not block unrelated chapter requests.
        with lock:
            if origin in self._policies:
                return self._policies[origin]
            policy = RobotFileParser(origin)
            status, _, document = self._get(origin)
            if status in (401, 403) and urlparse(url).netloc.lower() == urlparse(self.source.homepage).netloc.lower():
                policy.disallow_all = True
            elif status in (401, 403, 404, 410):
                policy.allow_all = True
            else:
                self._check_response(status, origin)
                policy.parse(document.html.decode("utf-8", "replace").splitlines())
            self._policies[origin] = policy
            return policy

    @staticmethod
    def _check_response(status: int, url: str):
        if status >= 500 or status in (408, 429):
            raise DirectRequestError(f"页面返回 HTTP {status}：{url}")
        if status >= 400:
            raise RuntimeError(f"页面返回 HTTP {status}：{url}")

    def request(self, url: str, *, html: bool) -> PageDocument:
        status, content_type, document = self._get(url)
        if status in (401, 403, 429, 521) or (html and status == 503 and requires_browser(document)):
            raise PageAccessError(f"页面需要浏览器访问（HTTP {status}）：{url}")
        if not html and 400 <= status < 500 and status != 408:
            raise PageResponseError(status, url)
        self._check_response(status, url)
        if html and requires_browser(document):
            raise PageAccessError(f"页面需要浏览器验证或动态渲染：{url}")
        if not html:
            validate_resource(document.html, content_type, url)
        return document

    def fetch(self, url: str, *, html: bool = True) -> tuple[bytes, str]:
        document = self.request(url, html=html)
        return document.html, document.url

    def close(self) -> None:
        if self._loop is None:
            return
        try:
            if self._session is not None:
                asyncio.run_coroutine_threadsafe(self._session.close(), self._loop).result()
        finally:
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._thread.join()
            self._loop.close()
            self._session = self._loop = self._thread = None
