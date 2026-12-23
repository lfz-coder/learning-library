"""Atomic writes and bounded-memory checks for local pages and assets."""
import hashlib
from .file_commit import sync_dir, durable_parent, flush
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Callable


@contextmanager
def stage(path: Path, data: bytes):
    durable_parent(path)
    temp = NamedTemporaryFile(dir=path.parent, delete=False)
    temp_path = Path(temp.name)
    try:
        with temp:
            if temp.write(data) != len(data):
                raise IOError("文件写入不完整")
            temp.flush()
            flush(temp.fileno())

        def commit():
            temp_path.replace(path)
            sync_dir(path.parent)

        yield commit
    finally:
        temp_path.unlink(missing_ok=True)


def publish(path: Path, data: bytes) -> None:
    with stage(path, data) as commit:
        commit()


def publish_file(
    dest: Path,
    src: Path,
    check_cancelled: Callable[[], None] | None = None,
) -> tuple[int, str]:
    """Stream-copy src into dest atomically while computing (size, sha256) with bounded memory."""
    durable_parent(dest)
    digest = hashlib.sha256()
    total = 0
    temp = NamedTemporaryFile(dir=dest.parent, delete=False)
    temp_path = Path(temp.name)
    try:
        with temp, src.open("rb") as reader:
            for chunk in iter(lambda: reader.read(256 * 1024), b""):
                if check_cancelled is not None:
                    check_cancelled()
                if temp.write(chunk) != len(chunk):
                    raise IOError("资源写入不完整")
                digest.update(chunk)
                total += len(chunk)
            temp.flush()
            flush(temp.fileno())
        temp_path.replace(dest)
        sync_dir(dest.parent)
        return total, digest.hexdigest()
    finally:
        temp_path.unlink(missing_ok=True)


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
