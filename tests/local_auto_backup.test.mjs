import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, unzipSync, zipSync } from 'fflate'

import { runMigrations } from '../src/lib/backend/migrations.ts'
import { LocalBackendRouter } from '../src/lib/backend/localRouter.ts'
import {
  LocalAutoBackupManager,
  MemorySnapshotStorage,
  verifyAndExtractHotSnapshot,
} from '../src/lib/backend/localAutoBackup.ts'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')

class NodeSqliteExecutor {
  constructor() {
    this.db = new DatabaseSync(':memory:')
    this.inTx = false
  }
  async execute(sql) {
    this.db.exec(sql)
  }
  async run(sql, params = []) {
    const stmt = this.db.prepare(sql)
    const res = stmt.run(...params)
    return {
      changes: Number(res.changes ?? 0),
      lastId: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
    }
  }
  async query(sql, params = []) {
    const stmt = this.db.prepare(sql)
    return stmt.all(...params)
  }
  async transaction(fn) {
    if (this.inTx) return fn()
    this.inTx = true
    this.db.exec('BEGIN')
    try {
      const result = await fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    } finally {
      this.inTx = false
    }
  }
}

class MemoryFileStore {
  constructor() {
    this.files = new Map()
  }
  async writeText(relPath, content) {
    this.files.set(relPath, strToU8(content))
  }
  async writeBytes(relPath, data) {
    this.files.set(relPath, new Uint8Array(data))
  }
  async readText(relPath) {
    const buf = this.files.get(relPath)
    return buf ? new TextDecoder().decode(buf) : null
  }
  async listFiles() {
    return Array.from(this.files.keys())
  }
  async readBytes(relPath) {
    return this.files.get(relPath) ?? null
  }
  async exists(relPath) {
    return this.files.has(relPath)
  }
  async deletePath(relPath) {
    for (const k of Array.from(this.files.keys())) {
      if (k === relPath || k.startsWith(relPath + '/')) this.files.delete(k)
    }
  }
  toPublicUrl(relPath) {
    return `https://localhost/_capacitor_file_/content/${relPath}`
  }
}

test('Android LocalAutoBackupManager: create, dedup, tamper reject, restore + FTS5, router dirty & export', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const snapStorage = new MemorySnapshotStorage()
  const router = new LocalBackendRouter(db, fs, undefined, undefined, snapStorage)

  // Seed data through router routes -> verifies automatic dirty marking
  await router.handle('/api/sources', 'POST', {
    source: { id: 'm-book', name: '手机端书籍', description: '测试', kind: 'book' },
  })
  const createdCh = await router.handle('/api/library/m-book/chapters', 'POST', {
    title: '移动第一章',
    body: '<p>移动端深度学习正文</p>',
  })
  const pageId = createdCh.id
  await router.handle('/api/notes', 'POST', {
    note: {
      id: 'm-note-1',
      source_id: 'm-book',
      page_id: pageId,
      page_title: '移动第一章',
      quote: '深度学习',
      content: '手机便利贴内容',
      anchor: { prefix: '移动端', exact: '深度学习', suffix: '正文' },
      tags: ['AI', '移动'],
      color: 'amber',
    },
  })

  const statusDirty = await router.handle('/api/auto-backup/status', 'GET')
  assert.equal(statusDirty.dirty, true)
  assert.equal(statusDirty.health, 'pending')

  // Manual run creates snapshot
  const runRes = await router.handle('/api/auto-backup/run', 'POST', {})
  assert.equal(runRes.skipped, false)
  assert.ok(runRes.snapshotId)

  // Deduplication on unchanged realtime snapshot
  const dedupRes = await router.autoBackup.createSnapshot({ trigger: 'debounce', tier: 'realtime', force: false })
  assert.equal(dedupRes.skipped, true)
  assert.equal(dedupRes.reason, 'unchanged')

  // Single hot snapshot export bypasses 180MB limit and returns valid .koma-snap.zip
  const exp = await router.exportPayload(`/api/auto-backup/snapshots/${runRes.snapshotId}/download`)
  assert.ok(exp.filename.endsWith('.koma-snap.zip'))
  assert.ok(exp.bytes instanceof Uint8Array && exp.bytes.byteLength > 100)

  // Tampered SHA-256 must be rejected
  const unzipped = unzipSync(exp.bytes)
  const tamperedZip = zipSync({
    'manifest.json': unzipped['manifest.json'],
    'backup.json': strToU8('{"sources":[]}'),
  })
  await assert.rejects(() => verifyAndExtractHotSnapshot(tamperedZip), /SHA-256/)

  // Delete note & corrupt chapter, then Time Machine restore
  await router.handle('/api/notes/m-note-1', 'DELETE')
  await router.handle(`/api/library/m-book/chapters/${pageId}`, 'PUT', {
    title: '误改标题',
    body: '<p>误改内容</p>',
  })
  const notesAfterDelete = await router.handle(`/api/notes?sourceId=m-book&pageId=${pageId}`, 'GET')
  assert.equal(notesAfterDelete.length, 0)

  const restoreRes = await router.handle('/api/auto-backup/restore', 'POST', {
    snapshotId: runRes.snapshotId,
    mode: 'replace',
  })
  assert.equal(restoreRes.ok, true)
  assert.ok(restoreRes.preRestoreSnapshotId)

  const notesRestored = await router.handle(`/api/notes?sourceId=m-book&pageId=${pageId}`, 'GET')
  assert.equal(notesRestored.length, 1)
  assert.equal(notesRestored[0].content, '手机便利贴内容')
  assert.deepEqual(notesRestored[0].tags, ['AI', '移动'])
  assert.equal(notesRestored[0].anchor.exact, '深度学习')

  // FTS5 search immediately finds restored note
  const searchRes = await router.handle('/api/search?q=' + encodeURIComponent('手机便利贴内容'), 'GET')
  assert.ok(searchRes.items.some(it => it.itemId === 'm-note-1'))

  router.autoBackup.stop()
})

test('PC Python <-> Android LocalAutoBackupManager .koma-snap.zip 100% bidirectional roundtrip', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'll-hot-snap-roundtrip-'))
  try {
    const pcSnapOut = path.join(workDir, 'pc.koma-snap.zip')
    const androidSnapOut = path.join(workDir, 'android.koma-snap.zip')

    // Step 1: PC Python creates a rich hot snapshot
    const pyCreate = `
import json, shutil, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
from server.task_store import TaskStore
from server.chapters import Chapters
from server.models import SourceConfig
from server.auto_backup import AutoBackupManager

base = Path(${JSON.stringify(workDir)}) / "pc1"
store = TaskStore(base / "data" / "tasks.sqlite", local_prefs_path=base / "cache" / "prefs.json")
chapters = Chapters(store, base / "content")
grp = store.create_source_group("跨端书架")
store.save_source(SourceConfig("pc-book", "PC端书本", "", kind="book", description="来自PC的描述"))
store.set_source_group("pc-book", grp["id"])
store.set_source_pinned("pc-book", True)
ch = chapters.change("pc-book", None, "create", {"title": "PC第一章", "body": "<p>PC端原始正文</p>"})
pid = ch["id"]
chapters.reading_state("pc-book", pid, {"note": "PC页级笔记", "progress": 80, "bookmarked": True})
store.save_note({
    "id": "pc-note-1",
    "source_id": "pc-book",
    "page_id": pid,
    "page_title": "PC第一章",
    "quote": "PC端原始",
    "content": "PC端便利贴",
    "anchor": {"start": 0, "exact": "PC端原始", "prefix": "", "suffix": "正文"},
    "tags": ["PC", "同步"],
    "color": "sage",
    "cloze": True,
})
with store.db() as conn:
    conn.execute("INSERT INTO chapter_orders VALUES (?,?)", ("pc-book", 1))
    conn.execute(
        "INSERT INTO vocabulary(id, word_lower, word, phonetic, meanings_json, tags_json, source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("voc-pc-1", "snapshot", "snapshot", "/sn/", '["快照"]', '["tech"]', "pc-book", pid, "PC第一章", "hot snapshot", "重要", 2, 0, "2026-12-27T00:00:00Z", "2026-12-27T00:00:00Z"),
    )
    conn.execute(
        "INSERT INTO review_schedules(item_type, item_id, source_id, interval_days, ease_factor, reps, lapses, due_at, last_reviewed_at, last_rating, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        ("vocab", "voc-pc-1", "pc-book", 3.0, 2.5, 2, 0, "2026-12-30T00:00:00Z", "2026-12-27T00:00:00Z", "good", "2026-12-27T00:00:00Z"),
    )

mgr = AutoBackupManager(store, default_backup_dir=base / "backups", local_prefs_path=base / "cache" / "prefs.json")
res = mgr.create_snapshot(trigger="manual", tier="manual", force=True)
shutil.copyfile(base / "backups" / res["filename"], ${JSON.stringify(pcSnapOut)})
print(json.dumps({"pageId": pid, "groupId": grp["id"]}))
`
    const createdMeta = JSON.parse(execFileSync('python3', ['-c', pyCreate], { encoding: 'utf-8' }).trim())

    // Step 2: Android LocalAutoBackupManager imports & restores PC snapshot
    const db = new NodeSqliteExecutor()
    await runMigrations(db)
    const fs = new MemoryFileStore()
    const storage = new MemorySnapshotStorage()
    const androidMgr = new LocalAutoBackupManager(db, fs, { storage })

    const pcZipBytes = new Uint8Array(readFileSync(pcSnapOut))
    const androidRestore = await androidMgr.importAndRestoreBytes(pcZipBytes, 'replace')
    assert.equal(androidRestore.ok, true)

    // Verify all tables landed cleanly on Android
    const router = new LocalBackendRouter(db, fs, undefined, undefined, storage)
    const androidSources = await router.handle('/api/sources', 'GET')
    const pcBook = androidSources.find(s => s.id === 'pc-book')
    assert.ok(pcBook)
    assert.equal(pcBook.pinned, true)
    assert.equal(pcBook.groupId, createdMeta.groupId)

    const androidOrder = await router.handle('/api/chapter-order/pc-book', 'GET')
    assert.equal(androidOrder.descending, true)

    const androidNotes = await router.handle(`/api/notes?sourceId=pc-book&pageId=${createdMeta.pageId}`, 'GET')
    assert.equal(androidNotes.length, 1)
    assert.equal(androidNotes[0].content, 'PC端便利贴')
    assert.deepEqual(androidNotes[0].tags, ['PC', '同步'])
    assert.equal(androidNotes[0].anchor.start, 0)
    assert.equal(androidNotes[0].anchor.exact, 'PC端原始')

    const androidSearch = await router.handle('/api/search?q=' + encodeURIComponent('PC端便利贴'), 'GET')
    assert.ok(androidSearch.items.some(it => it.itemId === 'pc-note-1'))

    // Step 3: Android edits data & creates its own .koma-snap.zip
    await router.handle('/api/notes', 'POST', {
      note: {
        id: 'android-note-2',
        source_id: 'pc-book',
        page_id: createdMeta.pageId,
        page_title: 'PC第一章',
        quote: 'PC端原始',
        content: '来自Android的新增便利贴',
        anchor: { start: 0, exact: 'PC端原始', prefix: '', suffix: '正文' },
        tags: ['Android'],
        color: 'sky',
      },
    })
    const androidSnap = await androidMgr.createSnapshot({ trigger: 'manual', tier: 'manual', force: true })
    const exported = await androidMgr.readSnapshotExport(androidSnap.snapshotId)
    writeFileSync(androidSnapOut, exported.bytes)

    // Step 4: Clean PC Python instance imports & restores Android's .koma-snap.zip
    const pyVerify = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
from server.task_store import TaskStore
from server.chapters import Chapters
from server.search_index import SearchIndex
from server.auto_backup import AutoBackupManager

base = Path(${JSON.stringify(workDir)}) / "pc2"
store = TaskStore(base / "data" / "tasks.sqlite", local_prefs_path=base / "cache" / "prefs.json")
chapters = Chapters(store, base / "content")
search = SearchIndex(store, chapters, base / "content")
store.search_index = search
mgr = AutoBackupManager(store, search_index=search, default_backup_dir=base / "backups", local_prefs_path=base / "cache" / "prefs.json")

res = mgr.import_and_restore_zip(Path(${JSON.stringify(androidSnapOut)}), mode="replace", rebuild_search_sync=True)
assert res["ok"] is True
src = store.get_source("pc-book")
assert src is not None and src["name"] == "PC端书本" and src["pinned"] is True
notes = {n["id"]: n for n in store.list_source_notes("pc-book")}
assert "pc-note-1" in notes and "android-note-2" in notes
assert notes["android-note-2"]["content"] == "来自Android的新增便利贴"
assert notes["android-note-2"]["tags"] == ["Android"]
with store.db() as conn:
    ord_row = conn.execute("SELECT descending FROM chapter_orders WHERE source_id='pc-book'").fetchone()
    assert ord_row and ord_row[0] == 1
    voc_row = conn.execute("SELECT word, lookup_count FROM vocabulary WHERE word_lower='snapshot'").fetchone()
    assert voc_row and voc_row[0] == "snapshot" and voc_row[1] == 2
    rs_row = conn.execute("SELECT reps FROM review_schedules WHERE item_type='vocab'").fetchone()
    assert rs_row and rs_row[0] == 2
hits = search.search("来自Android的新增便利贴")["items"]
assert any(h["itemId"] == "android-note-2" for h in hits)
print("ROUNDTRIP_OK")
`
    const out = execFileSync('python3', ['-c', pyVerify], { encoding: 'utf-8' }).trim()
    assert.equal(out, 'ROUNDTRIP_OK')

    androidMgr.stop()
    router.autoBackup.stop()
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Android merge restore remaps colliding vocabulary IDs and cleans FTS5 for archived sources', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const storage = new MemorySnapshotStorage()
  const mgr = new LocalAutoBackupManager(db, fs, { storage })
  const now = new Date().toISOString()

  // Seed a local source and local vocab with id = 'voc-clash' -> word 'apple'
  await db.run(
    `INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`,
    ['src-arch', JSON.stringify({ id: 'src-arch', name: '将被归档', kind: 'notes' }), now, now],
  )
  await db.run(
    `INSERT INTO chapter_edits(source_id, id, title, body, deleted, revision) VALUES (?, ?, ?, ?, 0, 1)`,
    ['src-arch', 'ch-1', '归档章节', '<p>即将归档独有关键词ARCHIVE999</p>'],
  )
  await db.run(
    `INSERT INTO vocabulary(id, word, word_lower, phonetic, meanings_json, tags_json, lookup_count, mastered, created_at, updated_at)
     VALUES (?, ?, ?, '', '[]', '[]', 1, 0, ?, ?)`,
    ['voc-clash', 'apple', 'apple', now, now],
  )

  // Build an external hot snapshot where 'voc-clash' is a DIFFERENT word ('banana') with a review schedule,
  // and 'src-arch' is archived.
  const payload = {
    formatVersion: 3,
    exportedAt: now,
    sourceGroups: [],
    sources: [],
    archivedSources: [{ id: 'src-arch', name: '将被归档', kind: 'notes', archivedAt: now }],
    chapterEdits: [],
    chapterEditHistory: [],
    chapterOrders: [],
    readingStates: [],
    notes: [],
    importedPages: [],
    importedAssets: [],
    media: [],
    vocabulary: [
      {
        id: 'voc-clash',
        word: 'banana',
        word_lower: 'banana',
        phonetic: '/b/',
        meanings_json: '["香蕉"]',
        tags_json: '[]',
        lookup_count: 3,
        mastered: 0,
        created_at: now,
        updated_at: now,
      },
    ],
    reviewSchedules: [
      {
        item_type: 'vocab',
        item_id: 'voc-clash',
        interval_days: 4,
        ease_factor: 2.5,
        reps: 2,
        lapses: 0,
        due_at: now,
        updated_at: now,
      },
    ],
    chapterSubtitles: [],
  }
  const { zipSync, strToU8 } = await import('fflate')
  const { sha256Hex } = await import('../src/lib/backend/localAutoBackup.ts')
  const payloadBytes = strToU8(JSON.stringify(payload))
  const sha = await sha256Hex(payloadBytes)
  const manifest = {
    schemaVersion: 1,
    backupFormatVersion: 3,
    snapshotId: '20261227-120000-manual-abcd',
    createdAt: now,
    tier: 'manual',
    trigger: 'manual',
    device: { platform: 'pc-darwin', hostname: 'Mac', appVersion: '1.0.0', libraryId: 'lib-test' },
    counts: { sources: 0, archivedSources: 1, chapters: 0, notes: 0, readingStates: 0, vocabulary: 1, reviewSchedules: 1 },
    payload: { file: 'backup.json', rawBytes: payloadBytes.byteLength, sha256: sha },
  }
  const zipBytes = zipSync({
    'backup.json': payloadBytes,
    'manifest.json': strToU8(JSON.stringify(manifest)),
  })

  // Index active source before merge
  const router = new LocalBackendRouter(db, fs, undefined, undefined, storage)
  const { reindexSource } = await import('../src/lib/backend/searchIndex.ts')
  await reindexSource(db, fs, 'src-arch', now)
  const beforeSearch = await router.handle('/api/search?q=ARCHIVE999', 'GET')
  assert.equal(beforeSearch.items.length, 1)

  // Merge restore must succeed without UNIQUE constraint crash, remap banana's ID & schedule, and prune archived FTS docs
  const res = await mgr.importAndRestoreBytes(zipBytes, 'merge')
  assert.equal(res.ok, true)

  const vocabRows = await db.query('SELECT id, word_lower FROM vocabulary ORDER BY word_lower ASC')
  assert.equal(vocabRows.length, 2)
  const apple = vocabRows.find(r => r.word_lower === 'apple')
  const banana = vocabRows.find(r => r.word_lower === 'banana')
  assert.equal(apple.id, 'voc-clash')
  assert.notEqual(banana.id, 'voc-clash')

  const sched = await db.query("SELECT item_id FROM review_schedules WHERE item_type = 'vocab'")
  assert.equal(sched.length, 1)
  assert.equal(sched[0].item_id, banana.id)

  const afterSearch = await router.handle('/api/search?q=ARCHIVE999', 'GET')
  assert.equal(afterSearch.items.length, 0)

  mgr.stop()
  router.autoBackup.stop()
})

test('Android flushIfDirty preserves dirty flag when snapshot write fails', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  let shouldFail = true
  const baseStorage = new MemorySnapshotStorage()
  const flakyStorage = {
    list: () => baseStorage.list(),
    readBytes: name => baseStorage.readBytes(name),
    deleteFile: name => baseStorage.deleteFile(name),
    writeAtomic: async (finalName, tmpName, data) => {
      if (shouldFail) throw new Error('disk full')
      return baseStorage.writeAtomic(finalName, tmpName, data)
    },
  }
  const mgr = new LocalAutoBackupManager(db, fs, { storage: flakyStorage, debounceMs: 60000 })
  mgr.markDirty('note_edit')
  const first = await mgr.flushIfDirty('background')
  assert.equal(first, null)
  const stAfterFail = await mgr.status()
  assert.equal(stAfterFail.dirty, true)

  shouldFail = false
  const second = await mgr.flushIfDirty('background')
  assert.ok(second && second.snapshotId)
  const stAfterRetry = await mgr.status()
  assert.equal(stAfterRetry.dirty, false)
  mgr.stop()
})
