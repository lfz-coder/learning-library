import errno
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from server.task_store import TaskStore
from server.backup import restore_backup_zip
from server.file_commit import file_commit

WORKER = """
import os, signal, sys
from pathlib import Path
from server.task_store import TaskStore
from server import file_commit as fc
root = Path(sys.argv[1])
when = sys.argv[2]
def kill():
    os.kill(os.getpid(), signal.SIGKILL)
publish = fc.publish
def crash(*args):
    if when == 'committed':
        kill()
    publish(*args)
    kill()
fc.publish = crash
store = TaskStore(root / 'db')
with fc.file_commit(store, root, [(root / 'new', 'a'), (root / 'new', 'b')]):
    with store.db() as conn:
        conn.execute("INSERT INTO diagnostics(task_id,level,code,message,created_at) VALUES('t','i','c','saved','now')")
    if when == 'before':
        kill()
"""


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / 'db'
        self.store = TaskStore(self.db)
        for name in ['a', 'b']:
            (self.root / name).write_bytes(b'old')
        (self.root / 'new').write_bytes(b'new')

    def crash(self, phase):
        result = subprocess.run([sys.executable, '-c', WORKER, str(self.root), phase], timeout=20)
        self.assertEqual(result.returncode, -signal.SIGKILL)

    def check(self, committed):
        for _ in range(2):
            store = TaskStore(self.db)
            with store.db() as conn:
                self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM diagnostics").fetchone()[0], int(committed))
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM pending_files").fetchone()[0], 0)
            for name in ['a', 'b']:
                self.assertEqual((self.root / name).read_bytes(), b'new' if committed else b'old')

    @unittest.skipUnless(os.name == 'posix', 'requires SIGKILL')
    def test_kill_before_commit(self):
        self.crash('before')
        self.assertTrue(list(self.root.glob('.ll-stage-*')))
        self.check(False)
        self.assertFalse(list(self.root.glob('.ll-stage-*')))

    @unittest.skipUnless(os.name == 'posix', 'requires SIGKILL')
    def test_kill_after_commit_and_during_recovery(self):
        self.crash('committed')
        self.crash('publishing')
        self.check(True)

    def test_short_copy(self):
        def partial(source, dest):
            dest.write_bytes(b'n')
        with patch('server.file_commit.shutil.copyfile', partial), self.assertRaises(IOError):
            with file_commit(self.store, self.root, [(self.root / 'new', 'a')]):
                self.fail('short copy reached database')
        self.check(False)

    def test_full_disk_after_commit(self):
        with patch('server.file_commit.os.replace', side_effect=OSError(errno.ENOSPC, 'full')):
            with self.assertRaises(RuntimeError):
                with file_commit(self.store, self.root, [(self.root / 'new', 'a'), (self.root / 'new', 'b')]):
                    with self.store.db() as conn:
                        conn.execute("INSERT INTO diagnostics(task_id,level,code,message,created_at) VALUES('t','i','c','saved','now')")
            with self.assertRaises(RuntimeError):
                TaskStore(self.db)
            with self.assertRaises(RuntimeError):
                self.store.list_sources()
        self.check(True)

    def test_truncated_backup_inventory(self):
        archive = self.root / 'test.zip'
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('backup.json', '{"notes":[]}')
            z.writestr('backup_meta.json', '{"contentFiles":2}')
            z.writestr('content/a', 'new')
        with self.assertRaises(ValueError):
            restore_backup_zip(self.store, self.root, archive)
        self.check(False)

    def test_sweep_ignores_live_unknown_and_other_databases(self):
        import concurrent.futures
        from server.file_commit import stage_prefix
        unknown = self.root / (stage_prefix(self.store) + 'unknown')
        unknown.mkdir()
        (unknown / 'keep').touch()
        with concurrent.futures.ThreadPoolExecutor() as pool:
            with file_commit(self.store, self.root, [(self.root / 'new', 'a')]):
                stage = next(self.root.glob(stage_prefix(self.store) + '*/0'))
                TaskStore(self.root / 'other')
                future = pool.submit(TaskStore, self.db)
                with self.assertRaises(TimeoutError):
                    future.result(timeout=.1)
                self.assertTrue(stage.is_file())
            future.result(timeout=5)
        TaskStore(self.db)
        self.assertTrue((unknown / 'keep').exists())
        self.assertFalse(stage.exists())
        self.assertEqual((self.root / 'a').read_bytes(), b'new')

    def test_rename_does_not_need_a_second_copy(self):
        from server.file_commit import publish, digest
        stage = self.root / 'new'
        checksum = digest(stage)
        with patch('server.file_commit.shutil.copyfile', side_effect=AssertionError):
            publish(stage, self.root / 'a', checksum)
            publish(stage, self.root / 'a', checksum)
        self.assertEqual((self.root / 'a').read_bytes(), b'new')

    def test_crawler_flush_failure_preserves_snapshot(self):
        from server.snapshot_files import publish
        with patch('server.snapshot_files.flush', side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                publish(self.root / 'a', b'replacement')
        self.assertEqual((self.root / 'a').read_bytes(), b'old')
