"""Offline ECDICT dictionary lookup and cached US/UK pronunciation audio proxy."""
from __future__ import annotations

import hashlib
import http.client
import os
import re
import sqlite3
import ssl
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]

TAG_LABELS: dict[str, str] = {
    "cet4": "CET4",
    "cet6": "CET6",
    "ky": "考研",
    "ielts": "IELTS",
    "toefl": "TOEFL",
    "gre": "GRE",
    "gk": "高考",
    "zk": "中考",
}

TAG_PRIORITY = ("cet4", "cet6", "ky", "ielts", "toefl", "gre", "gk", "zk")

EXCHANGE_FORM_LABELS: dict[str, str] = {
    "p": "过去式",
    "d": "过去分词",
    "i": "现在分词",
    "3": "第三人称单数",
    "s": "复数",
    "r": "比较级",
    "t": "最高级",
}

_EDGE_TRIM_RE = re.compile(
    r"""^[\s"'`“”‘’()\[\]{}<>《》【】（）,.;:!?，。；：！？·•\-—–_/\\|*~]+|"""
    r"""[\s"'`“”‘’()\[\]{}<>《》【】（）,.;:!?，。；：！？·•\-—–_/\\|*~]+$"""
)
_WHITESPACE_RE = re.compile(r"\s+")
_HAS_ENGLISH_RE = re.compile(r"[A-Za-z]")
_AUDIO_VALID_RE = re.compile(r"^[A-Za-z0-9\s'\-.,]+$")
_POS_PREFIX_RE = re.compile(
    r"^(vt\.\s*&\s*vi|vi\.\s*&\s*vt|n|v|vt|vi|adj|adv|prep|conj|pron|art|num|int|interj|aux|abbr|pl|det|modal|a|ad|na)\.\s*(.+)$",
    re.IGNORECASE,
)
_REDIRECT_ONLY_RE = re.compile(
    r"^(?:[a-zA-Z\-']+的)?(?:过去式|过去分词|现在分词|复数|第三人称单数|比较级|最高级)(?:和|与|及|、)?(?:过去式|过去分词|现在分词|复数|第三人称单数|比较级|最高级)?[。.]?$"
)

_POS_NORMALIZE = {
    "a": "adj.",
    "ad": "adv.",
    "na": "n./adj.",
    "interj": "int.",
}


def clean_query(raw: str) -> str:
    """Trim surrounding punctuation/quotes and normalize internal whitespace."""
    if not isinstance(raw, str) or not raw:
        return ""
    text = raw[:512].replace("\u2019", "'").replace("\u2018", "'").replace("\u00a0", " ")
    text = _EDGE_TRIM_RE.sub("", text)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    return text


def parse_meanings(translation: str | None) -> list[dict[str, str]]:
    """Split ECDICT translation text into structured POS + Chinese meaning items."""
    if not translation:
        return []
    normalized = translation.replace("\\n", "\n").replace("\\r", "")
    items: list[dict[str, str]] = []
    for raw_line in normalized.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _POS_PREFIX_RE.match(line)
        if match:
            raw_pos = re.sub(r"\s+", "", match.group(1).lower())
            pos = _POS_NORMALIZE.get(raw_pos, f"{raw_pos}.")
            text = match.group(2).strip()
        else:
            pos = ""
            text = line
        if text:
            items.append({"pos": pos, "text": text})
    return items


def parse_tags(tag_str: str | None, *, limit: int = 4) -> list[str]:
    """Extract concise exam tags in priority order."""
    if not tag_str:
        return []
    codes = {part.strip().lower() for part in tag_str.split() if part.strip()}
    result: list[str] = []
    for code in TAG_PRIORITY:
        if code in codes:
            result.append(TAG_LABELS[code])
            if len(result) >= limit:
                break
    return result


def parse_exchange(exchange: str | None) -> dict[str, str]:
    """Parse ECDICT exchange field like 'p:ran/d:run/i:running/0:run/1:i'."""
    result: dict[str, str] = {}
    if not exchange:
        return result
    for part in exchange.split("/"):
        if ":" not in part:
            continue
        key, val = part.split(":", 1)
        key = key.strip()
        val = val.strip()
        if key and val:
            result[key] = val
    return result


def _describe_exchange_forms(code_str: str) -> str:
    labels: list[str] = []
    for ch in code_str:
        label = EXCHANGE_FORM_LABELS.get(ch)
        if label and label not in labels:
            labels.append(label)
    return " / ".join(labels)


def _is_redirect_only_translation(meanings: list[dict[str, str]]) -> bool:
    if not meanings:
        return True
    if len(meanings) > 2:
        return False
    return all(_REDIRECT_ONLY_RE.match(item["text"].strip()) for item in meanings)


def generate_lemma_candidates(word: str) -> list[tuple[str, str]]:
    """Generate ordered (candidate_lemma, form_label) pairs for rule-based lemmatization."""
    low = word.lower()
    if len(low) <= 2 or " " in low:
        return []
    candidates: list[tuple[str, str]] = []
    seen: set[str] = {low}

    def add(cand: str, label: str) -> None:
        if len(cand) >= 2 and cand not in seen:
            seen.add(cand)
            candidates.append((cand, label))

    # Possessive
    if low.endswith("'s"):
        add(low[:-2], "所有格")

    # Plurals / 3rd person singular
    if low.endswith("ies") and len(low) > 4:
        add(low[:-3] + "y", "复数 / 第三人称单数")
    if low.endswith("ves") and len(low) > 4:
        add(low[:-3] + "f", "复数")
        add(low[:-3] + "fe", "复数")
    if low.endswith(("ses", "xes", "zes", "ches", "shes", "oes")) and len(low) > 4:
        add(low[:-2], "复数 / 第三人称单数")
    if low.endswith("s") and not low.endswith("ss") and len(low) > 3:
        add(low[:-1], "复数 / 第三人称单数")

    # Past / past participle (-ed)
    if low.endswith("ied") and len(low) > 4:
        add(low[:-3] + "y", "过去式 / 过去分词")
    if low.endswith("ed") and len(low) > 4:
        stem = low[:-2]
        if len(stem) >= 3 and stem[-1] == stem[-2] and stem[-1] not in "aeiou":
            add(stem[:-1], "过去式 / 过去分词")
        add(stem, "过去式 / 过去分词")
        add(low[:-1], "过去式 / 过去分词")  # e.g. applied/baked -> bake

    # Present participle / gerund (-ing)
    if low.endswith("ying") and len(low) > 5:
        add(low[:-4] + "ie", "现在分词")
    if low.endswith("ing") and len(low) > 5:
        stem = low[:-3]
        if len(stem) >= 3 and stem[-1] == stem[-2] and stem[-1] not in "aeiou":
            add(stem[:-1], "现在分词")
        add(stem, "现在分词")
        add(stem + "e", "现在分词")

    # Comparative / superlative
    if low.endswith("ier") and len(low) > 4:
        add(low[:-3] + "y", "比较级")
    elif low.endswith("er") and len(low) > 4:
        stem = low[:-2]
        if len(stem) >= 3 and stem[-1] == stem[-2] and stem[-1] not in "aeiou":
            add(stem[:-1], "比较级")
        add(stem, "比较级")
        add(low[:-1], "比较级")

    if low.endswith("iest") and len(low) > 5:
        add(low[:-4] + "y", "最高级")
    elif low.endswith("est") and len(low) > 5:
        stem = low[:-3]
        if len(stem) >= 3 and stem[-1] == stem[-2] and stem[-1] not in "aeiou":
            add(stem[:-1], "最高级")
        add(stem, "最高级")
        add(low[:-2], "最高级")

    return candidates


def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi  # type: ignore

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def _looks_like_audio(data: bytes, content_type: str) -> bool:
    if len(data) < 200:
        return False
    ct = (content_type or "").lower()
    if "audio" in ct or "mpeg" in ct or "octet-stream" in ct:
        # Reject HTML error pages disguised as octet-stream
        head = data[:32].lstrip().lower()
        if head.startswith((b"<!doctype", b"<html", b"{", b"[")):
            return False
        return True
    # Check MP3 magic bytes (ID3 or MPEG frame sync)
    if data.startswith(b"ID3") or (data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return True
    return False


class DictionaryService:
    """Offline ECDICT lookup service with cached US/UK pronunciation audio proxy."""

    DEFAULT_MAX_AUDIO_CACHE_FILES = 500
    DEFAULT_MAX_AUDIO_CACHE_BYTES = 50 * 1024 * 1024

    def __init__(
        self,
        data_dir: Path,
        db_path: Path | None = None,
        audio_cache_dir: Path | None = None,
        *,
        max_audio_cache_files: int | None = None,
        max_audio_cache_bytes: int | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self._explicit_db_path = Path(db_path) if db_path else None
        self.audio_cache_dir = Path(audio_cache_dir) if audio_cache_dir else self.data_dir / "dict-audio-cache"
        self.max_audio_cache_files = max(
            1,
            int(
                max_audio_cache_files
                if max_audio_cache_files is not None
                else os.environ.get("LEARNING_DICT_AUDIO_CACHE_MAX_FILES", self.DEFAULT_MAX_AUDIO_CACHE_FILES)
            ),
        )
        self.max_audio_cache_bytes = max(
            1024,
            int(
                max_audio_cache_bytes
                if max_audio_cache_bytes is not None
                else os.environ.get("LEARNING_DICT_AUDIO_CACHE_MAX_BYTES", self.DEFAULT_MAX_AUDIO_CACHE_BYTES)
            ),
        )
        self._cache_lock = threading.Lock()

    @property
    def db_path(self) -> Path:
        if self._explicit_db_path is not None:
            return self._explicit_db_path
        env_path = (os.environ.get("LEARNING_ECDICT_DB") or "").strip()
        if env_path:
            return Path(env_path).expanduser()
        portable_dict = self.data_dir / "dict" / "ecdict.db"
        if portable_dict.is_file():
            return portable_dict
        primary = self.data_dir / "ecdict.db"
        if primary.is_file():
            return primary
        fallback = PROJECT_ROOT / "data" / "ecdict.db"
        if fallback.is_file():
            return fallback
        if (self.data_dir / "dict").is_dir():
            return portable_dict
        return primary

    def _connect(self) -> sqlite3.Connection | None:
        path = self.db_path
        if not path.is_file():
            return None
        from .portable import sqlite_readonly_uri
        uri = sqlite_readonly_uri(path)
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        conn.row_factory = sqlite3.Row
        return conn

    def _query_exact(self, conn: sqlite3.Connection, word: str) -> sqlite3.Row | None:
        rows = conn.execute(
            "SELECT word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange "
            "FROM stardict WHERE word = ? COLLATE NOCASE LIMIT 4",
            (word,),
        ).fetchall()
        if not rows:
            return None
        # Prefer exact case match with translation, then any match with translation.
        for row in rows:
            if row["word"] == word and (row["translation"] or "").strip():
                return row
        for row in rows:
            if (row["translation"] or "").strip():
                return row
        return rows[0]

    def status(self) -> dict[str, object]:
        path = self.db_path
        expected = self.data_dir / "dict" / "ecdict.db"
        conn = self._connect()
        if conn is None:
            return {
                "available": False,
                "dbPath": str(path),
                "expectedPath": str(expected),
                "entries": 0,
                "setupHint": f"离线词典库尚未安装，可将 ecdict.db 放入 {expected} 或运行 scripts/setup_ecdict.py 下载初始化。",
            }
        try:
            count = int(conn.execute("SELECT COUNT(*) FROM stardict").fetchone()[0])
            return {
                "available": True,
                "dbPath": str(path),
                "expectedPath": str(expected),
                "entries": count,
            }
        except sqlite3.Error:
            return {
                "available": False,
                "dbPath": str(path),
                "expectedPath": str(expected),
                "entries": 0,
                "setupHint": f"离线词典库读取失败，请检查 {path} 或重新运行 scripts/setup_ecdict.py 初始化。",
            }
        finally:
            conn.close()

    def lookup(self, raw_query: str) -> dict[str, object]:
        cleaned = clean_query(raw_query)
        if not cleaned or not _HAS_ENGLISH_RE.search(cleaned):
            raise ValueError("请输入需要查询的英文单词或短语")
        if len(cleaned) > 120:
            cleaned = cleaned[:120].strip()

        tokens = cleaned.split()
        is_phrase = len(tokens) > 1

        conn = self._connect()
        if conn is None:
            return {
                "found": False,
                "available": False,
                "query": cleaned,
                "word": cleaned,
                "isPhrase": is_phrase,
                "phonetic": "",
                "meanings": [],
                "tags": [],
                "lemma": None,
                "lemmaHint": None,
                "message": "离线词典库尚未初始化，可直接点击下方按钮朗读（运行 python3 scripts/setup_ecdict.py 可安装词库）",
            }

        try:
            # 1. Direct lookup (also handles hyphenated / underscore variants)
            row = self._query_exact(conn, cleaned)
            if row is None and "_" in cleaned:
                row = self._query_exact(conn, cleaned.replace("_", " "))
            if row is None and "-" in cleaned:
                row = self._query_exact(conn, cleaned.replace("-", " "))

            lemma_word: str | None = None
            lemma_hint: str | None = None
            lemma_row: sqlite3.Row | None = None

            if row is not None:
                ex = parse_exchange(row["exchange"])
                base_lemma = ex.get("0")
                if base_lemma and base_lemma.lower() != row["word"].lower():
                    lemma_word = base_lemma
                    form_desc = _describe_exchange_forms(ex.get("1", ""))
                    lemma_hint = f"{form_desc} · 原形 {base_lemma}" if form_desc else f"原形 {base_lemma}"
                    lemma_row = self._query_exact(conn, base_lemma)

                meanings = parse_meanings(row["translation"])
                phonetic = (row["phonetic"] or "").strip()
                tags = parse_tags(row["tag"])

                # If the inflected entry only has a stub/redirect translation, OR the user queried
                # a lowercase word that only matched a capitalized proper-noun entry (e.g.
                # "transformers" -> "Transformers" movie) while the lowercase lemma exists,
                # use the lemma's full meanings/phonetic/tags.
                is_proper_noun_mismatch = (
                    cleaned[0].islower()
                    and bool(row["word"])
                    and row["word"][0].isupper()
                    and lemma_row is not None
                    and bool(lemma_row["word"])
                    and lemma_row["word"][0].islower()
                )
                if lemma_row is not None and (_is_redirect_only_translation(meanings) or is_proper_noun_mismatch):
                    lemma_meanings = parse_meanings(lemma_row["translation"])
                    if lemma_meanings:
                        meanings = lemma_meanings
                        if not phonetic or is_proper_noun_mismatch:
                            phonetic = (lemma_row["phonetic"] or "").strip() or phonetic
                        if not tags or is_proper_noun_mismatch:
                            tags = parse_tags(lemma_row["tag"]) or tags
                elif lemma_row is not None and not phonetic:
                    phonetic = (lemma_row["phonetic"] or "").strip()

                display_word = cleaned if is_proper_noun_mismatch else row["word"]
                if meanings:
                    return {
                        "found": True,
                        "available": True,
                        "query": cleaned,
                        "word": display_word,
                        "isPhrase": is_phrase,
                        "phonetic": phonetic,
                        "meanings": meanings,
                        "tags": tags,
                        "lemma": lemma_word,
                        "lemmaHint": lemma_hint,
                        "collins": int(row["collins"] or 0),
                        "oxford": bool(row["oxford"]),
                    }

            # 2. Rule-based lemmatization fallback for single English words
            if not is_phrase:
                for cand, form_label in generate_lemma_candidates(cleaned):
                    cand_row = self._query_exact(conn, cand)
                    if cand_row is None:
                        continue
                    cand_meanings = parse_meanings(cand_row["translation"])
                    if not cand_meanings:
                        continue
                    return {
                        "found": True,
                        "available": True,
                        "query": cleaned,
                        "word": cleaned,
                        "isPhrase": False,
                        "phonetic": (cand_row["phonetic"] or "").strip(),
                        "meanings": cand_meanings,
                        "tags": parse_tags(cand_row["tag"]),
                        "lemma": cand_row["word"],
                        "lemmaHint": f"{form_label} · 原形 {cand_row['word']}",
                        "collins": int(cand_row["collins"] or 0),
                        "oxford": bool(cand_row["oxford"]),
                    }

            # 3. Graceful miss (phrase or unlisted term)
            msg = (
                "离线词典未收录该英文短语，可直接点击下方 US / UK 按钮朗读。"
                if is_phrase
                else "离线词典暂未收录该词，可直接点击下方 US / UK 按钮朗读。"
            )
            return {
                "found": False,
                "available": True,
                "query": cleaned,
                "word": cleaned,
                "isPhrase": is_phrase,
                "phonetic": "",
                "meanings": [],
                "tags": [],
                "lemma": None,
                "lemmaHint": None,
                "message": msg,
            }
        except sqlite3.Error:
            return {
                "found": False,
                "available": False,
                "query": cleaned,
                "word": cleaned,
                "isPhrase": is_phrase,
                "phonetic": "",
                "meanings": [],
                "tags": [],
                "lemma": None,
                "lemmaHint": None,
                "message": "离线词典库读取失败，可直接点击下方按钮朗读（请检查或重新初始化 ecdict.db）",
            }
        finally:
            conn.close()

    def _prune_audio_cache(self) -> None:
        """Keep audio cache within configured file count and byte budgets (evict oldest mtime first)."""
        with self._cache_lock:
            if not self.audio_cache_dir.is_dir():
                return
            entries: list[tuple[float, int, Path]] = []
            total_bytes = 0
            try:
                for p in self.audio_cache_dir.iterdir():
                    if not p.is_file() or p.suffix != ".mp3":
                        continue
                    try:
                        st = p.stat()
                    except OSError:
                        continue
                    entries.append((st.st_mtime, st.st_size, p))
                    total_bytes += st.st_size
            except OSError:
                return
            if len(entries) <= self.max_audio_cache_files and total_bytes <= self.max_audio_cache_bytes:
                return
            entries.sort(key=lambda item: item[0])
            remaining_count = len(entries)
            for _mtime, size, path in entries:
                if remaining_count <= self.max_audio_cache_files and total_bytes <= self.max_audio_cache_bytes:
                    break
                try:
                    path.unlink(missing_ok=True)
                    remaining_count -= 1
                    total_bytes -= size
                except OSError:
                    continue

    def get_audio(self, raw_word: str, accent: str = "us", *, timeout: float = 2.5) -> tuple[bytes, str, bool] | None:
        """Return (audio_bytes, content_type, from_cache) or None if unavailable."""
        cleaned = clean_query(raw_word)
        if not cleaned or len(cleaned) > 60 or not _AUDIO_VALID_RE.match(cleaned):
            return None
        accent_str = accent if isinstance(accent, str) else "us"
        norm_accent = "uk" if accent_str.strip().lower() in ("uk", "gb", "en-gb") else "us"
        key = hashlib.sha256(f"{norm_accent}:{cleaned.lower()}".encode("utf-8")).hexdigest()[:32]
        cache_file = self.audio_cache_dir / f"{norm_accent}_{key}.mp3"

        if cache_file.is_file():
            try:
                cached = cache_file.read_bytes()
                if len(cached) >= 200:
                    try:
                        os.utime(cache_file, None)
                    except OSError:
                        pass
                    return cached, "audio/mpeg", True
            except OSError:
                pass

        if os.environ.get("LEARNING_DICT_AUDIO_OFFLINE") == "1":
            return None

        # Public free Youdao dictionary voice endpoint: type=2 (US), type=1 (UK)
        voice_type = 1 if norm_accent == "uk" else 2
        url = f"https://dict.youdao.com/dictvoice?audio={urllib.parse.quote(cleaned)}&type={voice_type}"
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
                "Accept": "audio/mpeg,audio/*;q=0.9,*/*;q=0.5",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
                if resp.status != 200:
                    return None
                content_type = resp.headers.get("Content-Type", "audio/mpeg")
                data = resp.read(512 * 1024)
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ssl.SSLError):
            return None

        if not _looks_like_audio(data, content_type):
            return None

        tmp_path: Path | None = None
        try:
            self.audio_cache_dir.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(prefix=".audio-", suffix=".tmp", dir=str(self.audio_cache_dir))
            tmp_path = Path(tmp_name)
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
            tmp_path.replace(cache_file)
            tmp_path = None
            self._prune_audio_cache()
        except OSError:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass

        return data, "audio/mpeg", False
