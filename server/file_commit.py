"""SQLite outbox for publishing staged library files after a durable commit."""
import errno
import hashlib
import os
import sys
import shutil
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path, PurePosixPath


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


def _is_abs_stored_path(raw: str) -> bool:
    if not raw:
        return False
    if len(raw) >= 2 and raw[0].isalpha() and raw[1] == ":":
        return True
    return raw.startswith("/") or raw.startswith("\\") or Path(raw).is_absolute()


def _ensure_library_id(conn) -> str:
    conn.execute("CREATE TABLE IF NOT EXISTS app_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    row = conn.execute("SELECT value FROM app_meta WHERE key='library_id'").fetchone()
    if row and row[0]:
        return str(row[0])
    lib_id = str(uuid.uuid4())
    conn.execute("INSERT OR IGNORE INTO app_meta(key, value) VALUES('library_id', ?)", (lib_id,))
    row = conn.execute("SELECT value FROM app_meta WHERE key='library_id'").fetchone()
    return str(row[0]) if row and row[0] else lib_id


def _encode_stage_path(stage: Path, db_dir: Path) -> str:
    return stage.resolve().relative_to(db_dir).as_posix()


def _decode_stage_path(raw: str, db_dir: Path) -> Path:
    if _is_abs_stored_path(raw):
        return Path(raw)
    return db_dir / PurePosixPath(raw)


def _encode_target_path(target: Path, store) -> str:
    resolved_target = target.resolve()
    data_root = getattr(store, "data_root", None)
    if data_root is not None:
        resolved_data = Path(data_root).resolve()
        if resolved_target.is_relative_to(resolved_data):
            return resolved_target.relative_to(resolved_data).as_posix()
    db_dir = store.path.resolve().parent
    if resolved_target.is_relative_to(db_dir):
        return resolved_target.relative_to(db_dir).as_posix()
    content_root = getattr(store, "content_root", None)
    if content_root is not None:
        resolved_content = Path(content_root).resolve()
        if resolved_target.is_relative_to(resolved_content):
            return "content:" + resolved_target.relative_to(resolved_content).as_posix()
    return str(resolved_target)


def _decode_target_path(raw: str, store) -> Path:
    if raw.startswith("content:"):
        content_root = getattr(store, "content_root", None)
        if content_root is not None:
            return Path(content_root).resolve() / PurePosixPath(raw[len("content:"):])
    if _is_abs_stored_path(raw):
        return Path(raw)
    data_root = getattr(store, "data_root", None)
    base = Path(data_root).resolve() if data_root is not None else store.path.resolve().parent
    return base / PurePosixPath(raw)


def stage_prefix(store, conn=None):
    cached = getattr(store, "_library_id_cache", None)
    if cached:
        lib_id = cached
    elif conn is not None:
        lib_id = _ensure_library_id(conn)
        store._library_id_cache = lib_id
    else:
        with store.db() as db_conn:
            lib_id = _ensure_library_id(db_conn)
            store._library_id_cache = lib_id
    key = hashlib.sha256(lib_id.encode("utf-8")).hexdigest()[:24]
    return f".ll-stage-{key}-"


def recover(store):
    with store.lock, store.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE IF NOT EXISTS pending_files(stage TEXT PRIMARY KEY, target TEXT UNIQUE, checksum TEXT)")
        prefix = stage_prefix(store, conn=conn)
        rows = conn.execute("SELECT stage, target, checksum FROM pending_files").fetchall()
        # Creation, sweeping and publishing all hold the same SQLite writer lock.
        # Legacy unregistered directories have no database owner, leave them alone.
        parent = store.path.resolve().parent
        resolved_rows = [
            (_decode_stage_path(row[0], parent), _decode_target_path(row[1], store), row[2])
            for row in rows
        ]
        live = {src.parent for src, _, _ in resolved_rows}
        # Sweep both new library_id-based prefix and legacy path-hash prefix.
        legacy_key = hashlib.sha256(os.fsencode(store.path.resolve())).hexdigest()[:24]
        prefixes = {prefix, f".ll-stage-{legacy_key}-"}
        for pfx in prefixes:
            for folder in parent.glob(pfx + "*"):
                if folder not in live and not folder.is_symlink() and folder.is_dir():
                    if all(f.name.isdecimal() and f.is_file() and not f.is_symlink() for f in folder.iterdir()):
                        shutil.rmtree(folder, ignore_errors=True)
        # Check peak allocation per destination volume before replacing any
        # original. Only cross-volume copies need another payload allocation.
        volumes = {}
        for src, dst, checksum in resolved_rows:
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
        for src, dst, checksum in resolved_rows:
            publish(src, dst, checksum)
        conn.execute("DELETE FROM pending_files")
        conn.commit()
        conn.execute("BEGIN IMMEDIATE")
        # Remove only registered stage files. Never recursively remove an
        # unknown legacy directory based solely on its prefix.
        for path, _, _ in resolved_rows:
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
    db_dir = store.path.resolve().parent
    with store.lock:
        folder = None
        committing = False
        try:
            with store.db() as conn:
                conn.execute("BEGIN IMMEDIATE")
                if conn.execute("SELECT 1 FROM pending_files").fetchone():
                    raise IOError("有未完成的文件恢复，请重启服务")
                prefix = stage_prefix(store, conn=conn)
                folder = Path(tempfile.mkdtemp(dir=db_dir, prefix=prefix))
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
                    stored_stage = _encode_stage_path(stage, db_dir)
                    stored_target = _encode_target_path(target, store)
                    conn.execute("INSERT INTO pending_files VALUES(?,?,?)", (stored_stage, stored_target, checksum))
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
