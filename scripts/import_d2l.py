#!/usr/bin/env python3
"""Resumable, cached importer for the public D2L Chinese site."""
from __future__ import annotations
import argparse, hashlib, json, re, ssl, sys, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from urllib.parse import urljoin, urldefrag, urlparse
from urllib.request import Request, urlopen
import certifi
from bs4 import BeautifulSoup

USER_AGENT = "learning-library-importer/0.2"
ALLOWED_HOST = "zh.d2l.ai"

@dataclass
class PageRecord:
    id: str; source_id: str; parent_id: str | None; title: str; slug: str
    order: int; page_type: str; original_url: str; local_path: str

def fetch(url: str, retries: int, timeout: int) -> bytes:
    context = ssl.create_default_context(cafile=certifi.where())
    for attempt in range(retries + 1):
        try:
            request = Request(url, headers={"User-Agent": USER_AGENT})
            with urlopen(request, timeout=timeout, context=context) as response:
                return response.read()
        except Exception:
            if attempt >= retries: raise
            time.sleep(0.5 * (attempt + 1))
    raise RuntimeError(url)

def normalized(url: str, base: str) -> str | None:
    absolute, _ = urldefrag(urljoin(base, url))
    parsed = urlparse(absolute)
    return absolute if parsed.scheme in {"http", "https"} and parsed.netloc == ALLOWED_HOST else None

def page_id(url: str) -> str:
    return hashlib.sha1(url.encode()).hexdigest()[:12]

def page_record(title: str, url: str, index: int, home: str, local_name: str) -> PageRecord:
    path = urlparse(url).path.strip("/").split("/")
    parent = page_id(urljoin(home, "/".join(path[:-1]) + "/index.html")) if len(path) > 1 and path[-1] != "index.html" else None
    return PageRecord(page_id(url), "d2l-zh", parent, title, url.removeprefix(home), index, "group" if path[-1] == "index.html" else "article", url, f"pages/{local_name}")

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", default="public/content/d2l")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--retries", type=int, default=2)
    parser.add_argument("--timeout", type=int, default=20)
    parser.add_argument("--skip-assets", action="store_true")
    args = parser.parse_args()
    output, pages_dir, assets_dir = Path(args.output), Path(args.output)/"pages", Path(args.output)/"assets"
    pages_dir.mkdir(parents=True, exist_ok=True); assets_dir.mkdir(parents=True, exist_ok=True)
    home = "https://zh.d2l.ai/"
    soup = BeautifulSoup(fetch(home, args.retries, args.timeout), "html.parser")
    links, seen = [], set()
    for anchor in soup.select("a[href]"):
        url, title = normalized(anchor.get("href", ""), home), anchor.get_text(" ", strip=True)
        if url and title and url not in seen and re.search(r"chapter_[^/]+/(?:index|[^/]+)\.html$", url):
            seen.add(url); links.append((title, url))
    if args.limit: links = links[:args.limit]
    def import_one(item: tuple[int, tuple[str, str]]) -> PageRecord | None:
        index, (title, url) = item; identifier = page_id(url); local_name = identifier + ".html"; target = pages_dir/local_name
        try:
            content = target.read_bytes() if target.exists() else fetch(url, args.retries, args.timeout)
            page_soup = BeautifulSoup(content, "html.parser")
            content_root = page_soup.select_one("main, #quarto-content, .content") or page_soup.body or page_soup
            for removable in content_root.select("script, nav, header, footer, .navbar, .sidebar, .quarto-title-block .quarto-title-meta"):
                removable.decompose()
            if not args.skip_assets:
                for node, attr in [(x,"href") for x in page_soup.select("link[href]")] + [(x,"src") for x in page_soup.select("script[src], img[src]")]:
                    raw = node.get(attr, "")
                    if raw.startswith("../assets/") or raw.startswith("/assets/"): continue
                    asset_url = normalized(raw, url)
                    if not asset_url: continue
                    suffix = Path(urlparse(asset_url).path).suffix or ".bin"; asset_name = page_id(asset_url)+suffix; asset = assets_dir/asset_name
                    if not asset.exists():
                        try: asset.write_bytes(fetch(asset_url, args.retries, args.timeout))
                        except Exception: continue
                    node[attr] = "../assets/" + asset_name
            content = str(content_root).encode()
            target.write_bytes(content)
            return page_record(title, url, index, home, local_name)
        except Exception as error:
            print(f"skip {url}: {error}", file=sys.stderr); return None
    records = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(import_one, item) for item in enumerate(links)]
        for number, future in enumerate(as_completed(futures), 1):
            result = future.result()
            if result: records.append(result)
            if number % 10 == 0 or number == len(futures): print(f"processed {number}/{len(futures)}")
    records.sort(key=lambda record: record.order)
    manifest = {"sourceId":"d2l-zh","sourceUrl":home,"importedAt":datetime.now().isoformat(),"pages":[asdict(record) for record in records]}
    (output/"manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"completed {len(records)}/{len(links)} pages")
    return 0

if __name__ == "__main__": raise SystemExit(main())
