"""Optional Scrapling-backed headless fetch for anti-bot walls (e.g. Cloudflare).

Sits between plain HTTP and the interactive browser: it can pass many automatic
challenges without bothering the user, but it cannot log in. Anything that still
looks like a login/verification wall falls through to the interactive browser.

Enable with ``pip install -r server/requirements-stealth.txt && scrapling install``.
Set ``LEARNING_LIBRARY_STEALTH=off`` to disable even when installed.
"""
from __future__ import annotations

import importlib.util
import inspect
import os
import threading

from .net_guard import validate_proxy_url, validate_url
from .page_content import PageDocument


class StealthSession:
    def __init__(self, timeout: float, proxy: str = ""):
        self.timeout = timeout
        self.proxy = validate_proxy_url(proxy) if proxy else ""
        self._lock = threading.Lock()
        self.broken = False  # set after an environment failure so we stop retrying

    @staticmethod
    def enabled() -> bool:
        if os.getenv("LEARNING_LIBRARY_STEALTH", "auto").strip().lower() in ("off", "0", "false", "no"):
            return False
        try:
            return importlib.util.find_spec("scrapling") is not None
        except (ImportError, ValueError):
            return False

    def _options(self, fetch) -> dict:
        wanted = {
            "headless": True,
            "network_idle": True,
            "solve_cloudflare": True,
            "timeout": int(self.timeout * 1000),
        }
        if self.proxy:
            wanted["proxy"] = self.proxy
        try:
            params = inspect.signature(fetch).parameters
        except (TypeError, ValueError):
            return {"headless": True}
        if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
            return wanted
        return {key: value for key, value in wanted.items() if key in params}

    def fetch(self, url: str) -> tuple[int, PageDocument]:
        """Return ``(status, document)``. Raises on environment, SSRF, or navigation failure."""
        clean_url, _ = validate_url(url)
        from scrapling.fetchers import StealthyFetcher  # imported lazily: optional dependency

        with self._lock:  # one headless browser at a time keeps memory and CPU predictable
            page = StealthyFetcher.fetch(clean_url, **self._options(StealthyFetcher.fetch))
        status = int(getattr(page, "status", 200) or 200)
        body = getattr(page, "body", None)
        if isinstance(body, str):
            body = body.encode("utf-8")
        if not body:
            body = str(getattr(page, "html_content", "") or "").encode("utf-8")
        final_url = str(getattr(page, "url", "") or clean_url)
        if final_url.startswith(("http://", "https://")):
            validate_url(final_url)
        return status, PageDocument(body, final_url, None)
