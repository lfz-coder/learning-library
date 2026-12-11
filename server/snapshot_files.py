"""Atomic writes and bounded-memory checks for local pages and assets."""
import hashlib
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Callable


@contextmanager
def stage(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = NamedTemporaryFile(dir=path.parent, delete=False)
    temp_path = Path(temp.name)
    try:
        with temp:
            temp.write(data)
        yield lambda: temp_path.replace(path)
    finally:
        temp_path.unlink(missing_ok=True)


def publish(path: Path, data: bytes) -> None:
    with stage(path, data) as commit:
        commit()


def identifier(value: str) -> str:
    return hashlib.sha1(value.encode()).hexdigest()[:12]


def matches_checksum(path: Path, checksum: str, check_cancelled: Callable[[], None]) -> bool:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(256 * 1024), b""):
                check_cancelled()
                digest.update(chunk)
    except FileNotFoundError:
        return False
    return digest.hexdigest() == checksum
