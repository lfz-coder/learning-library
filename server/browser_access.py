"""One login or verification interval, from the first prompt to the original article."""
from __future__ import annotations

import asyncio
import threading
import time
from dataclasses import dataclass, field
from typing import Callable
from urllib.parse import urldefrag, urlsplit

from .access_rules import is_auth_dialog, is_auth_wall
from .import_control import BrowserSessionError, ImportInterrupted, PageSkipped


def blocked(state) -> bool:
    if state["readGate"]:
        return True
    wall = is_auth_wall(state["url"], state["title"], state["text"], state["controls"],
                        state["content"], heading=state["heading"], has_form=state["hasForm"])
    return wall or any(map(is_auth_dialog, state["dialogs"]))


def preview_blocked(state) -> BrowserSessionError:
    if state["readGate"]:
        return BrowserSessionError("当前仅能预览部分内容，请点击「开始在线导入」，登录有全文权限的账号")
    return BrowserSessionError("请点击「开始在线导入」，在弹出的浏览器中完成登录或验证")


@dataclass
class AccessWait:
    """Keep the deadline, teaser and session signals together across redirects."""

    url: str
    login_timeout: float
    on_status: Callable[[str, str], None]
    confirm_event: threading.Event | None = None
    skip_event: threading.Event | None = None
    started: float = field(default_factory=time.monotonic, init=False)
    teaser: int | None = None
    landing: str | None = None
    _returned_to_original: bool = False
    waiting: bool = False
    full_text: bool = False
    _cookies: dict[int, tuple[int, bool]] | None = None
    _next_check: float = 0.0
    _last_changes: set[int] = field(default_factory=set)
    _checked_passive_change: bool = False
    _pending_storage_change: bool = False

    def prompt(self, state):
        # The overlay can arrive before the excerpt. Keep the first meaningful
        # fingerprint, even if the full article paints just before it disappears.
        if self.teaser is None and (state["readGate"] or state["dialogs"]):
            self.teaser = state.get("textHash")
        if self.waiting and (self.full_text or not state["readGate"]):
            return
        self.waiting = True
        self.full_text = self.full_text or state["readGate"]
        if self.full_text:
            title = " ".join(state["title"].split())[:80]
            article = f"《{title}》" if title else "当前文章"
            if self.confirm_event is not None:
                prompt = f"请在弹出的 Chrome 窗口登录有全文权限的账号查看{article}，完成后点击「我已登录，继续导入」（不会自动刷新打断您）。"
            else:
                prompt = f"请在导入浏览器中登录有全文权限的账号，确认能完整阅读{article}。"
        else:
            if self.confirm_event is not None:
                prompt = "请在弹出的 Chrome 窗口完成登录或验证，完成后点击「我已登录，继续导入」（不会自动刷新打断您）。"
            else:
                prompt = "请在导入浏览器中完成登录或验证。"
        if self.confirm_event is not None:
            # Manual confirmation never auto-continues, but the deadline still applies.
            seconds = max(1, round(self.remaining()))
            duration = f"{-(-seconds // 60)} 分钟" if seconds >= 60 else f"{seconds} 秒"
            self.on_status("waiting_login", prompt + f"最多等待 {duration}，超时后请重试。")
            return
        remaining = max(1, round(self.remaining()))
        duration = f"{remaining // 60} 分钟" if remaining % 60 == 0 else f"{remaining} 秒"
        self.on_status("waiting_login", prompt + f"完成后将自动继续，最多等待 {duration}。")

    def resume(self):
        if self.waiting:
            self.remaining()
            self.waiting = False
            self.on_status("running", "正在重新检查原文")

    def accessible(self, state, status):
        current = urldefrag(state["url"])[0]
        if current != urldefrag(self.url)[0] or status >= 400:
            self.landing = current
            if not self._returned_to_original:
                return False
        # Dismissing a subscription overlay alone must not unlock the excerpt.
        if not self.requires_new_content:
            return True
        return state["ready"] and (self.teaser is None or state.get("textHash") not in (None, self.teaser))

    @property
    def requires_new_content(self) -> bool:
        return self.full_text or self.teaser is not None

    def check_landing(self, state, selector):
        if not self.landing or urldefrag(state["url"])[0] != self.landing:
            return
        path = urlsplit(self.landing).path.rstrip("/")
        if path == urlsplit(self.url).path.rstrip("/"):
            return
        if path.rsplit("/", 1)[-1].lower() in {"dashboard", "account", "profile"} or (
            not selector and not state["article"]
        ):
            raise BrowserSessionError("登录后仍停留在跳转页，请确认原文访问权限后重试")

    def timeout_error(self):
        action = "请确认账号有全文访问权限" if self.full_text else "请重试并在导入窗口完成验证"
        return BrowserSessionError(f"等待登录或验证超时，{action}：{self.url}")

    def remaining(self):
        seconds = self.started + self.login_timeout - time.monotonic()
        if seconds <= 0:
            raise self.timeout_error()
        return seconds

    async def _fingerprints(self, context):
        # Compare only cookies applicable to the article, including HttpOnly.
        # Fingerprints live for this wait only and never enter page JS or logs.
        cookies = await context.cookies([self.url])
        return {hash((c["domain"], c["path"], c["name"])): (hash(c["value"]), c["httpOnly"])
                for c in cookies}

    async def _session_changed(self, context):
        now = time.monotonic()
        if now < self._next_check:
            return False
        current = await self._fingerprints(context)
        previous, self._cookies = self._cookies, current
        self._next_check = now + (1 if previous is None else 2)
        if previous is None:
            return False
        changed = {key for key in previous.keys() | current.keys() if previous.get(key) != current.get(key)}
        # Do not let a rolling cookie cause a reload on every poll.
        new_changes = changed - self._last_changes
        self._last_changes = changed
        if not new_changes:
            return False
        # Analytics scripts can set a different group of cookies after every
        # page load. Allow one speculative reload until a user interacts, a
        # login tab opens or a server-only cookie signals a session update.
        server_update = any(current[key][1] for key in new_changes if key in current)
        if self._checked_passive_change and not server_update:
            return False
        self._checked_passive_change = True
        return True

    async def _check_session(self, state, context, popup_closed, navigate):
        if self.skip_event is not None and self.skip_event.is_set():
            self.skip_event.clear()
            raise PageSkipped(self.url)
        if self.confirm_event is not None:
            if self.confirm_event.is_set():
                self.confirm_event.clear()
                self._pending_storage_change = False
                self._returned_to_original = True
                self.waiting = False
                self.on_status("running", "正在重新检查原文")
                await navigate(self.url)
                self._cookies = await self._fingerprints(context)
                self._next_check = time.monotonic() + 1
            # In manual-confirm mode, never speculatively reload the page on
            # cookie or navigation noise while the user is signing in.
            return
        # Establish the baseline even if the login form starts with autofocus.
        # Keep subsequent changes pending until the user finishes editing.
        if self._cookies is None:
            await self._session_changed(context)
        if state["interacted"] or state["editing"]:
            self._checked_passive_change = False
            self._last_changes.clear()
        # A same-origin login tab can update local storage without setting
        # any cookies or closing. Defer the refresh until editing has ended.
        if state["storageChanged"] and len(context.pages) > 1:
            self._pending_storage_change = True
        if state["editing"]:
            return
        # Never speculatively reload while the user has an in-page login/QR
        # modal open in the same tab or is still on a separate login page (e.g. passport.*).
        has_auth_dialog = len(context.pages) <= 1 and any(map(is_auth_dialog, state.get("dialogs") or ()))
        current_url = state.get("url") or ""
        on_other_auth_page = bool(current_url) and urldefrag(current_url)[0] != urldefrag(self.url)[0] and blocked(state)
        # An earlier refresh prompted by an analytics cookie does not count
        # as returning from the account page after the user actually signs in.
        returning = self.landing is not None and not self._returned_to_original
        refresh = popup_closed or self._pending_storage_change or returning
        if not refresh and (has_auth_dialog or on_other_auth_page):
            return
        if refresh or await self._session_changed(context):
            self._pending_storage_change = False
            await navigate(self.url)
            if returning:
                self._returned_to_original = True
            # Include Set-Cookie from the navigation in the baseline. An
            # actual login later in this tab must not be lost in startup noise.
            self._cookies = await self._fingerprints(context)
            self._next_check = time.monotonic() + 1

    async def wait_for_user(self, state, context, popup_closed, navigate, timeout):
        # A slow reload at the deadline must end this login, not turn into a
        # retryable network timeout that starts another full login interval.
        remaining = self.remaining()
        try:
            check = self._check_session(state, context, popup_closed, navigate)
            await asyncio.wait_for(check, min(remaining, timeout))
        except asyncio.TimeoutError as exc:
            if timeout < remaining:
                raise BrowserSessionError(f"验证期间重新读取原文超时，请重试导入：{self.url}") from exc
            raise self.timeout_error() from exc
        except (ImportInterrupted, PageSkipped):
            raise
        except Exception as exc:
            # A failed login redirect must not become a fresh page retry with
            # another five-minute wait, or expose an OAuth URL in diagnostics.
            raise BrowserSessionError("验证期间无法重新读取原文，请确认导入浏览器和网络连接后继续导入") from exc
        interval = 0.35 if time.monotonic() - self.started < 5 else 1
        await asyncio.sleep(min(interval, self.remaining()))
