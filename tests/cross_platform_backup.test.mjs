import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8 } from 'fflate'

import { runMigrations } from '../src/lib/backend/migrations.ts'
import { importOfflinePackageZip } from '../src/lib/backend/zipImport.ts'
import { exportLocalBackup } from '../src/lib/backend/localExport.ts'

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

test('PC Python create_backup_zip -> Android/Node zipImport -> Android/Node exportLocalBackup -> PC Python restore_backup_zip roundtrip', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'll-cross-backup-'))
  try {
    const pcZipPath = path.join(workDir, 'pc-backup.zip')
    const androidZipPath = path.join(workDir, 'android-backup.zip')

    // Step 1: Create a realistic PC Python backup ZIP with source, chapter, asset, note, reading_state, vocab, media
    const pyCreateScript = `
import hashlib, json, shutil, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
from server.task_store import TaskStore
from server.backup import create_backup_zip

base = Path(${JSON.stringify(workDir)}) / "pc_src"
data_dir = base / "data"
content_dir = base / "content"
data_dir.mkdir(parents=True, exist_ok=True)
(content_dir / "src-cross" / "pages").mkdir(parents=True, exist_ok=True)
(content_dir / "src-cross" / "assets").mkdir(parents=True, exist_ok=True)
(content_dir / "_media").mkdir(parents=True, exist_ok=True)

html_text = "<article><h1>Cross Platform</h1><p>Hello portable world</p></article>"
(content_dir / "src-cross" / "pages" / "ch1.html").write_text(html_text, encoding="utf-8")
fig_bytes = b"\\x89PNG\\r\\n\\x1a\\nFAKEPNG"
(content_dir / "src-cross" / "assets" / "fig1.png").write_bytes(fig_bytes)
media_bytes = b"\\x89PNG\\r\\n\\x1a\\nMEDIA1"
(content_dir / "_media" / "m1.png").write_bytes(media_bytes)

store = TaskStore(data_dir / "tasks.sqlite")
now = "2026-12-23T00:00:00Z"
with store.db() as conn:
    conn.execute(
        "INSERT INTO sources(id, payload, created_at, updated_at) VALUES(?,?,?,?)",
        (
            "src-cross",
            json.dumps({
                "id": "src-cross",
                "name": "Cross Backup Source",
                "description": "Roundtrip test",
                "kind": "imported",
                "baseUrl": "https://example.com",
            }),
            now,
            now,
        ),
    )
    conn.execute(
        "INSERT INTO imported_pages(id, task_id, source_id, parent_id, title, slug, page_type, original_url, local_path, checksum, status, catalog_order, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("ch1", "task-1", "src-cross", None, "Chapter One", "ch1", "article", "https://example.com/ch1", "pages/ch1.html", hashlib.sha256(html_text.encode()).hexdigest(), "succeeded", 1, now),
    )
    conn.execute(
        "INSERT INTO imported_assets(id, task_id, source_id, original_url, local_path, content_type, size, checksum, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
        ("asset-1", "task-1", "src-cross", "https://example.com/fig1.png", "assets/fig1.png", "image/png", len(fig_bytes), hashlib.sha256(fig_bytes).hexdigest(), now),
    )
    conn.execute(
        "INSERT INTO notes(id, source_id, page_id, page_title, quote, content, color, style, tags, cloze, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ("note-1", "src-cross", "ch1", "Chapter One", "Hello portable", "Great note", "amber", "highlight", "[]", 0, now, now),
    )
    conn.execute(
        "INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json) VALUES(?,?,?,?,?,?,?)",
        ("src-cross", "ch1", "Chapter summary", 42, 1, 0, "[]"),
    )
    conn.execute(
        "INSERT INTO vocabulary(id, word_lower, word, phonetic, meanings_json, tags_json, source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("voc-1", "portable", "portable", "/p/", '["easy to carry"]', "[]", "src-cross", "ch1", "Chapter One", "Hello portable world", "", 1, 0, now, now),
    )
    conn.execute(
        "INSERT INTO media(id, filename, content_type, local_path, size, checksum, created_at) VALUES(?,?,?,?,?,?,?)",
        ("m1", "m1.png", "image/png", "_media/m1.png", len(media_bytes), hashlib.sha256(media_bytes).hexdigest(), now),
    )

zip_tmp, _, meta = create_backup_zip(store, content_dir)
shutil.copy2(zip_tmp, ${JSON.stringify(pcZipPath)})
print(json.dumps(meta))
`
    execFileSync('python3', ['-c', pyCreateScript], { encoding: 'utf8' })

    // Step 2: Import PC Python ZIP into Android/Node SQLite + FileStore via zipImport.ts
    const db = new NodeSqliteExecutor()
    await runMigrations(db)
    const files = new MemoryFileStore()
    const pcZipBytes = new Uint8Array(readFileSync(pcZipPath))

    const importSummary = await importOfflinePackageZip(
      pcZipBytes,
      'pc-backup.zip',
      db,
      files,
      false,
    )
    assert.equal(importSummary.format, 'backup-zip')
    assert.ok(importSummary.pagesImported >= 1)
    assert.ok(importSummary.notesImported >= 1)

    const sources = await db.query('SELECT id, payload FROM sources WHERE id = ?', ['src-cross'])
    assert.equal(sources.length, 1)
    assert.equal(JSON.parse(sources[0].payload).name, 'Cross Backup Source')

    const pages = await db.query('SELECT id, title, local_path FROM imported_pages WHERE source_id = ?', ['src-cross'])
    assert.equal(pages.length, 1)
    assert.equal(pages[0].id, 'ch1')
    assert.equal(pages[0].title, 'Chapter One')
    const html = await files.readText('src-cross/pages/ch1.html')
    assert.match(html || '', /Hello portable world/)

    const notes = await db.query('SELECT id, quote, content FROM notes WHERE source_id = ?', ['src-cross'])
    assert.equal(notes.length, 1)
    assert.equal(notes[0].quote, 'Hello portable')
    assert.equal(notes[0].content, 'Great note')

    const states = await db.query('SELECT progress, bookmarked FROM reading_states WHERE source_id = ? AND page_id = ?', ['src-cross', 'ch1'])
    assert.equal(states.length, 1)
    assert.equal(states[0].progress, 42)
    assert.equal(states[0].bookmarked, 1)

    const vocabs = await db.query('SELECT word FROM vocabulary WHERE id = ?', ['voc-1'])
    assert.equal(vocabs.length, 1)
    assert.equal(vocabs[0].word, 'portable')

    // Add a mobile-side note to verify Android -> PC roundtrip preserves mobile edits
    await db.run(
      'INSERT INTO notes(id, source_id, page_id, page_title, quote, content, color, style, tags_json, cloze, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      ['note-mobile', 'src-cross', 'ch1', 'Chapter One', 'world', 'Added on Android', 'blue', 'highlight', '[]', 0, '2026-12-23T01:00:00Z', '2026-12-23T01:00:00Z'],
    )

    // Step 3: Export backup ZIP from Android/Node via localExport.ts
    const exported = await exportLocalBackup(db, 'zip', files)
    assert.ok(exported.bytes instanceof Uint8Array && exported.bytes.byteLength > 0)
    writeFileSync(androidZipPath, exported.bytes)

    // Step 4: Restore Android-exported ZIP back into a fresh PC Python TaskStore via restore_backup_zip
    const pyRestoreScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
from server.task_store import TaskStore
from server.backup import restore_backup_zip

base = Path(${JSON.stringify(workDir)}) / "pc_dst"
data_dir = base / "data"
content_dir = base / "content"
data_dir.mkdir(parents=True, exist_ok=True)
content_dir.mkdir(parents=True, exist_ok=True)

store = TaskStore(data_dir / "tasks.sqlite")
result = restore_backup_zip(store, content_dir, Path(${JSON.stringify(androidZipPath)}))
with store.db() as conn:
    src_cnt = conn.execute("SELECT COUNT(*) FROM sources WHERE id = 'src-cross'").fetchone()[0]
    page_cnt = conn.execute("SELECT COUNT(*) FROM imported_pages WHERE source_id = 'src-cross'").fetchone()[0]
    note_ids = sorted(r[0] for r in conn.execute("SELECT id FROM notes WHERE source_id = 'src-cross'").fetchall())
    state_row = conn.execute("SELECT progress, bookmarked FROM reading_states WHERE source_id = 'src-cross' AND page_id = 'ch1'").fetchone()
    vocab_cnt = conn.execute("SELECT COUNT(*) FROM vocabulary WHERE id = 'voc-1'").fetchone()[0]
html_exists = (content_dir / "src-cross" / "pages" / "ch1.html").is_file()
asset_exists = (content_dir / "src-cross" / "assets" / "fig1.png").is_file()
print(json.dumps({
    "ok": bool(result.get("ok", True)),
    "src_cnt": src_cnt,
    "page_cnt": page_cnt,
    "note_ids": note_ids,
    "progress": state_row[0] if state_row else None,
    "bookmarked": state_row[1] if state_row else None,
    "vocab_cnt": vocab_cnt,
    "html_exists": html_exists,
    "asset_exists": asset_exists,
}))
`
    const out = execFileSync('python3', ['-c', pyRestoreScript], { encoding: 'utf8' })
    const restored = JSON.parse(out.trim())
    assert.equal(restored.src_cnt, 1)
    assert.equal(restored.page_cnt, 1)
    assert.deepEqual(restored.note_ids, ['note-1', 'note-mobile'])
    assert.equal(restored.progress, 42)
    assert.equal(restored.bookmarked, 1)
    assert.equal(restored.vocab_cnt, 1)
    assert.equal(restored.html_exists, true)
    assert.equal(restored.asset_exists, true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
