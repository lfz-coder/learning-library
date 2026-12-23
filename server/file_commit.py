"""SQLite outbox for publishing staged library files after a durable commit."""
import hashlib
import os
import shutil
import tempfile
from contextlib import contextmanager
from pathlib import Path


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
    if digest(stage) != checksum:
        raise IOError(f"暂存文件校验失败 {stage}")
    parent = target.parent
    missing = []
    while not parent.exists():
        missing.append(parent)
        parent = parent.parent
    for folder in reversed(missing):
        folder.mkdir(exist_ok=True)
        sync_dir(folder.parent)
    if target.is_file() and digest(target) == checksum:
        sync_dir(target.parent)
        return
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        name = Path(tmp.name)
    try:
        shutil.copyfile(stage, name)
        with name.open("rb") as handle:
            os.fsync(handle.fileno())
        if digest(name) != checksum:
            raise IOError("文件写入不完整")
        os.replace(name, target)
        sync_dir(target.parent)
    finally:
        name.unlink(missing_ok=True)


def recover(store):
    with store.lock, store.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE IF NOT EXISTS pending_files(stage TEXT PRIMARY KEY, target TEXT UNIQUE, checksum TEXT)")
        rows = conn.execute("SELECT * FROM pending_files").fetchall()
        for stage, target, checksum in rows:
            publish(Path(stage), Path(target), checksum)
        conn.execute("DELETE FROM pending_files")
        conn.commit()
        for folder in {Path(row[0]).parent for row in rows}:
            if folder.parent == store.path.resolve().parent and folder.name.startswith(".ll-stage-"):
                shutil.rmtree(folder, ignore_errors=True)


@contextmanager
def file_commit(store, root, files):
    """Reuse one connection for all nested store operations, including LAN imports."""
    root = root.resolve()
    with store.lock:
        folder = Path(tempfile.mkdtemp(dir=store.path.resolve().parent, prefix=".ll-stage-"))
        committing = False
        try:
            with store.db() as conn:
                conn.execute("BEGIN IMMEDIATE")
                if conn.execute("SELECT 1 FROM pending_files").fetchone():
                    raise IOError("有未完成的文件恢复，请重启服务")
                targets = set()
                for index, (source, rel) in enumerate(files):
                    target = (root / rel).resolve()
                    if not target.is_relative_to(root) or target == root or target.is_dir():
                        raise ValueError("恢复文件路径冲突")
                    if target in targets or any(parent.exists() and not parent.is_dir() for parent in target.parents):
                        raise ValueError("恢复文件路径冲突")
                    targets.add(target)
                    stage = folder / str(index)
                    shutil.copyfile(source, stage)
                    with stage.open("rb") as handle:
                        os.fsync(handle.fileno())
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
                folder.rmdir()
        except BaseException as exc:
            if committing:
                store._blocked = True
                raise RuntimeError(f"提交或文件恢复失败，请保留 {folder}，检查磁盘空间后重启服务") from exc
            shutil.rmtree(folder, ignore_errors=True)
            raise
