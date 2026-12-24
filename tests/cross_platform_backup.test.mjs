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
import { exportLocalBackup, exportLocalSourceZip } from '../src/lib/backend/localExport.ts'
import { importLocalFileAsSource } from '../src/lib/backend/localImport.ts'
import { LocalBackendRouter } from '../src/lib/backend/localRouter.ts'
import { LocalDiagramValidationError } from '../src/lib/backend/diagramSanitize.ts'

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

test('PC <-> Android bidirectional draw.io dual-file ZIP roundtrip, localRouter POST /diagrams, security sanitization, and .drawio import', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'll-drawio-xplat-'))
  const pcBackupZip = path.join(workDir, 'pc-drawio-backup.zip')
  const androidBackupZip = path.join(workDir, 'android-drawio-backup.zip')

  try {
    // Step 1: Seed a PC Python source containing a 2-page draw.io dual-file diagram and export PC backup ZIP
    const pySeed = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
from server.task_store import TaskStore
from server.models import SourceConfig
from server.asset_upload import save_diagram_pair
from server.mcp_server import build_drawio_figure_html
from server.backup import create_backup_zip

base = Path(${JSON.stringify(workDir)}) / "pc_src"
data_dir = base / "data"
content_dir = base / "content"
data_dir.mkdir(parents=True, exist_ok=True)
content_dir.mkdir(parents=True, exist_ok=True)

store = TaskStore(data_dir / "tasks.sqlite")
store.save_source(SourceConfig(id="drawio-xplat", name="跨端架构图库", homepage=""))

xml = """<mxfile host="koma" version="1.1.0">
  <diagram id="p1" name="总览"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="前端网关" vertex="1" parent="1"/></root></mxGraphModel></diagram>
  <diagram id="p2" name="存储"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="3" value="SQLite" vertex="1" parent="1"/></root></mxGraphModel></diagram>
</mxfile>"""
svg1 = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><foreignObject width="200" height="100"><div xmlns="http://www.w3.org/1999/xhtml"><span>中文网关节点</span></div></foreignObject></svg>'
svg2 = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="50">Page 2 Storage</text></svg>'

saved = save_diagram_pair(store, content_dir, "drawio-xplat", xml=xml, page_svgs=[svg1, svg2], title="跨端架构图", diagram_id="fig-xplat")
fig_html = build_drawio_figure_html(
    diagram_id=saved["diagramId"],
    title=saved["title"],
    src=saved["drawioUrl"],
    svg=saved["svgUrl"],
    pages=saved["pages"],
    page_svgs=saved["pageSvgs"],
    page_names=saved["pageNames"],
    page_ids=saved["pageIds"],
)
pages_dir = content_dir / "drawio-xplat" / "pages"
pages_dir.mkdir(parents=True, exist_ok=True)
(pages_dir / "ch-arch.html").write_text(f"<main><h1>架构</h1>{fig_html}</main>", encoding="utf-8")
with store.db() as conn:
    conn.execute(
        "INSERT INTO imported_pages(source_id, id, task_id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, status, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ("drawio-xplat", "ch-arch", "task-drawio", None, "架构章节", "ch-arch", "article", "", "pages/ch-arch.html", 0, "succeeded", "2026-12-24T00:00:00Z"),
    )

zip_path, _, _ = create_backup_zip(store, content_dir)
Path(${JSON.stringify(pcBackupZip)}).write_bytes(zip_path.read_bytes())
zip_path.unlink(missing_ok=True)
print(json.dumps(saved))
`
    const pcSaved = JSON.parse(execFileSync('python3', ['-c', pySeed], { encoding: 'utf8' }).trim())

    // Step 2: Import PC backup ZIP into Android local backend
    const db = new NodeSqliteExecutor()
    await runMigrations(db)
    const files = new MemoryFileStore()
    const router = new LocalBackendRouter(db, files)

    const pcZipBytes = new Uint8Array(readFileSync(pcBackupZip))
    const imp = await importOfflinePackageZip(pcZipBytes, 'pc-drawio-backup.zip', db, files)
    assert.equal(imp.format, 'backup-zip')

    const drawioRel = `drawio-xplat/assets/${pcSaved.xmlSha256}.drawio`
    const svgRel = `drawio-xplat/assets/${pcSaved.svgSha256}.svg`
    assert.ok(await files.readText(drawioRel), '.drawio file must survive PC -> Android backup ZIP')
    assert.ok((await files.readText(svgRel))?.includes('中文网关节点'), '.svg CJK foreignObject must survive PC -> Android backup ZIP')

    // Step 3: Exercise Android localRouter POST /api/sources/:id/diagrams (including XXE/XSS protection + CJK preservation)
    await assert.rejects(
      () =>
        router.handle('/api/sources/drawio-xplat/diagrams', 'POST', {
          xml: '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><mxfile>&xxe;</mxfile>',
          title: 'xxe',
        }),
      err => err instanceof LocalDiagramValidationError,
    )

    const androidSaved = await router.handle('/api/sources/drawio-xplat/diagrams', 'POST', {
      xml: '<mxfile><diagram id="m1" name="移动端更新"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><UserObject id="u1" label="移动端节点&lt;script&gt;alert(1)&lt;/script&gt;" link="javascript:alert(1)"><mxCell vertex="1" parent="1"/></UserObject></root></mxGraphModel></diagram></mxfile>',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><script>alert(1)</script><foreignObject width="200" height="100"><div xmlns="http://www.w3.org/1999/xhtml" onclick="evil()"><span>移动端中文节点</span></div></foreignObject></svg>',
      title: 'Android 更新图',
      diagramId: 'fig-android',
    })
    assert.equal(androidSaved.diagramId, 'fig-android')
    assert.equal(androidSaved.needsClientRender, false)
    const androidDrawioDisk = await files.readText(`drawio-xplat/assets/${androidSaved.xmlSha256}.drawio`)
    assert.ok(androidDrawioDisk && !androidDrawioDisk.toLowerCase().includes('javascript:') && !androidDrawioDisk.toLowerCase().includes('<script'))
    const androidSvgDisk = await files.readText(`drawio-xplat/assets/${androidSaved.svgSha256}.svg`)
    assert.ok(androidSvgDisk && androidSvgDisk.includes('foreignObject') && androidSvgDisk.includes('移动端中文节点'))
    assert.ok(!androidSvgDisk.toLowerCase().includes('<script') && !androidSvgDisk.toLowerCase().includes('onclick='))

    // Step 4: Test Android offline source ZIP export -> re-import preserves :::drawio + .drawio + multi-page .svg
    const sourceZip = await exportLocalSourceZip(db, files, 'drawio-xplat')
    assert.ok(sourceZip.bytes instanceof Uint8Array && sourceZip.bytes.byteLength > 0)
    const db2 = new NodeSqliteExecutor()
    await runMigrations(db2)
    const files2 = new MemoryFileStore()
    const reimp = await importOfflinePackageZip(sourceZip.bytes, sourceZip.filename, db2, files2)
    assert.equal(reimp.format, 'offline-package')
    assert.ok(await files2.readText(`${reimp.sourceId}/assets/${pcSaved.xmlSha256}.drawio`))
    assert.ok(await files2.readText(`${reimp.sourceId}/assets/${pcSaved.svgSha256}.svg`))
    const reimpHtml = await files2.readText(`${reimp.sourceId}/pages/ch-arch.html`)
    assert.ok(reimpHtml && reimpHtml.includes('rich-drawio') && reimpHtml.includes(`data-drawio-src="/content/${encodeURIComponent(reimp.sourceId)}/assets/${pcSaved.xmlSha256}.drawio"`))

    // Step 5: Test standalone .drawio file import on Android via importLocalFileAsSource
    const drawioBytes = new TextEncoder().encode(
      '<mxfile><diagram id="d1" name="独立图"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="n1" value="节点A" vertex="1" parent="1"/></root></mxGraphModel></diagram></mxfile>',
    )
    const impDrawio = await importLocalFileAsSource(drawioBytes, 'system-design.drawio', db, files)
    assert.equal(impDrawio.format, 'drawio')
    assert.equal(impDrawio.pagesImported, 1)
    assert.equal(impDrawio.assetsImported, 2)

    const importedUrl = '/api/library/' + impDrawio.sourceId + '/chapters'
    const importedPage = (await router.handle(importedUrl, 'GET')).pages[0]
    const chapterUrl = importedUrl + '/' + importedPage.id
    const firstBody = (await router.handle(chapterUrl, 'GET')).body
    assert.match(firstBody, /data-drawio-needs-render="1"/)
    await router.handle(chapterUrl, 'PUT', {body:firstBody + '<p>手工更新</p>', revision:0})
    await assert.rejects(router.handle(chapterUrl, 'PUT', {body:firstBody, revision:0}), /章节已变化/)
    assert.match((await router.handle(chapterUrl, 'GET')).body, /手工更新/)

    // Step 6: Export full backup ZIP from Android -> Restore back on PC Python TaskStore
    const androidExported = await exportLocalBackup(db, 'zip', files)
    writeFileSync(androidBackupZip, androidExported.bytes)

    const pyRestore = `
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
restore_backup_zip(store, content_dir, Path(${JSON.stringify(androidBackupZip)}))
print(json.dumps({
    "origDrawio": (content_dir / "drawio-xplat" / "assets" / "${pcSaved.xmlSha256}.drawio").is_file(),
    "androidDrawio": (content_dir / "drawio-xplat" / "assets" / "${androidSaved.xmlSha256}.drawio").is_file(),
    "androidSvg": (content_dir / "drawio-xplat" / "assets" / "${androidSaved.svgSha256}.svg").is_file(),
}))
`
    const restoredBack = JSON.parse(execFileSync('python3', ['-c', pyRestore], { encoding: 'utf8' }).trim())
    assert.equal(restoredBack.origDrawio, true)
    assert.equal(restoredBack.androidDrawio, true)
    assert.equal(restoredBack.androidSvg, true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('failed chapter import preserves already referenced diagram files', async () => {
  const { saveLocalDiagramPair } = await import('../src/lib/backend/diagramSanitize.ts')
  const { importLocalFileIntoSource } = await import('../src/lib/backend/localImport.ts')
  const fs = new MemoryFileStore()
  const xml = '<mxGraphModel><root/></mxGraphModel>'
  await saveLocalDiagramPair(fs, 'shared', {xml, title:'shared'})
  const before = new Map(fs.files)
  const db = { async query() { throw new Error('simulated DB failure') } }
  await assert.rejects(importLocalFileIntoSource('shared', strToU8(xml), 'shared.drawio', db, fs), /simulated DB failure/)
  assert.deepEqual(fs.files, before)
})

test('diagram sanitizers parse XML before checking names, links and CSS', async () => {
  const { sanitizeLocalDrawioSvg, sanitizeLocalDrawioXml } = await import('../src/lib/backend/diagramSanitize.ts')
  assert.throws(() => sanitizeLocalDrawioXml('<mxfile><diagram></mxfile>'), LocalDiagramValidationError)
  assert.throws(() => sanitizeLocalDrawioSvg('<svg><g></svg>'), LocalDiagramValidationError)
  const doc = sanitizeLocalDrawioXml('<mxfile><diagram name="&#20013;文"><object link="java&#115;cript:bad"><mxCell vertex="1"/></object></diagram></mxfile>')
  assert.equal(doc.pageNames[0], '中文')
  assert.equal(doc.nodeCount, 1)
  assert.doesNotMatch(doc.xml, /link=/)
  const svg = sanitizeLocalDrawioSvg('<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>bad</s:script><style>body{display:none}</style><rect fill="url(#grad)" stroke="url(/remote)"/><a href="java&#115;cript:bad"/></svg>')
  assert.doesNotMatch(svg, /script|bad|body|remote|href/)
  assert.match(svg, /url\(#grad\)/)
})

test('compressed draw.io page is expanded and cleaned before saving', async () => {
  const { deflateSync } = await import('fflate')
  const { sanitizeLocalDrawioXml } = await import('../src/lib/backend/diagramSanitize.ts')
  const model = '<mxGraphModel><root><mxCell vertex="1" link="javascript:bad" value="中文节点"/></root></mxGraphModel>'
  const encoded = Buffer.from(deflateSync(strToU8(encodeURIComponent(model)))).toString('base64')
  const result = sanitizeLocalDrawioXml(`<mxfile><diagram>${encoded}</diagram></mxfile>`)
  assert.equal(result.nodeCount,1)
  assert.match(result.xml,/中文节点/)
  assert.doesNotMatch(result.xml,/javascript/)
  assert.throws(() => sanitizeLocalDrawioXml('<mxfile><diagram>malformed</diagram></mxfile>'))
})
