"""Transport selection shared by imports and the reader's live preview."""
from __future__ import annotations

import os
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
from itertools import chain
from pathlib import Path
from typing import Callable

from .browser_session import BrowserSession
from .direct_session import DirectRequestError, DirectSession
from .import_control import BrowserSessionError, ImportInterrupted
from .models import SourceConfig
from .net_guard import UnsafeUrlError, validate_url
from .page_content import (
    AccessDeniedError, EmptyContentError, PageAccessError, PageDocument, PageResponseError, requires_browser,
)
from .stealth_session import StealthSession


def _is_temp_path(path: Path) -> bool:
    import tempfile
    try:
        tmp_root = Path(tempfile.gettempdir()).resolve()
        return path.resolve().is_relative_to(tmp_root)
    except OSError:
        return False


def browser_profile(source: SourceConfig, data_dir: Path, *, cache_dir: Path | None = None) -> Path:
    from .portable import get_local_cache_dir
    try:
        if source.browserProfile:
            profile = Path(source.browserProfile).expanduser().resolve()
        else:
            legacy = (data_dir / "browser-profiles" / source.id).resolve()
            is_unified_portable = (
                (data_dir / ".portable-manifest.json").is_file()
                or (data_dir / "db").is_dir()
                or (data_dir.parent / ".portable-manifest.json").is_file()
            )
            if legacy.exists():
                profile = legacy
            elif cache_dir is not None:
                profile = (Path(cache_dir) / "browser-profiles" / source.id).resolve()
            elif os.environ.get("LEARNING_CACHE_DIR", "").strip() or is_unified_portable:
                profile = (get_local_cache_dir() / "browser-profiles" / source.id).resolve()
            else:
                profile = legacy
    except (ValueError, RuntimeError, OSError) as exc:
        raise BrowserSessionError("请检查浏览器会话目录是否有效") from exc
    project = Path(__file__).resolve().parents[1]
    if profile.is_relative_to(project):
        relative = profile.relative_to(project)
        public = any(relative.is_relative_to(folder) for folder in ("public", "dist"))
        private = relative.is_relative_to("server/data") or "browser-profiles" in relative.parts
        if public or not private:
            raise BrowserSessionError("请将会话放在私有目录或项目以外的缓存目录")
    return profile


def browser_for(source: SourceConfig, data_dir: Path, cancel_event, on_status, *, interactive=True,
                confirm_event=None, skip_event=None) -> BrowserSession:
    kwargs = {"proxy": source.proxy, "interactive": interactive}
    if confirm_event is not None:
        kwargs["confirm_event"] = confirm_event
    if skip_event is not None:
        kwargs["skip_event"] = skip_event
    return BrowserSession(str(browser_profile(source, data_dir)), source.timeout, cancel_event, on_status, **kwargs)


class PageFetcher:
    """One import or preview owns its network clients, rate limit and fallback policy."""

    def __init__(self, source: SourceConfig, data_dir: Path, cancel_event: threading.Event,
                 on_status: Callable[[str, str], None], *, preview=False, on_retry=None, on_fallback=None,
                 resume_browser=False, confirm_event: threading.Event | None = None,
                 skip_event: threading.Event | None = None, on_stealth=None):
        self.source = source
        self.data_dir = data_dir
        self.cancel_event = cancel_event
        self.confirm_event = confirm_event
        self.skip_event = skip_event
        self.on_status = on_status
        self.preview = preview
        self.on_retry = on_retry
        self.on_fallback = on_fallback
        self._start_in_browser = source.starts_in_browser(resume_browser=resume_browser)
        self._switching = threading.Event()
        self.direct = DirectSession(source, self._check_direct)
        self.on_stealth = on_stealth
        self.stealth = StealthSession(source.timeout, source.proxy) if StealthSession.enabled() else None
        self.browser = None
        self._rate_lock = threading.Lock()
        self._last_request = 0.0

    @property
    def can_fallback(self) -> bool:
        return self.source.importMode == "auto" and self.browser is None

    @property
    def parallel_pages(self) -> bool:
        return self.browser is None and self.source.pageConcurrency > 1

    def use_browser(self, reason: PageAccessError | None = None) -> None:
        self.check_cancelled()
        if self.browser is not None:
            return
        if reason is not None:
            if not self.can_fallback:
                raise reason
            if self.on_fallback:
                self.on_fallback(reason)
            self.on_status("running", "正在切换到浏览器会话")
            self.direct.close()
        self.browser = browser_for(self.source, self.data_dir, self.cancel_event, self.on_status,
                                   interactive=not self.preview, confirm_event=self.confirm_event,
                                   skip_event=self.skip_event)

    def with_fallback(self, operation):
        """Retry the complete read, including discovery or extraction, at most once."""
        try:
            return operation()
        except PageAccessError as exc:
            if not self.can_fallback:
                raise
            self.use_browser(exc)
        return operation()

    def _parallel_results(self, process, entries, root):
        """Hand unfinished HTTP reads back to the thread that owns Chromium."""
        deferred = []
        with ThreadPoolExecutor(max_workers=self.source.pageConcurrency) as pool:
            pending = {}
            while True:
                while not deferred and len(pending) < self.source.pageConcurrency:
                    entry = next(entries, None)
                    if entry is None:
                        break
                    self.check_cancelled()
                    pending[pool.submit(process, entry, root)] = entry
                if not pending:
                    break
                finished, _ = wait(pending, return_when=FIRST_COMPLETED)
                for future in finished:
                    entry = pending.pop(future)
                    try:
                        result = future.result()
                    except PageAccessError as exc:
                        if not self.can_fallback:
                            raise
                        if not deferred:
                            reason = exc
                            self._switching.set()
                        deferred.append(entry)
                    else:
                        yield result
        if deferred:
            self._switching.clear()
            self.use_browser(reason)
        return sorted(deferred)

    def page_results(self, process, entries, root):
        """Keep browser navigation on the thread that owns its context."""
        if self.parallel_pages:
            deferred = yield from self._parallel_results(process, entries, root)
            entries = chain(deferred, entries)
            root = None
        for entry in entries:
            try:
                result = process(entry, root)
            except PageAccessError as exc:
                if not self.can_fallback:
                    raise
                self.use_browser(exc)
                root = None
                result = process(entry, root)
            yield result

    def policy_for(self, url: str):
        return self.direct.policy_for(url)

    def check_cancelled(self) -> None:
        if self.cancel_event.is_set():
            raise ImportInterrupted("导入已取消")

    def _check_direct(self) -> None:
        self.check_cancelled()
        if self._switching.is_set():
            raise PageAccessError("当前请求将使用浏览器会话继续")

    def _wait(self, seconds: float):
        if not self.parallel_pages or not self.can_fallback:
            if self.cancel_event.wait(seconds):
                self.check_cancelled()
            return
        # A parallel worker may be waiting for its rate slot or retry while
        # another worker has already encountered an authentication challenge.
        deadline = time.monotonic() + seconds
        while seconds > 0:
            self._switching.wait(min(0.1, seconds))
            self._check_direct()
            seconds = deadline - time.monotonic()

    def _throttle(self):
        if self.preview or not self.source.rateLimit:
            return
        with self._rate_lock:
            delay = self._last_request + self.source.rateLimit - time.monotonic()
            if delay > 0:
                self._wait(delay)
            self._last_request = time.monotonic()

    def _retry_error(self, url: str, exc: Exception, attempt: int) -> Exception | None:
        """Return the terminal error, or schedule another attempt for this URL."""
        self.check_cancelled()
        if isinstance(exc, PageAccessError) and (not self.browser or isinstance(exc, (EmptyContentError, AccessDeniedError))):
            return exc
        if isinstance(exc, PageResponseError) and 400 <= exc.status < 500 and exc.status not in (408, 429):
            return exc
        retries = self.source.retries
        if self.preview:
            if self.can_fallback and isinstance(exc, DirectRequestError):
                return PageAccessError(str(exc))
            if not isinstance(exc, PageResponseError) or exc.status not in (502, 503, 504, 521):
                return exc
            retries = min(1, retries)
        if attempt >= retries:
            return PageAccessError(f"无法抓取 {url}：{exc}")
        if self.on_retry:
            self.on_retry(url, attempt + 1, exc)
        return None

    def _stealth_request(self, url: str, reason: PageAccessError) -> PageDocument | None:
        """Try Scrapling once before bothering the user with an interactive browser."""
        stealth = self.stealth
        if stealth is None or stealth.broken or isinstance(reason, (EmptyContentError, AccessDeniedError)):
            return None
        self.check_cancelled()
        try:
            status, document = stealth.fetch(url)
        except (ImportInterrupted, UnsafeUrlError):
            raise
        except Exception as exc:
            # Missing browser binaries or a crashed driver: stop trying this run.
            stealth.broken = True
            if self.on_stealth:
                self.on_stealth(url, f"隐身抓取不可用，已回退到浏览器会话：{exc}")
            return None
        self.check_cancelled()
        if status >= 400 or requires_browser(document):
            return None  # still a login/verification wall: the interactive browser takes over
        if self.on_stealth:
            self.on_stealth(url, "已通过隐身抓取绕过防护，无需手动登录")
        return document

    def _backoff(self, attempt: int):
        self._wait(0.3 * attempt)

    def _request(
        self,
        url: str,
        *,
        html: bool,
        adapter=None,
        catalog=False,
        referer: str | None = None,
        max_bytes: int | None = None,
    ) -> PageDocument:
        attempt = 0
        while True:
            self.check_cancelled()
            try:
                if not self.browser and not self.preview:
                    if not self.policy_for(url).can_fetch(self.direct.USER_AGENT, url):
                        raise RuntimeError(f"robots.txt 禁止抓取 {url}")
                self._throttle()
                if not self.browser:
                    try:
                        document = self.direct.request(url, html=html, referer=referer, max_bytes=max_bytes)
                    except PageAccessError as exc:
                        document = self._stealth_request(url, exc) if html else None
                        if document is None:
                            raise
                    self.check_cancelled()
                    return document
                if html:
                    scoped = adapter.capture_article_only and not catalog and not self.preview
                    data = self.browser.fetch_html(
                        url, selector=adapter.ready_selector(url), catalog=catalog,
                        article_only=scoped,
                        background_hosts=adapter.background_hosts,
                    )
                    return PageDocument(data, self.browser.page_url, article_only=scoped)
                return PageDocument(self.browser.fetch_resource(url, max_bytes=max_bytes), url)
            except UnsafeUrlError:
                raise
            except (DirectRequestError, PageAccessError) as exc:
                error = self._retry_error(url, exc, attempt)
                if error is not None:
                    raise error
                attempt += 1
                self._backoff(attempt)

    def page(self, adapter, url: str, *, catalog=False) -> PageDocument:
        validate_url(url)
        if not adapter.allows_page(self.source.homepage, url):
            raise ValueError("仅支持资料源范围内的 HTTP/HTTPS 页面")
        document = self._request(url, html=True, adapter=adapter, catalog=catalog)
        if not adapter.allows_page(self.source.homepage, document.url):
            raise PageAccessError("页面跳转到了资料源范围以外，请在导入浏览器中确认访问")
        if document.url != url and not adapter.allows_redirect(url, document.url):
            raise PageAccessError("跳转后的内容与原文不匹配，请确认原文访问权限")
        return document

    def resource(self, url: str, *, referer: str | None = None, max_bytes: int | None = None) -> bytes:
        self.check_cancelled()
        validate_url(url)
        if self.browser:
            cached = self.browser.loaded_image(url, max_bytes=max_bytes)
            if cached:
                return cached
        return self._request(url, html=False, referer=referer, max_bytes=max_bytes).html

    def resources(self, urls: list[str], *, referer: str | None = None, max_bytes: int | None = None):
        # Page navigation stays serial. Only independent resource reads overlap.
        # An explicit request interval applies to every uncached resource.
        if not urls:
            return
        width = min(4, self.source.pageConcurrency)
        if not self.browser or self.source.rateLimit or width == 1:
            for url in urls:
                try:
                    result = self.resource(url, referer=referer, max_bytes=max_bytes)
                except ImportInterrupted:
                    raise
                except UnsafeUrlError as exc:
                    result = exc
                except PageResponseError as exc:
                    # The transport already handled authentication and retries.
                    result = exc
                except RuntimeError as exc:
                    if isinstance(exc, PageAccessError) and self.can_fallback:
                        raise
                    result = exc
                yield url, result
            return

        # Drain the current round first. Transient failures share one backoff
        # and the same bounded pool instead of serializing every failed image.
        attempt = 0
        while urls:
            retry = []
            with closing(self.browser.iter_resources(urls, width, max_bytes=max_bytes)) as resources:
                for url, result in resources:
                    self.check_cancelled()
                    if isinstance(result, UnsafeUrlError):
                        yield url, result
                        continue
                    if isinstance(result, PageAccessError):
                        if "资源体积超过上限" in str(result):
                            yield url, result
                            continue
                        result = self._retry_error(url, result, attempt)
                        if result is None:
                            retry.append(url)
                            continue
                    yield url, result
            if not retry:
                return
            urls = retry
            attempt += 1
            self._backoff(attempt)

    def __enter__(self):
        if self._start_in_browser:
            self.use_browser()
        return self

    def __exit__(self, *_):
        try:
            self.direct.close()
        finally:
            if self.browser:
                self.browser.close()
