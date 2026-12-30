"""A persistent Chromium context with a synchronous, cancellable import interface."""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Callable, Mapping

from .browser_page import BrowserPage
from .import_control import BrowserSessionError, cancellable
from .net_guard import (
    MAX_REDIRECTS,
    REDIRECT_STATUSES,
    UnsafeUrlError,
    validate_proxy_url,
    validate_redirect_target,
    validate_url,
)
from .page_content import PageAccessError, PageResponseError, validate_resource
from .runtime_tools import local_chromium_cache_dir, resolve_bundled_chromium

try:
    from playwright.async_api import Error as PlaywrightError, async_playwright
    from playwright.sync_api import sync_playwright
except ImportError:  # Direct HTTP imports can run independently.
    sync_playwright = async_playwright = None
    PlaywrightError = Exception


class BrowserSession:
    LOGIN_TIMEOUT = 300
    DISK_CACHE_BYTES = 64 * 1024 * 1024
    _profiles: dict[Path, BrowserSession] = {}
    _profile_lock = threading.Lock()
    _dependency_lock = threading.Lock()
    _executable: Path | None = None
    _channel: str | None = None
    _source: str = ""

    @staticmethod
    def _find_system_browser(
        *,
        platform_name: str | None = None,
        env: Mapping[str, str] | None = None,
        home_dir: Path | None = None,
    ) -> tuple[Path, str | None] | None:
        env_map = env if env is not None else os.environ
        plat = platform_name or sys.platform
        home = home_dir or Path.home()
        override = (env_map.get("LEARNING_LIBRARY_BROWSER_CHANNEL") or "").strip().lower()
        if override == "chromium":
            return None

        candidates: list[tuple[Path, str | None]] = []
        if plat == "darwin":
            mac_entries = [
                (Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), "chrome"),
                (home / "Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "chrome"),
                (Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"), "msedge"),
                (home / "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "msedge"),
                (Path("/Applications/Chromium.app/Contents/MacOS/Chromium"), None),
                (home / "Applications/Chromium.app/Contents/MacOS/Chromium", None),
            ]
            candidates.extend(mac_entries)
        elif plat.startswith("linux"):
            path_val = env_map.get("PATH") if env is not None else None
            for name, channel in (
                ("google-chrome", "chrome"),
                ("google-chrome-stable", "chrome"),
                ("microsoft-edge", "msedge"),
                ("microsoft-edge-stable", "msedge"),
                ("chromium", None),
                ("chromium-browser", None),
            ):
                found = shutil.which(name, path=path_val)
                if found:
                    candidates.append((Path(found), channel))
        elif plat in ("win32", "nt"):
            win_bases: list[Path] = []
            for env_key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
                base = (env_map.get(env_key) or "").strip()
                if base:
                    win_bases.append(Path(base))
            for base in win_bases:
                candidates.append((base / "Google" / "Chrome" / "Application" / "chrome.exe", "chrome"))
            for base in win_bases:
                candidates.append((base / "Microsoft" / "Edge" / "Application" / "msedge.exe", "msedge"))

        if override in ("chrome", "msedge"):
            candidates = [item for item in candidates if item[1] == override]

        for path, channel in candidates:
            if path.is_file() and (plat in ("win32", "nt") or os.access(path, os.X_OK)):
                return path, channel
        return None

    @classmethod
    def _find_system_chrome(cls) -> Path | None:
        found = cls._find_system_browser()
        return found[0] if found is not None else None

    @classmethod
    def browser_status(
        cls,
        *,
        platform_name: str | None = None,
        env: Mapping[str, str] | None = None,
        home_dir: Path | None = None,
    ) -> dict[str, Any]:
        """Report detected browser binary/channel without launching a browser."""
        env_map = env if env is not None else os.environ
        plat = platform_name or sys.platform
        cache_dir = local_chromium_cache_dir(env=env_map, platform_name=plat)
        bundled = resolve_bundled_chromium(env=env_map, platform_name=plat)
        if bundled is not None:
            return {
                "available": True,
                "source": "bundled",
                "channel": None,
                "executable": str(bundled),
                "cacheDir": str(cache_dir),
                "canInstallOnDemand": sync_playwright is not None,
            }
        system = cls._find_system_browser(platform_name=plat, env=env_map, home_dir=home_dir)
        if system is not None:
            return {
                "available": True,
                "source": "system",
                "channel": system[1],
                "executable": str(system[0]),
                "cacheDir": str(cache_dir),
                "canInstallOnDemand": sync_playwright is not None,
            }
        return {
            "available": False,
            "source": "none",
            "channel": None,
            "executable": None,
            "cacheDir": str(cache_dir),
            "canInstallOnDemand": sync_playwright is not None,
            "installHint": "未检测到系统 Chrome / Edge 或内置 Chromium，可一键下载 Playwright Chromium 到本机缓存目录。",
        }

    @classmethod
    def install_chromium_to_cache(
        cls,
        *,
        env: Mapping[str, str] | None = None,
        timeout: float = 600.0,
    ) -> dict[str, Any]:
        """Trigger on-demand Playwright Chromium download into the OS local cache directory."""
        if sync_playwright is None:
            raise BrowserSessionError("缺少 Playwright 运行时，无法下载 Chromium")
        env_map = dict(os.environ if env is None else env)
        cache_dir = local_chromium_cache_dir(env=env_map)
        cache_dir.mkdir(parents=True, exist_ok=True)
        env_map["PLAYWRIGHT_BROWSERS_PATH"] = str(cache_dir)
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "playwright", "install", "chromium"],
                env=env_map,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise BrowserSessionError(f"下载 Chromium 失败：{exc}") from exc
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()[-300:]
            raise BrowserSessionError(f"下载 Chromium 失败（退出码 {proc.returncode}）：{detail}")
        resolved = resolve_bundled_chromium(env=env_map)
        with cls._dependency_lock:
            cls._executable = resolved
            cls._channel = None
            cls._source = "cached" if resolved else ""
        return {
            "ok": resolved is not None,
            "cacheDir": str(cache_dir),
            "executable": str(resolved) if resolved else None,
        }

    def __init__(self, profile: str, timeout: int, cancel_event, on_status: Callable[[str, str], None],
                 headless: bool | None = None, *, proxy: str = "", interactive: bool = True,
                 confirm_event=None, skip_event=None):
        self.profile = Path(profile).expanduser().resolve()
        self.timeout = timeout
        self.cancel_event = cancel_event
        self.confirm_event = confirm_event
        self.skip_event = skip_event
        self.on_status = on_status
        self.headless = not interactive if headless is None else headless
        self.proxy = validate_proxy_url(proxy) if proxy else ""
        self.interactive = interactive
        self._loop = None
        self._playwright = None
        self._context = None
        self._reader: BrowserPage | None = None
        self._cache = None
        self._owns_profile = False
        self._blocked_navigation_error: UnsafeUrlError | None = None

    @classmethod
    def dependency_error(cls) -> str | None:
        if sync_playwright is None or async_playwright is None:
            return "浏览器导入需要 Playwright，请运行 python3 -m pip install -r server/requirements.txt"
        try:
            with cls._dependency_lock:
                # 1. Explicit LEARNING_CHROMIUM_PATH, Full-package bundled Chromium, or local cache
                bundled = resolve_bundled_chromium()
                if bundled is not None:
                    cls._executable = bundled
                    cls._channel = None
                    cls._source = "bundled"
                    return None
                # 2. System Chrome / Edge / Chromium (goes through _find_system_chrome for compatibility)
                sys_path = cls._find_system_chrome()
                if sys_path is not None:
                    detected = cls._find_system_browser()
                    if detected is not None and detected[0] == sys_path:
                        cls._executable, cls._channel = detected
                    else:
                        low_name = sys_path.name.lower()
                        cls._executable = sys_path
                        cls._channel = "msedge" if "edge" in low_name else "chrome"
                    cls._source = "system"
                    return None
                # 3. Default Playwright-managed Chromium
                if cls._executable is None or not cls._executable.is_file():
                    with sync_playwright() as playwright:
                        cls._executable = Path(playwright.chromium.executable_path)
                        cls._channel = None
                        cls._source = "playwright"
                if not cls._executable.is_file() or (os.name != "nt" and not os.access(cls._executable, os.X_OK)):
                    cache_dir = local_chromium_cache_dir()
                    return (
                        "未检测到系统 Chrome / Edge 或内置 Chromium。"
                        f"请安装 Google Chrome / Microsoft Edge，或按需下载 Chromium 至本机缓存目录（{cache_dir}）："
                        "PLAYWRIGHT_BROWSERS_PATH=<cacheDir> python3 -m playwright install chromium"
                    )
        except Exception as exc:
            return f"浏览器运行环境不可用：{exc}"
        return None

    def _check_cancelled(self):
        if self.cancel_event.is_set():
            raise BrowserSessionError("导入已取消")

    def _acquire_profile(self):
        deadline = time.monotonic() + self.timeout
        while True:
            self._check_cancelled()
            with self._profile_lock:
                owner = self._profiles.get(self.profile)
                if owner is None:
                    self._profiles[self.profile] = self
                    self._owns_profile = True
                    return
                if self.interactive and not owner.interactive:
                    owner.cancel_event.set()
                wait_for_release = self.interactive or (not owner.interactive and owner.cancel_event.is_set())
            if not wait_for_release or time.monotonic() >= deadline:
                raise BrowserSessionError("该浏览器会话正在使用中，请等待当前预览或导入结束")
            self.cancel_event.wait(0.1)

    async def _start(self):
        self._playwright = await async_playwright().start()
        # Chromium's size hint is not a hard limit. Keep its duplicate HTTP cache
        # out of persistent profiles while preserving cookies and site storage.
        self._cache = TemporaryDirectory(prefix="learning-http-", ignore_cleanup_errors=True)
        channel = self._channel or ("chromium" if (self.headless and self._source != "bundled") else None)
        launch_kwargs: dict[str, Any] = {
            "headless": self.headless,
            "viewport": {"width": 1440, "height": 960},
            "proxy": {"server": self.proxy} if self.proxy else None,
            "accept_downloads": False,
            "args": [
                f"--disk-cache-dir={self._cache.name}",
                f"--disk-cache-size={self.DISK_CACHE_BYTES}",
                "--mute-audio",
                "--autoplay-policy=document-user-activation-required",
            ],
            "timeout": max(self.timeout, 15) * 1000,
        }
        if channel:
            launch_kwargs["channel"] = channel
        elif self._executable is not None and self._executable.is_file():
            launch_kwargs["executable_path"] = str(self._executable)
        self._context = await self._playwright.chromium.launch_persistent_context(
            str(self.profile), **launch_kwargs,
        )
        await self._install_ssrf_route(self._context)
        page = self._context.pages[0] if self._context.pages else await self._context.new_page()
        page.set_default_timeout(self.timeout * 1000)
        self._reader = BrowserPage(page)

    async def _install_ssrf_route(self, context) -> None:
        """Intercept all main navigations, redirects, and subresources to block SSRF targets."""
        async def _ssrf_route(route) -> None:
            req_url = route.request.url
            if req_url.startswith(("data:", "blob:", "about:", "chrome:", "chrome-error:")):
                await route.continue_()
                return
            loop = asyncio.get_running_loop()
            try:
                await loop.run_in_executor(None, validate_url, req_url)
            except UnsafeUrlError as exc:
                if route.request.is_navigation_request():
                    self._blocked_navigation_error = exc
                await route.abort("blockedbyclient")
                return
            await route.continue_()

        await context.route("**/*", _ssrf_route)

    def _ensure_started(self):
        self._check_cancelled()
        if self._reader:
            if self._reader.page.is_closed():
                raise BrowserSessionError("导入浏览器已关闭，请重试导入")
            return
        dependency_error = self.dependency_error()
        if dependency_error:
            raise BrowserSessionError(dependency_error)
        self._acquire_profile()
        try:
            self.profile.mkdir(mode=0o700, parents=True, exist_ok=True)
            self._loop = asyncio.new_event_loop()
            self._loop.run_until_complete(cancellable(self._start(), self._check_cancelled))
        except Exception as exc:
            self.close()
            self._check_cancelled()
            detail = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
            raise BrowserSessionError(f"无法启动导入浏览器，请检查会话目录是否被占用。{detail}") from exc

    def _run(self, operation, url):
        try:
            return self._loop.run_until_complete(cancellable(operation, self._check_cancelled))
        except PlaywrightError as exc:
            self._check_cancelled()
            if self._reader.page.is_closed():
                raise BrowserSessionError("导入浏览器已关闭，请重试导入") from exc
            raise PageAccessError(f"浏览器请求失败 {url}：{exc}") from exc

    def fetch_html(self, url: str, *, selector: str | None = None, catalog: bool = False,
                   article_only: bool = False, background_hosts: frozenset[str] = frozenset()) -> bytes:
        validate_url(url)
        self._ensure_started()
        self._blocked_navigation_error = None
        operation = self._reader.read(url, selector=selector, catalog=catalog, article_only=article_only,
                                      timeout=self.timeout, background_hosts=background_hosts,
                                      login_timeout=self.LOGIN_TIMEOUT, interactive=self.interactive,
                                      on_status=self.on_status, confirm_event=self.confirm_event,
                                      skip_event=self.skip_event)
        try:
            data = self._run(operation, url)
        except PageAccessError:
            if self._blocked_navigation_error is not None:
                err = self._blocked_navigation_error
                self._blocked_navigation_error = None
                raise err
            raise
        if self._blocked_navigation_error is not None:
            err = self._blocked_navigation_error
            self._blocked_navigation_error = None
            raise err
        if self.page_url.startswith(("http://", "https://")):
            validate_url(self.page_url)
        return data

    @property
    def page_url(self) -> str:
        return (self._reader.captured_url or self._reader.page.url) if self._reader else ""

    def is_closed(self) -> bool:
        if self._reader is None:
            return True
        try:
            return bool(self._reader.page.is_closed())
        except Exception:
            return True

    async def _cookies_for(self, urls: list[str]) -> list[dict]:
        return await self._context.cookies(urls)

    def get_cookies(self, urls: list[str]) -> list[dict]:
        self._ensure_started()
        return self._run(self._cookies_for(urls), urls[0] if urls else "")

    async def _open_for_login(self, url: str) -> None:
        try:
            await self._reader.page.goto(url, wait_until="domcontentloaded", timeout=max(self.timeout, 20) * 1000)
        except Exception:
            # Even if initial navigation times out or redirects, keep the window open for manual login.
            pass

    def open_url(self, url: str) -> None:
        validate_url(url)
        self._ensure_started()
        self._run(self._open_for_login(url), url)

    @staticmethod
    async def _image_body(request, *, max_bytes: int | None = None):
        response = await request.response()
        if response and response.ok and response.headers.get("content-type", "").startswith("image/"):
            if max_bytes is not None:
                cl = response.headers.get("content-length")
                if cl and cl.strip().isdigit() and int(cl.strip()) > max_bytes:
                    raise PageAccessError(f"资源体积超过上限（{max_bytes // (1024 * 1024)}MB）：{request.url}")
            body = await response.body()
            if max_bytes is not None and body and len(body) > max_bytes:
                raise PageAccessError(f"资源体积超过上限（{max_bytes // (1024 * 1024)}MB）：{request.url}")
            return body or None

    async def _image(self, request, *, max_bytes: int | None = None):
        try:
            return await asyncio.wait_for(self._image_body(request, max_bytes=max_bytes), self.timeout)
        except (PlaywrightError, asyncio.TimeoutError):
            # Chromium may evict the response before extraction. Fall back to the context client.
            return None

    def loaded_image(self, url: str, *, max_bytes: int | None = None) -> bytes | None:
        request = self._reader.network.images.pop(url, None) if self._reader else None
        if request:
            return self._run(self._image(request, max_bytes=max_bytes), url)
        return None

    async def _resource(self, url: str, *, max_bytes: int | None = None):
        loop = asyncio.get_running_loop()
        current_url, _ = await loop.run_in_executor(None, validate_url, url)
        referer = self.page_url.split("#")[0]
        headers = {"Referer": referer} if referer else {}
        for _hop in range(MAX_REDIRECTS + 1):
            response = await self._context.request.get(
                current_url,
                timeout=self.timeout * 1000,
                headers=headers,
                max_redirects=0,
            )
            try:
                if response.status in REDIRECT_STATUSES:
                    location = response.headers.get("location") or ""
                    if location:
                        current_url, _ = await loop.run_in_executor(
                            None, validate_redirect_target, current_url, location
                        )
                        continue
                if not response.ok:
                    raise PageResponseError(response.status, current_url)
                if max_bytes is not None:
                    cl = response.headers.get("content-length")
                    if cl and cl.strip().isdigit() and int(cl.strip()) > max_bytes:
                        raise PageAccessError(
                            f"资源体积超过上限（{max_bytes // (1024 * 1024)}MB）：{current_url}"
                        )
                raw = await response.body()
                if max_bytes is not None and len(raw) > max_bytes:
                    raise PageAccessError(
                        f"资源体积超过上限（{max_bytes // (1024 * 1024)}MB）：{current_url}"
                    )
                return validate_resource(raw, response.headers.get("content-type", ""), current_url)
            finally:
                await response.dispose()
        raise PageAccessError(f"重定向次数过多：{url}")

    def fetch_resource(self, url: str, *, max_bytes: int | None = None) -> bytes:
        validate_url(url)
        self._ensure_started()
        return self._run(self._resource(url, max_bytes=max_bytes), url)

    async def _read_resource(self, url: str, *, max_bytes: int | None = None):
        request = self._reader.network.images.pop(url, None)
        if request:
            data = await self._image(request, max_bytes=max_bytes)
            if data:
                return data
        try:
            return await self._resource(url, max_bytes=max_bytes)
        except UnsafeUrlError:
            raise
        except PlaywrightError as exc:
            if self._reader.page.is_closed():
                raise BrowserSessionError("导入浏览器已关闭，请重试导入") from exc
            raise PageAccessError(f"浏览器请求失败 {url}：{exc}") from exc

    async def _resources(self, urls, width, *, max_bytes: int | None = None):
        """Refill each free slot without waiting for the slowest image in a batch."""
        pending = {}
        remaining = iter(urls)
        try:
            while True:
                while len(pending) < width:
                    url = next(remaining, None)
                    if url is None:
                        break
                    pending[asyncio.create_task(self._read_resource(url, max_bytes=max_bytes))] = url
                if not pending:
                    return
                done, _ = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    url = pending.pop(task)
                    try:
                        result = task.result()
                    except (PageAccessError, UnsafeUrlError) as exc:
                        result = exc
                    yield url, result
        finally:
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    def iter_resources(self, urls: list[str], width: int, *, max_bytes: int | None = None):
        self._ensure_started()
        stream = self._resources(urls, width, max_bytes=max_bytes)
        try:
            while True:
                try:
                    item = self._run(anext(stream), self.page_url)
                except StopAsyncIteration:
                    return
                yield item
        finally:
            self._loop.run_until_complete(stream.aclose())

    async def _stop(self):
        try:
            if self._context is not None:
                await asyncio.wait_for(self._context.close(), timeout=5)
        except (PlaywrightError, asyncio.TimeoutError, Exception):
            # Closing the last window manually may have already closed the context.
            pass
        finally:
            if self._playwright is not None:
                try:
                    await asyncio.wait_for(self._playwright.stop(), timeout=5)
                except Exception:
                    pass

    @classmethod
    def close_all_active(cls) -> None:
        """Best-effort cleanup of any lingering browser sessions during server shutdown."""
        with cls._profile_lock:
            sessions = list(cls._profiles.values())
        for session in sessions:
            try:
                session.cancel_event.set()
            except Exception:
                pass
            try:
                session.close()
            except Exception:
                pass

    def close(self) -> None:
        try:
            if self._loop is not None:
                try:
                    self._loop.run_until_complete(self._stop())
                finally:
                    self._loop.close()
        finally:
            self._reader = self._context = self._playwright = self._loop = None
            if self._owns_profile:
                with self._profile_lock:
                    del self._profiles[self.profile]
                    self._owns_profile = False
            if self._cache:
                self._cache.cleanup()
                self._cache = None
