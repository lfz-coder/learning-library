"""Wait for an article or a catalog without treating login pages as content."""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from pathlib import Path

from .access_rules import is_denial_page
from .browser_access import AccessWait, blocked, preview_blocked
from .browser_network import BrowserNetwork
from .import_control import BrowserSessionError
from .page_content import (
    BROWSER_RULES, AccessDeniedError, EmptyContentError, PageAccessError, PageResponseError,
)


_INSPECT_PAGE = Path(__file__).with_name("inspect_page.js").read_text(encoding="utf-8")


@dataclass
class _RenderWait:
    """Require two matching DOM probes separated by a quiet interval."""

    timeout: float
    quiet: float
    start: float
    signature: list | None = None
    stable_since: float = 0.0

    def remaining(self):
        return self.start + self.timeout - time.monotonic()

    def quiet_remaining(self, activity, now):
        # Both a delayed initial paint and the last XHR can append to an
        # already populated selector. Only extend the first quiet period.
        return max(self.stable_since + self.quiet, activity.last_initial_response + 0.5,
                   self.start + min(0.5, self.timeout / 2)) - now

    def capture(self, activity, now):
        if self.signature is not None and not activity.pending and self.quiet_remaining(activity, now) <= 0:
            return self.signature

    def settled(self, state, activity, now):
        if not state["ready"]:
            self.signature = None
        elif self.signature != state["signature"]:
            self.signature = state["signature"]
            self.stable_since = now
        elif "html" in state:
            return self.capture(activity, now) is not None
        return False

    async def wait_for_change(self, activity, remaining):
        if activity.pending:
            await activity.wait_for_data(remaining)
            return
        now = time.monotonic()
        if self.signature is None:
            interval = 0.2
        else:
            interval = max(0, self.quiet_remaining(activity, now))
            # A framework may defer painting until after the response callback.
            if activity.last_initial_response > self.stable_since:
                interval = min(interval, 0.2)
        await asyncio.sleep(min(interval, remaining))

    def timed_out(self, url, activity):
        if activity.status >= 400:
            raise PageResponseError(activity.status, url)
        if activity.pending or self.signature is not None:
            raise PageAccessError(f"页面仍在加载，等待正文稳定超时：{url}")
        raise EmptyContentError(url)


class BrowserPage:
    def __init__(self, page):
        self.page = page
        self.network = BrowserNetwork(page)
        self._popup_closed = False
        self._popup_opened = False
        self._navigation = 0
        self.captured_url = ""
        # A link with rel=noopener only emits the context-level page event.
        page.context.on("page", self._popup)

    def _popup(self, popup):
        # OAuth providers can finish in a separate tab without navigating the opener.
        navigation = self._navigation
        self._popup_opened = True

        def closed(_):
            if navigation == self._navigation:
                self._popup_closed = True
        popup.once("close", closed)

    async def _navigate(self, url, timeout=None):
        self._navigation += 1
        self.network.reset()
        self._popup_closed = False
        self._popup_opened = False
        # During login the caller's single deadline covers the navigation.
        await self.page.goto(url, wait_until="commit", timeout=0 if timeout is None else timeout * 1000)

    async def _inspect(self, options, capture):
        try:
            return await self.page.evaluate(_INSPECT_PAGE, {
                **options, "capture": capture, "pendingData": bool(self.network.pending),
            })
        except Exception as exc:
            # A redirect can destroy the JS context between two consecutive probes.
            if "Execution context was destroyed" in str(exc) or "Cannot find context" in str(exc):
                return None
            raise

    def _response_pending(self, url, state, elapsed, timeout, interactive):
        status = self.network.status
        if status < 400:
            if not is_denial_page(state["title"], state["heading"], state["text"], state["content"]):
                return False
            # A gateway can serve an HTTP 200 interstitial and redirect via JS.
            if elapsed >= min(1.5, timeout / 2):
                if not interactive:
                    raise BrowserSessionError("网站限制了后台预览，请点击「开始在线导入」，在导入浏览器中打开原文。")
                raise AccessDeniedError(url)
            return True
        # A script-only challenge can replace itself with an HTTP 200 document.
        grace = min(6, timeout * 0.75) if status in (521, 503) else 1.5
        if status not in (401, 403, 429, 521, 503) or elapsed > grace:
            if not interactive and status in (401, 403, 521):
                raise BrowserSessionError(
                    f"网站限制了后台预览（HTTP {status}），请点击「开始在线导入」，在导入浏览器中打开原文。"
                )
            raise PageResponseError(status, url)
        return True

    async def read(self, url, *, selector, catalog, timeout, login_timeout, interactive, on_status,
                   article_only=False, background_hosts=frozenset(), confirm_event=None, skip_event=None):
        options = {**BROWSER_RULES, "required": selector, "catalog": catalog, "articleOnly": article_only}
        self.network.background_hosts = background_hosts
        self.captured_url = ""
        await self._navigate(url, timeout)
        render = _RenderWait(timeout, min(0.2 if selector else 0.5, timeout / 2), time.monotonic())
        access = None
        while True:
            now = time.monotonic()
            if self.page.is_closed():
                raise BrowserSessionError("导入浏览器已关闭，请重试导入")
            remaining = access.remaining() if access and access.waiting else render.remaining()
            if remaining <= 0:
                render.timed_out(url, self.network)

            generation = self.network.generation
            capture = render.capture(self.network, now)
            try:
                state = await asyncio.wait_for(self._inspect(options, capture), timeout=remaining)
            except asyncio.TimeoutError:
                continue
            if state is None or generation != self.network.generation:
                render.signature = None
                await asyncio.sleep(0.08)
                continue
            restricted = blocked(state)
            if restricted:
                if not interactive:
                    raise preview_blocked(state)
                access = access or AccessWait(
                    url, login_timeout, on_status, confirm_event=confirm_event, skip_event=skip_event,
                )
                access.prompt(state)
                options["compareTeaser"] = access.teaser is not None

            if access:
                # A redirect can arrive after the form disappears, during
                # an intermediate loading screen or the final quiet period.
                if restricted or not access.accessible(state, self.network.status):
                    render.signature = None
                    if self._popup_opened:
                        state["interacted"] = True
                        self._popup_opened = False
                    await access.wait_for_user(state, self.page.context, self._popup_closed, self._navigate, timeout)
                    continue
                if access.waiting and render.signature is None:
                    render.start = now
                # A transient status message can replace the teaser for one
                # probe. Keep comparing it through the stable HTML capture.
                if not access.requires_new_content:
                    access.resume()
                else:
                    render.quiet = 0.5

            if self._response_pending(url, state, now - render.start, timeout, interactive):
                render.signature = None
            elif render.settled(state, self.network, time.monotonic()):
                if access:
                    access.resume()
                    access.check_landing(state, selector)
                self.captured_url = state["url"]
                return b"\xef\xbb\xbf" + state["html"].encode("utf-8")
            remaining = access.remaining() if access and access.waiting else render.remaining()
            await render.wait_for_change(self.network, max(0, remaining))
