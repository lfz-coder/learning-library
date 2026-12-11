"""Render a read-only preview with the same transport and adapter as imports."""
from __future__ import annotations

import threading
from dataclasses import replace
from pathlib import Path
from urllib.parse import urljoin, urlparse

from .adapters import SiteAdapter, adapter_for, detect_layout
from .article_assets import rewrite_assets
from .fetching import PageFetcher
from .models import SourceConfig
from .page_content import PageDocument


def _preview(source: SourceConfig, adapter: SiteAdapter, document: PageDocument) -> dict:
    url = document.url
    adapter = detect_layout(adapter, document, source.adapter)
    body = adapter.extract_document(document)
    rewrite_assets(body, lambda value: urljoin(url, value))
    for image in body.select("img"):
        image["referrerpolicy"] = "no-referrer"
    preview_links = set()
    home = urlparse(source.homepage)
    for anchor in body.select("a[href]"):
        if not anchor["href"].startswith("#"):
            anchor["href"] = urljoin(url, anchor["href"])
            if urlparse(anchor["href"]).netloc != home.netloc and adapter.allows_page(source.homepage, anchor["href"]):
                preview_links.add(anchor["href"])
    heading = body.find("h1") or document.soup.select_one("h1, .column_title, title")
    return {"title": heading.get_text(" ", strip=True) if heading else source.name,
            "url": url, "html": str(body), "previewLinks": sorted(preview_links)}


def live_preview(source: SourceConfig, target: str, data_dir: Path, cancel_event=None) -> dict:
    source = replace(source, timeout=min(source.timeout, 18))
    adapter = adapter_for(source.homepage, source.crawlPattern, source.adapter)
    with PageFetcher(source, data_dir, cancel_event or threading.Event(), lambda *_: None, preview=True) as fetcher:
        def read():
            document = fetcher.page(adapter, target, catalog=target == source.homepage)
            return _preview(source, adapter, document)

        return fetcher.with_fallback(read)
