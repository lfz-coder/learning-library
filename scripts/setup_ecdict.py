#!/usr/bin/env python3
"""Download and build the offline ECDICT (MIT, skywind3000/ECDICT) SQLite database.

Default output path: ``server/data/ecdict.db`` (gitignored).
Usage:
    python3 scripts/setup_ecdict.py
    python3 scripts/setup_ecdict.py --output data/ecdict.db
    python3 scripts/setup_ecdict.py --csv /path/to/ecdict.csv --output /tmp/test.db
"""
from __future__ import annotations

import argparse
import csv
import io
import os
import re
import shutil
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = PROJECT_ROOT / "server" / "data" / "ecdict.db"
ECDICT_CSV_URL = "https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS stardict (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    word VARCHAR(64) COLLATE NOCASE NOT NULL UNIQUE,
    sw VARCHAR(64) COLLATE NOCASE NOT NULL,
    phonetic VARCHAR(64),
    definition TEXT,
    translation TEXT,
    pos VARCHAR(16),
    collins INTEGER DEFAULT 0,
    oxford INTEGER DEFAULT 0,
    tag VARCHAR(64),
    bnc INTEGER DEFAULT 0,
    frq INTEGER DEFAULT 0,
    exchange TEXT
);
CREATE INDEX IF NOT EXISTS idx_stardict_word ON stardict (word COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_stardict_sw ON stardict (sw COLLATE NOCASE);
"""


def strip_word(word: str) -> str:
    """Normalize word to alphanumeric lowercase key (ECDICT `sw` convention)."""
    return re.sub(r"[^a-zA-Z0-9]", "", word).lower()


def _to_int(value: str | None) -> int:
    if not value:
        return 0
    try:
        return int(value.strip())
    except ValueError:
        return 0


def build_sqlite_from_csv(csv_path: Path, output_path: Path, *, batch_size: int = 10000) -> int:
    """Parse an ECDICT CSV file and build an indexed SQLite database atomically."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ecdict-", suffix=".db.tmp", dir=str(output_path.parent))
    os.close(fd)
    tmp_path = Path(tmp_name)

    try:
        conn = sqlite3.connect(str(tmp_path))
        conn.execute("PRAGMA journal_mode = OFF")
        conn.execute("PRAGMA synchronous = OFF")
        conn.execute("PRAGMA temp_store = MEMORY")
        conn.executescript(SCHEMA_SQL)

        insert_sql = (
            "INSERT OR IGNORE INTO stardict "
            "(word, sw, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )

        rows: list[tuple] = []
        total = 0
        with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            for row in reader:
                word = (row.get("word") or "").strip()
                if not word:
                    continue
                rows.append((
                    word,
                    strip_word(word),
                    (row.get("phonetic") or "").strip(),
                    (row.get("definition") or "").strip(),
                    (row.get("translation") or "").strip(),
                    (row.get("pos") or "").strip(),
                    _to_int(row.get("collins")),
                    _to_int(row.get("oxford")),
                    (row.get("tag") or "").strip(),
                    _to_int(row.get("bnc")),
                    _to_int(row.get("frq")),
                    (row.get("exchange") or "").strip(),
                ))
                if len(rows) >= batch_size:
                    conn.executemany(insert_sql, rows)
                    total += len(rows)
                    rows.clear()
            if rows:
                conn.executemany(insert_sql, rows)
                total += len(rows)
                rows.clear()

        conn.commit()
        actual_count = conn.execute("SELECT COUNT(*) FROM stardict").fetchone()[0]
        conn.execute("ANALYZE")
        conn.close()
        tmp_path.replace(output_path)
        return int(actual_count)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def download_csv(url: str, dest: Path) -> None:
    if shutil.which("curl"):
        last_err: Exception | None = None
        for attempt in range(1, 6):
            cmd = ["curl", "-fSL", "--http1.1", "-C", "-", "--connect-timeout", "20", "-o", str(dest), url]
            try:
                subprocess.run(cmd, check=True)
                return
            except subprocess.CalledProcessError as exc:
                last_err = exc
                if attempt == 5:
                    raise
        if last_err:
            raise last_err
        return
    ctx = None
    try:
        import certifi  # type: ignore

        ctx = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        ctx = ssl.create_default_context()
    req = urllib.request.Request(url, headers={"User-Agent": "learning-library-ecdict-setup/1.0"})
    with urllib.request.urlopen(req, timeout=120, context=ctx) as resp, dest.open("wb") as out:
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            out.write(chunk)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build offline ECDICT SQLite database for learning-library.")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help=f"Output SQLite path (default: {DEFAULT_OUTPUT})")
    parser.add_argument("--csv", type=Path, default=None, help="Use an existing local ecdict.csv instead of downloading")
    parser.add_argument("--url", default=ECDICT_CSV_URL, help="Download URL for ecdict.csv")
    parser.add_argument("--force", action="store_true", help="Overwrite existing database if present")
    args = parser.parse_args(argv)

    output = args.output.expanduser().resolve()
    if output.is_file() and not args.force:
        conn = sqlite3.connect(str(output))
        try:
            count = conn.execute("SELECT COUNT(*) FROM stardict").fetchone()[0]
            print(f"ECDICT database already exists at {output} ({count:,} entries). Use --force to rebuild.")
            return 0
        except sqlite3.Error:
            pass
        finally:
            conn.close()

    if args.csv:
        csv_path = args.csv.expanduser().resolve()
        if not csv_path.is_file():
            print(f"CSV file not found: {csv_path}", file=sys.stderr)
            return 1
        print(f"Building SQLite database from {csv_path} ...")
        count = build_sqlite_from_csv(csv_path, output)
        print(f"Built {output} with {count:,} entries.")
        return 0

    with tempfile.TemporaryDirectory(prefix="ecdict-dl-") as tmp_dir:
        csv_path = Path(tmp_dir) / "ecdict.csv"
        print(f"Downloading ECDICT CSV from {args.url} ...")
        download_csv(args.url, csv_path)
        size_mb = csv_path.stat().st_size / (1024 * 1024)
        print(f"Downloaded {size_mb:.1f} MB. Building SQLite database at {output} ...")
        count = build_sqlite_from_csv(csv_path, output)
        db_mb = output.stat().st_size / (1024 * 1024)
        print(f"Ready: {output} ({count:,} entries, {db_mb:.1f} MB).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
