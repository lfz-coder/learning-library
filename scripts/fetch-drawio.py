#!/usr/bin/env python3
"""Fetch, verify (SHA-256), and prune official jgraph/drawio webapp for offline embedding.

Outputs:
  - Cache tarball: .tools/drawio-cache/drawio-<version>.tar.gz (gitignored)
  - Pruned webapp: .tools/drawio-webapp/ (gitignored, served/bundled at /vendor/drawio/)
"""
from __future__ import annotations

import argparse
import hashlib
import io
import os
import shutil
import ssl
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / ".tools" / "drawio-cache"
OUT_DIR = ROOT / ".tools" / "drawio-webapp"
VERSION_FILE = ".drawio-version"

# Pinned official jgraph/drawio GitHub release tag & archive SHA-256
DRAWIO_VERSION = "v33.0.9"
DRAWIO_URL = f"https://github.com/jgraph/drawio/archive/refs/tags/{DRAWIO_VERSION}.tar.gz"
DRAWIO_SHA256 = "21e68f4e4d480c6913541ca11021229d6647d9eb64cd18fb19e8e88b48e33b53"

# Top-level cloud / server / PWA files to drop from src/main/webapp/
EXCLUDED_TOP_FILES = {
    "clear.html",
    "dropbox.html",
    "embed2.js",
    "export3.html",
    "github.html",
    "gitlab.html",
    "google.html",
    "monday-app-association.json",
    "notion.html",
    "onedrive.html",
    "onedrive3.html",
    "open.html",
    "service-worker.js",
    "teams.html",
    "trello.html",
    "vsdxImporter.html",
}

# Top-level directories to drop completely
EXCLUDED_TOP_DIRS = {
    "META-INF",
    "WEB-INF",
    "connect",
}

# Dev-only or integration-only files/dirs under js/ (already compiled into app.min.js / extensions.min.js)
EXCLUDED_JS_ENTRIES = {
    "diagramly",
    "grapheditor",
    "onedrive",
    "integrate.min.js",
    "viewer.min.js",
    "viewer-static.min.js",
    "embed.dev.js",
    "open.js",
    "export.js",
}

# Language files to keep under resources/ (English + Simplified/Traditional Chinese)
KEEP_RESOURCE_FILES = {
    "dia.txt",
    "dia_en.txt",
    "dia_zh.txt",
    "dia_zh-tw.txt",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def should_include(rel_parts: list[str]) -> bool:
    if not rel_parts:
        return False
    top = rel_parts[0]
    name = rel_parts[-1]

    # Never include source maps, wars, or hidden/git files
    if name.endswith((".map", ".war")) or name in (".DS_Store", "README.md", "CONTRIBUTING.md"):
        return False
    if top.startswith("workbox-"):
        return False

    if len(rel_parts) == 1:
        if top in EXCLUDED_TOP_FILES:
            return False
        if top.startswith(("google", "onedrive", "dropbox", "github", "gitlab", "notion", "trello", "teams")):
            return False
        return True

    if top in EXCLUDED_TOP_DIRS:
        return False

    # Prune resources/ to English + Chinese only (saves ~14 MB)
    if top == "resources":
        if len(rel_parts) == 2:
            return name in KEEP_RESOURCE_FILES
        return False

    # Prune dev-only sources and Confluence/viewer bundles under js/
    if top == "js" and len(rel_parts) >= 2:
        if rel_parts[1] in EXCLUDED_JS_ENTRIES:
            return False

    # Prune math4/ to SVG rendering subset only (drop chtml if present)
    if top == "math4":
        joined = "/".join(rel_parts).lower()
        if "chtml" in joined or "output/chtml" in joined:
            return False

    return True


def is_ready() -> bool:
    ver_file = OUT_DIR / VERSION_FILE
    index_file = OUT_DIR / "index.html"
    app_js = OUT_DIR / "js" / "app.min.js"
    if not all(f.is_file() and f.stat().st_size for f in (ver_file, index_file, app_js, OUT_DIR / "resources/dia_zh.txt", OUT_DIR / "resources/dia.txt")):
        return False
    try:
        return ver_file.read_text(encoding="utf-8").strip() == f"{DRAWIO_VERSION}:{DRAWIO_SHA256}"
    except OSError:
        return False


def download_tarball(dest: Path) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if dest.is_file():
        actual = sha256_file(dest)
        if actual == DRAWIO_SHA256:
            print(f"[fetch-drawio] Using verified cached archive: {dest.relative_to(ROOT)}")
            return
        print(f"[fetch-drawio] Cached archive checksum mismatch ({actual[:12]} != {DRAWIO_SHA256[:12]}), re-downloading...")
        dest.unlink(missing_ok=True)

    print(f"[fetch-drawio] Downloading jgraph/drawio {DRAWIO_VERSION} from {DRAWIO_URL} ...")
    tmp = dest.with_suffix(".tmp")
    req = urllib.request.Request(DRAWIO_URL, headers={"User-Agent": "koma-fetch-drawio/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, tmp.open("wb") as out:
            shutil.copyfileobj(resp, out, length=1024 * 1024)
    except urllib.error.URLError as exc:
        # Standalone macOS Python may lack the system trust store. Use the
        # OS client with normal certificate checks and the same pinned digest.
        curl = shutil.which("curl")
        if not isinstance(exc.reason, ssl.SSLCertVerificationError) or not curl:
            raise
        subprocess.run([curl, "-q", "--fail", "--silent", "--show-error", "--location",
                        "--proto", "=https", "--max-time", "180", "--output", str(tmp), DRAWIO_URL],
                       check=True)
    actual = sha256_file(tmp)
    if actual != DRAWIO_SHA256:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"SHA-256 verification failed: expected {DRAWIO_SHA256}, got {actual}")
    tmp.replace(dest)
    print(f"[fetch-drawio] Verified SHA-256: {actual}")


def extract_and_prune(tarball_path: Path) -> tuple[int, int]:
    tmp_out = OUT_DIR.parent / ".drawio-webapp-staging"
    if tmp_out.exists():
        shutil.rmtree(tmp_out)
    tmp_out.mkdir(parents=True, exist_ok=True)

    file_count = 0
    total_bytes = 0

    with tarfile.open(tarball_path, "r:gz") as tf:
        for member in tf.getmembers():
            if not member.isfile():
                continue
            parts = member.name.split("/")
            if len(parts) < 5 or parts[1:4] != ["src", "main", "webapp"]:
                continue
            rel_parts = parts[4:]
            if any(p in ("", ".", "..") for p in rel_parts):
                continue
            if not should_include(rel_parts):
                continue
            target = tmp_out.joinpath(*rel_parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            src_fh = tf.extractfile(member)
            if src_fh is None:
                continue
            data = src_fh.read()
            target.write_bytes(data)
            file_count += 1
            total_bytes += len(data)

    (tmp_out / VERSION_FILE).write_text(f"{DRAWIO_VERSION}:{DRAWIO_SHA256}\n", encoding="utf-8")

    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    tmp_out.replace(OUT_DIR)
    return file_count, total_bytes


def measure_deflate_size(directory: Path) -> int:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for p in sorted(directory.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(directory).as_posix())
    return buf.tell()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch and prune offline draw.io webapp")
    parser.add_argument("--force", action="store_true", help="Re-extract even if version marker matches")
    parser.add_argument("--measure", action="store_true", help="Also compute DEFLATE compressed bundle size")
    args = parser.parse_args(argv)

    if not args.force and is_ready():
        print(f"[fetch-drawio] Offline draw.io {DRAWIO_VERSION} already ready at {OUT_DIR.relative_to(ROOT)}")
        if args.measure:
            raw_bytes = sum(p.stat().st_size for p in OUT_DIR.rglob("*") if p.is_file())
            zip_bytes = measure_deflate_size(OUT_DIR)
            print(f"[fetch-drawio] Raw size: {raw_bytes / 1048576:.2f} MB | DEFLATE size: {zip_bytes / 1048576:.2f} MB")
        return 0

    tarball_path = CACHE_DIR / f"drawio-{DRAWIO_VERSION}.tar.gz"
    download_tarball(tarball_path)
    file_count, raw_bytes = extract_and_prune(tarball_path)
    print(f"[fetch-drawio] Extracted {file_count} files ({raw_bytes / 1048576:.2f} MB) -> {OUT_DIR.relative_to(ROOT)}")
    if args.measure:
        zip_bytes = measure_deflate_size(OUT_DIR)
        print(f"[fetch-drawio] DEFLATE compressed size: {zip_bytes / 1048576:.2f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
