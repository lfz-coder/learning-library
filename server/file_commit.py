"""SQLite outbox for publishing staged library files after a durable commit."""
import errno
import hashlib
import os
import sys
import shutil
import tempfile
from contextlib import contextmanager
from pathlib import Path


def flush(fd):
    os.fsync(fd)
    if sys.platform == "darwin":
        import fcntl
        fcntl.fcntl(fd, fcntl.F_FULLFSYNC)


def durable_parent(path):
    missing = []
    parent = path.parent
    while not parent.exists():
        missing.append(parent)
        parent = parent.parent
    for folder in reversed(missing):
        folder.mkdir(exist_ok=True)
        sync_dir(folder.parent)


def reserve(path, size):
    if shutil.disk_usage(path).free < size + 256 * 1024:
        raise OSError(errno.ENOSPC, f"空间不足，请在 {path} 所在卷释放至少 {size + 262144} 字节并重启，勿删除资料和暂存")


def sync_dir(path):
    if os.name == "nt":
        return
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def digest(path):
    with path.open("rb") as f:
        value = hashlib.sha256()
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            value.update(chunk)
        return value.hexdigest()


def publish(stage, target, checksum):
    durable_parent(target)
    if target.is_file() and digest(target) == checksum:
        sync_dir(target.parent)
        return
    if digest(stage) != checksum:
        raise IOError(f"暂存文件校验失败 {stage}")
    if stage.stat().st_dev == target.parent.stat().st_dev:
        os.replace(stage, target)
        sync_dir(target.parent)
        sync_dir(stage.parent)
        return
    reserve(target.parent, stage.stat().st_size)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        name = Path(tmp.name)
    try:
        shutil.copyfile(stage, name)
        with name.open("rb") as handle:
            flush(handle.fileno())
        if digest(name) != checksum:
            raise IOError("文件写入不完整")
        os.replace(name, target)
        sync_dir(target.parent)
    finally:
        name.unlink(missing_ok=True)


def stage_prefix(store):
    key = hashlib.sha256(os.fsencode(store.path.resolve())).hexdigest()[:24]
    return f".ll-stage-{key}-"


def recover(store):
    with store.lock, store.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE IF NOT EXISTS pending_files(stage TEXT PRIMARY KEY, target TEXT UNIQUE, checksum TEXT)")
        rows = conn.execute("SELECT * FROM pending_files").fetchall()
        # Creation, sweeping and publishing all hold the same SQLite writer lock.
        # Legacy unregistered directories have no database owner, leave them alone.
        parent = store.path.resolve().parent
        live = {Path(row[0]).parent for row in rows}
        for folder in parent.glob(stage_prefix(store) + "*"):
            if folder not in live and not folder.is_symlink() and folder.is_dir():
                if all(f.name.isdecimal() and f.is_file() and not f.is_symlink() for f in folder.iterdir()):
                    shutil.rmtree(folder, ignore_errors=True)
        # Check peak allocation per destination volume before replacing any
        # original. Only cross-volume copies need another payload allocation.
        volumes = {}
        for stage, target, checksum in rows:
            src, dst = Path(stage), Path(target)
            if not src.exists():
                continue  # a previous rename is verified by publish()
            ancestor = dst.parent
            while not ancestor.exists():
                ancestor = ancestor.parent
            device = ancestor.stat().st_dev
            if src.stat().st_dev == device or (dst.is_file() and digest(dst) == checksum):
                continue
            size = src.stat().st_size
            net, peak, _ = volumes.get(device, (0, 0, ancestor))
            peak = max(peak, net + size)
            old = dst.stat() if dst.is_file() else None
            released = getattr(old, "st_blocks", 0) * 512 if old and old.st_nlink == 1 else 0
            volumes[device] = (net + size - released, peak, ancestor)
        for _, peak, ancestor in volumes.values():
            reserve(ancestor, peak)
        for stage, target, checksum in rows:
            publish(Path(stage), Path(target), checksum)
        conn.execute("DELETE FROM pending_files")
        conn.commit()
        conn.execute("BEGIN IMMEDIATE")
        # Remove only registered stage files. Never recursively remove an
        # unknown legacy directory based solely on its prefix.
        for stage, _, _ in rows:
            path = Path(stage)
            if path.parent.parent == parent and path.parent.name.startswith(".ll-stage-") and path.name.isdecimal():
                try:
                    path.unlink(missing_ok=True)
                    path.parent.rmdir()
                except OSError:
                    pass


@contextmanager
def file_commit(store, root, files):
    """Reuse one connection for all nested store operations, including LAN imports."""
    root = root.resolve()
    with store.lock:
        folder = None
        committing = False
        try:
            with store.db() as conn:
                conn.execute("BEGIN IMMEDIATE")
                if conn.execute("SELECT 1 FROM pending_files").fetchone():
                    raise IOError("有未完成的文件恢复，请重启服务")
                folder = Path(tempfile.mkdtemp(dir=store.path.resolve().parent, prefix=stage_prefix(store)))
                targets = set()
                for index, (source, rel) in enumerate(files):
                    target = (root / rel).resolve()
                    if not target.is_relative_to(root) or target == root or target.is_dir():
                        raise ValueError("恢复文件路径冲突")
                    if target in targets or any(parent.exists() and not parent.is_dir() for parent in target.parents):
                        raise ValueError("恢复文件路径冲突")
                    targets.add(target)
                    stage = folder / str(index)
                    reserve(folder, source.stat().st_size)
                    shutil.copyfile(source, stage)
                    with stage.open("rb") as handle:
                        flush(handle.fileno())
                    checksum = digest(stage)
                    if digest(source) != checksum:
                        raise IOError("暂存文件写入不完整")
                    conn.execute("INSERT INTO pending_files VALUES(?,?,?)", (str(stage), str(target), checksum))
                if any(parent in targets for path in targets for parent in path.parents):
                    raise ValueError("文件与目录路径冲突")
                sync_dir(folder)
                sync_dir(folder.parent)
                store._batch.conn = conn
                try:
                    yield
                finally:
                    store._batch.conn = None
                committing = True
            recover(store)
            if not targets:
                shutil.rmtree(folder, ignore_errors=True)
        except BaseException as exc:
            if committing:
                store._blocked = True
                raise RuntimeError(f"提交或文件恢复失败，请保留 {folder}，检查磁盘空间后重启服务") from exc
            if folder is not None:
                shutil.rmtree(folder, ignore_errors=True)
            raise
