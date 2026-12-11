"""Track only the current document's navigation, initial data and image requests."""
from __future__ import annotations

import asyncio
import re
import time
from collections import OrderedDict
from urllib.parse import urldefrag, urlsplit


class BrowserNetwork:
    """Filter background traffic before it can delay or contaminate a snapshot."""

    _cache_buster = re.compile(r"([?&](?:_|ts|timestamp|t)=)\d+(?=&|$)", re.I)

    def __init__(self, page):
        self.page = page
        self.background_hosts = frozenset()
        self.generation = 0
        self.idle = asyncio.Event()
        self.reset()
        page.on("response", self._response)
        page.on("request", self._request)
        page.on("requestfinished", self._finished)
        page.on("requestfailed", self._failed)

    def reset(self, status=0):
        self.generation += 1
        self.status = status
        self.images = {}
        self.pending = {}
        self._completed: OrderedDict[int, None] = OrderedDict()
        self.idle.set()
        self.last_initial_response = 0.0

    def _response(self, response):
        request = response.request
        if request.is_navigation_request() and response.frame == self.page.main_frame:
            self.reset(response.status)
        elif request in self.pending:
            if response.status >= 400:
                self._failed(request)
            elif response.headers.get("content-type", "").lower().startswith("text/event-stream"):
                self._finished(request)

    def _request(self, request):
        if request.resource_type == "image":
            # Reuse in-flight images, but never keep an unbounded page cache.
            if len(self.images) < 512:
                self.images[urldefrag(request.url)[0]] = request
            return
        if request.resource_type not in {"xhr", "fetch"}:
            return
        if request.service_worker is not None or request.frame != self.page.main_frame:
            return
        if self.background_hosts and urlsplit(request.url).hostname in self.background_hosts:
            return
        # Page/cursor parameters and POST bodies distinguish parts of one article.
        # Retain only fingerprints, not query strings or request bodies.
        url = self._cache_buster.sub(r"\1", request.url)
        body = request.post_data_buffer if request.method == "POST" else None
        key = hash((request.method, url, body))
        if key in self._completed:
            return
        # Overlapping initial requests can supply different parts of the DOM.
        # Only repetitions started after the first completion are polling.
        self.pending[request] = key
        self.idle.clear()

    def _settle(self, request, *, success):
        key = self.pending.pop(request, None)
        if key is None:
            return
        # A failed request can schedule a delayed retry. Give it the same
        # paint interval as a successful response, but keep tracking its URL.
        if success:
            self._completed[key] = None
            if len(self._completed) > 512:
                self._completed.popitem(last=False)
        self.last_initial_response = time.monotonic()
        if not self.pending:
            self.idle.set()

    def _finished(self, request):
        self._settle(request, success=True)

    def _failed(self, request):
        self._settle(request, success=False)

    async def wait_for_data(self, remaining):
        # Wake on the last response. Probe at least once a second for a login
        # prompt that appears while the page is still waiting for its data.
        try:
            await asyncio.wait_for(self.idle.wait(), timeout=min(1, remaining))
        except asyncio.TimeoutError:
            pass
