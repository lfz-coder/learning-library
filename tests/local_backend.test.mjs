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

function buildPackage({ withNewChapter = false } = {}) {
  const fm = (title, pageId) => ['---', `title: "${title}"`, 'source: "线代"', 'source_id: "linalg-book"', `page_id: "${pageId}"`, 'progress: 10%', '---', '']
  const files = {
    'README.md': strToU8(['# 线代', '', '## 目录', '', '- [第一章](01-a.md)', ...(withNewChapter ? ['- [第二章](02-b.md)'] : [])].join('\n')),
    '01-a.md': strToU8([...fm('第一章', 'ch-a'), '# 第一章', '', '向量空间的定义。', '', '---', '', '## 我的学习笔记', '', '桌面端笔记'].join('\n')),
  }
  if (withNewChapter) files['02-b.md'] = strToU8([...fm('第二章', 'ch-b'), '# 第二章', '', '特征值分解。'].join('\n'))
  return zipSync(files)
}

test('re-import updates the same source in place and keeps notes written on the phone', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const first = await router.importZip(buildPackage(), 'linalg.zip')
  assert.equal(first.sourceId, 'linalg-book')

  // Reader edits on the phone after the first import.
  await router.handle('/api/library/linalg-book/chapters/ch-a/state', 'PUT', { note: '手机上写的新笔记', progress: 80 })
  await router.handle('/api/sources/linalg-book/group', 'PUT', { groupId: null })
  await router.handle('/api/sources/linalg-book/pin', 'PUT', { pinned: true })

  const second = await router.importZip(buildPackage({ withNewChapter: true }), 'linalg-v2.zip')
  assert.equal(second.sourceId, 'linalg-book')

  const sources = await router.handle('/api/sources', 'GET')
  assert.equal(sources.length, 1, 're-import must not duplicate the source')
  assert.equal(sources[0].pinned, true, 'shelf state survives re-import')

  const catalog = await router.handle('/api/library/linalg-book/chapters', 'GET')
  assert.deepEqual(catalog.pages.map(p => p.id), ['ch-a', 'ch-b'])

  const state = await router.handle('/api/library/linalg-book/chapters/ch-a/state', 'GET')
  assert.equal(state.state.note, '手机上写的新笔记')
  assert.equal(state.state.progress, 80)

  const hit = await router.handle('/api/search?q=' + encodeURIComponent('手机上写'), 'GET')
  assert.equal(hit.counts.page_note, 1)
  const stale = await router.handle('/api/search?q=' + encodeURIComponent('桌面端笔记'), 'GET')
  assert.equal(stale.counts.page_note, 0, 'index reflects the stored (phone) note, not the package copy')
  const newChapter = await router.handle('/api/search?q=' + encodeURIComponent('特征值'), 'GET')
  assert.equal(newChapter.counts.chapter, 1)
})

test('desktop backup ZIP restores manifest sources, edits, annotations, vocabulary and search', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const now = '2026-12-01T00:00:00+00:00'
  const backup = {
    formatVersion: 2,
    sources: [{ id: 'book-1', name: '深度学习', homepage: '', description: '', kind: 'book', crawlPattern: '', enabled: true, createdAt: now, updatedAt: now, pinned: true }],
    importedPages: [],
    chapterEdits: [{ source_id: 'book-1', id: 'p2', title: '第二节（已编辑）', parent_id: null, body: '<p>反向传播的个人改写</p>', deleted: 0, revision: 3, sort_order: null, deleted_at: null, explicit_parent: 0 }],
    readingStates: [{ source_id: 'book-1', page_id: 'p1', note: '要复习', progress: 50, bookmarked: 1, review_flag: 1, plan_json: '[]' }],
    notes: [{ id: 'n1', source_id: 'book-1', page_id: 'p1', page_title: '第一节', quote: '梯度', content: '重点', created_at: now, updated_at: now,
      anchor: JSON.stringify({ start: 3, exact: '梯度', prefix: '', suffix: '' }), color: 'sky', style: 'underline', tags: JSON.stringify(['考点']), cloze: 1 }],
    vocabulary: [{ id: 'v1', word: 'Tensor', word_lower: 'tensor', phonetic: '', meanings_json: '[{"pos":"n.","text":"张量"}]', tags_json: '[]', lemma: null, lemma_hint: null,
      source_id: 'book-1', page_id: 'p1', page_title: '第一节', context_snippet: '', note: '', lookup_count: 2, mastered: 0, created_at: now, updated_at: now }],
    reviewSchedules: [{ item_type: 'vocab', item_id: 'v1', source_id: 'book-1', interval_days: 3, ease_factor: 2.6, reps: 2, lapses: 0, due_at: '2099-01-01T00:00:00+00:00', last_reviewed_at: now, last_rating: 'good', updated_at: now }],
  }
  const manifest = { sourceId: 'book-1', pages: [
    { id: 'p1', title: '第一节', parent_id: null, local_path: 'pages/p1.html', order: 0 },
    { id: 'p2', title: '第二节', parent_id: null, local_path: 'pages/p2.html', order: 1 },
  ] }
  const zipBytes = zipSync({
    'backup.json': strToU8(JSON.stringify(backup)),
    'content/book-1/manifest.json': strToU8(JSON.stringify(manifest)),
    'content/book-1/pages/p1.html': strToU8('<p>梯度下降是优化方法</p>'),
    'content/book-1/pages/p2.html': strToU8('<p>原始第二节</p>'),
  })

  const summary = await router.importZip(zipBytes, 'learning-library-backup.zip')
  assert.equal(summary.format, 'backup-zip')
  assert.equal(summary.pagesImported, 2)

  const catalog = await router.handle('/api/library/book-1/chapters', 'GET')
  assert.deepEqual(catalog.pages.map(p => p.title), ['第一节', '第二节（已编辑）'])
  const edited = await router.handle('/api/library/book-1/chapters/p2', 'GET')
  assert.ok(edited.body.includes('个人改写'))

  const notes = await router.handle('/api/notes?sourceId=book-1&pageId=p1', 'GET')
  assert.equal(notes.length, 1)
  assert.equal(notes[0].anchor.exact, '梯度', 'desktop `anchor` column is restored')
  assert.deepEqual(notes[0].tags, ['考点'], 'desktop `tags` column is restored')
  assert.equal(notes[0].color, 'sky')

  const vocab = await router.handle('/api/vocabulary', 'GET')
  assert.equal(vocab.total, 1)
  assert.equal(vocab.items[0].schedule.reps, 2, 'review schedule is restored')

  const bodyHit = await router.handle('/api/search?q=' + encodeURIComponent('梯度下降'), 'GET')
  assert.ok(bodyHit.items.some(i => i.docType === 'chapter' && i.pageId === 'p1'), 'manifest chapters are indexed')
  const editHit = await router.handle('/api/search?q=' + encodeURIComponent('个人改写'), 'GET')
  assert.ok(editHit.items.some(i => i.pageId === 'p2'), 'edited chapter body is indexed')
})

test('oversized packages are rejected before unzipping', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, new MemoryFileStore())
  const fake = { byteLength: 1024 * 1024 * 1024 + 1 }
  await assert.rejects(() => router.importZip(fake, 'huge.zip'), /超过 1 GB/)
})
