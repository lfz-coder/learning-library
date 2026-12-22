import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { zipSync, strToU8 } from 'fflate'

import { runMigrations, MIGRATIONS, CURRENT_SCHEMA_VERSION, verifyFts5Support } from '../src/lib/backend/migrations.ts'
import { LocalBackendRouter } from '../src/lib/backend/localRouter.ts'
import { UnsupportedFeatureError } from '../src/lib/backend/types.ts'

/** Node 22 built-in SQLite adapter implementing SqlExecutor with real FTS5. */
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

/** In-memory FileStore implementing FileStore for fast deterministic tests. */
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

test('migrations: runs v1 cleanly, confirms FTS5, and preserves data across v2 upgrade', async () => {
  const db = new NodeSqliteExecutor()
  assert.equal(await verifyFts5Support(db), true)

  const res1 = await runMigrations(db)
  assert.equal(res1.previousVersion, 0)
  assert.equal(res1.currentVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(res1.appliedVersions, [1])
  assert.equal(res1.fts5Available, true)

  // Idempotent re-run
  const resAgain = await runMigrations(db)
  assert.deepEqual(resAgain.appliedVersions, [])

  // Insert data before simulated v2 migration
  const now = new Date().toISOString()
  await db.run(
    `INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`,
    ['s1', JSON.stringify({ id: 's1', name: '测试资料' }), now, now],
  )

  // Apply a simulated v2 migration (adding a column) and verify data is preserved
  const v2Migrations = [
    ...MIGRATIONS,
    {
      version: 2,
      name: 'add_test_marker',
      statements: ['ALTER TABLE sources ADD COLUMN test_marker TEXT DEFAULT "ok"'],
    },
  ]
  const res2 = await runMigrations(db, v2Migrations)
  assert.equal(res2.previousVersion, 1)
  assert.equal(res2.currentVersion, 2)
  assert.deepEqual(res2.appliedVersions, [2])

  const rows = await db.query('SELECT id, test_marker FROM sources WHERE id = ?', ['s1'])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].test_marker, 'ok')
})

test('ZIP import + FTS5 search + subtitle timestamp jump + notes + SM-2 review', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  // Build a realistic desktop-exported offline knowledge package ZIP
  const vttContent = [
    'WEBVTT',
    '',
    '00:00:05.000 --> 00:00:12.000',
    '今天我们讲解反向传播与梯度下降算法。',
    '',
    '00:01:23.000 --> 00:01:30.000',
    'PyTorch autograd 会自动构建计算图。',
  ].join('\n')

  const chapter1Md = [
    '---',
    'title: "第一章 深度学习与视频演示"',
    'source: "PyTorch 速成"',
    'progress: 40%',
    '---',
    '',
    '# 第一章 深度学习与视频演示',
    '',
    '张量运算与矩阵乘法是神经网络的基础。',
    '',
    '![diagram](assets/diagram.png)',
    '',
    '<video controls muted playsinline>',
    '<source src="assets/demo.mp4" type="video/mp4" />',
    '<track kind="subtitles" src="assets/demo.vtt" srclang="zh" label="中文字幕" default />',
    '</video>',
    '',
    '---',
    '',
    '## 我的学习笔记',
    '',
    '重点记住链式法则推导。',
    '',
    '## 原文便利贴',
    '',
    '### 便利贴 1',
    '',
    '> 矩阵乘法是神经网络的基础',
    '',
    '这里需要注意维度对齐。',
  ].join('\n')

  const readmeMd = [
    '# PyTorch 速成',
    '',
    '用于端侧离线学习测试的轻量知识包。',
    '',
    '## 目录',
    '',
    '- [第一章 深度学习与视频演示](01-intro.md)',
  ].join('\n')

  const zipBytes = zipSync({
    'README.md': strToU8(readmeMd),
    '01-intro.md': strToU8(chapter1Md),
    'assets/diagram.png': new Uint8Array([137, 80, 78, 71]),
    'assets/demo.mp4': new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
    'assets/demo.vtt': strToU8(vttContent),
  })

  const summary = await router.importZip(zipBytes, 'pytorch-quick.zip')
  assert.equal(summary.format, 'offline-package')
  assert.equal(summary.sourceName, 'PyTorch 速成')
  assert.equal(summary.pagesImported, 1)
  assert.equal(summary.assetsImported, 3)
  assert.equal(summary.notesImported, 1)
  assert.equal(summary.subtitlesIndexed, 2)

  // Verify source & chapter listing
  const sources = await router.handle('/api/sources', 'GET')
  assert.equal(sources.length, 1)
  const sourceId = sources[0].id

  const catalog = await router.handle(`/api/library/${encodeURIComponent(sourceId)}/chapters`, 'GET')
  assert.equal(catalog.pages.length, 1)
  const page = catalog.pages[0]
  assert.equal(page.title, '第一章 深度学习与视频演示')

  // Verify HTML snapshot preserved <video> & <track> and asset paths
  const snapshotHtml = await fs.readText(`${sourceId}/${page.localPath}`)
  assert.ok(snapshotHtml && snapshotHtml.includes('<video'))
  assert.ok(snapshotHtml.includes('assets/demo.mp4'))
  assert.ok(snapshotHtml.includes('assets/demo.vtt'))

  // Verify FTS5 CJK search
  const cjkSearch = await router.handle('/api/search?q=' + encodeURIComponent('矩阵乘法'), 'GET')
  assert.ok(cjkSearch.total >= 1)
  assert.ok(cjkSearch.items.some(i => i.docType === 'chapter' && i.pageId === page.id))

  // Verify FTS5 subtitle search returns timestamp jump (01:23 = 83s)
  const subSearch = await router.handle('/api/search?q=' + encodeURIComponent('autograd'), 'GET')
  assert.equal(subSearch.items.length, 1)
  assert.equal(subSearch.items[0].videoTimestamp, 83)
  assert.equal(subSearch.items[0].videoTimestampText, '01:23')

  // Verify reading state & note persistence
  const stateResp = await router.handle(`/api/library/${encodeURIComponent(sourceId)}/chapters/${encodeURIComponent(page.id)}/state`, 'GET')
  assert.equal(stateResp.state.progress, 40)
  assert.ok(stateResp.state.note.includes('链式法则'))

  // Verify adding a cloze note + vocabulary + SM-2 review
  const createdNote = await router.handle('/api/notes', 'POST', {
    note: {
      source_id: sourceId,
      page_id: page.id,
      page_title: page.title,
      quote: '反向传播',
      content: '核心考题',
      cloze: true,
      color: 'amber',
      style: 'highlight',
      tags: ['考点'],
    },
  })
  assert.equal(createdNote.cloze, true)

  const savedVocab = await router.handle('/api/vocabulary', 'POST', {
    word: 'autograd',
    meanings: [{ pos: 'n.', text: '自动求导引擎' }],
    sourceId,
    pageId: page.id,
    pageTitle: page.title,
  })
  assert.equal(savedVocab.created, true)

  const reviewSummary = await router.handle('/api/review/summary', 'GET')
  assert.equal(reviewSummary.totalCloze, 1)
  assert.equal(reviewSummary.totalVocab, 1)
  assert.equal(reviewSummary.dueTotal, 2)

  const submitRes = await router.handle('/api/review/submit', 'POST', {
    itemType: 'vocab',
    itemId: savedVocab.item.id,
    rating: 'good',
  })
  assert.equal(submitRes.schedule.reps, 1)
  assert.equal(submitRes.schedule.intervalDays, 1)

  // Verify M2–M4 desktop-only endpoints fail gently with UnsupportedFeatureError
  await assert.rejects(
    () => router.handle('/api/import', 'POST', { source: sources[0] }),
    err => err instanceof UnsupportedFeatureError && err.message.includes('后续版本'),
  )
})
