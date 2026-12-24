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
  async listFiles() { return Array.from(this.files.keys()) }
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

  // Verify desktop-only endpoints fail gently with UnsupportedFeatureError
  await assert.rejects(
    () => router.handle('/api/mcp/config', 'GET'),
    err => err instanceof UnsupportedFeatureError && err.message.includes('桌面版'),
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
  const fake = { byteLength: 512 * 1024 * 1024 + 1 }
  await assert.rejects(() => router.importZip(fake, 'huge.zip'), /超过 512 MB/)
})


// ==================== M2 Unit Tests ====================

function buildMinimalPdfBytes(text) {
  const esc = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const stream = `BT /F1 14 Tf 50 750 Td (${esc}) Tj ET`
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(pdf.length)
    pdf += obj + '\n'
  }
  const xrefPos = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return strToU8(pdf)
}

function buildMinimalDocxBytes() {
  const png1x1 = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
  ])
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
    ),
    'word/_rels/document.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>' +
      '</Relationships>',
    ),
    'word/media/image1.png': png1x1,
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<w:body>' +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>注意力机制详解</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Scaled Dot-Product Attention 是 Transformer 的核心计算单元。</w:t></w:r></w:p>' +
      '<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic><pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill></pic:pic>' +
      '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      '</w:body></w:document>',
    ),
  })
}

function buildMinimalEpubBytes() {
  const png1x1 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
  return zipSync({
    'mimetype': strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': strToU8(
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<package xmlns="http://www.idpf.org/2007/opf" version="2.0">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>深度学习电子书</dc:title><dc:creator>测试作者</dc:creator></metadata>' +
      '<manifest>' +
      '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
      '<item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>' +
      '<item id="img1" href="images/fig1.png" media-type="image/png"/>' +
      '</manifest>' +
      '<spine toc="ncx"><itemref idref="ch1"/></spine></package>',
    ),
    'OEBPS/toc.ncx': strToU8(
      '<?xml version="1.0" encoding="utf-8"?><ncx><navMap>' +
      '<navPoint id="np1"><navLabel><text>第一章 卷积网络</text></navLabel><content src="text/ch1.xhtml"/></navPoint>' +
      '</navMap></ncx>',
    ),
    'OEBPS/text/ch1.xhtml': strToU8(
      '<html><body><h1>卷积网络</h1><p>卷积核可以提取局部空间特征。</p><img src="../images/fig1.png" alt="fig"/></body></html>',
    ),
    'OEBPS/images/fig1.png': png1x1,
  })
}

/** Real SQLite-backed OfflineDictionaryStore for deterministic unit testing. */
class NodeSqliteDictionaryStore {
  constructor() {
    this.db = null
    this.entries = 0
    this.sizeBytes = 0
    this.fileName = ''
  }
  async status() {
    return {
      available: this.db !== null,
      entries: this.entries,
      sizeBytes: this.sizeBytes,
      fileName: this.fileName,
    }
  }
  async queryExact(word) {
    if (!this.db) return null
    const rows = this.db.prepare(
      'SELECT word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange FROM stardict WHERE word = ? COLLATE NOCASE LIMIT 4',
    ).all(word)
    if (!rows.length) return null
    return rows.find(r => r.word === word && r.translation) || rows.find(r => r.translation) || rows[0]
  }
  async pickAndInstall() {
    throw new Error('pickAndInstall not used in node tests')
  }
  async installFromBytes(bytes, fileName = 'ecdict.db') {
    if (!bytes || bytes.byteLength < 16) throw new Error('无效的词典文件')
    // Populate an in-memory SQLite stardict DB from JSON test fixture or reject invalid bytes
    const text = new TextDecoder().decode(bytes)
    let records
    try {
      records = JSON.parse(text)
    } catch {
      throw new Error('词典表结构不兼容：缺少 stardict 表')
    }
    if (!Array.isArray(records) || !records.length) throw new Error('词典为空')
    this.db = new DatabaseSync(':memory:')
    this.db.exec(`CREATE TABLE stardict (
      word TEXT, phonetic TEXT, definition TEXT, translation TEXT,
      pos TEXT, collins INTEGER, oxford INTEGER, tag TEXT, bnc INTEGER, frq INTEGER, exchange TEXT
    )`)
    const ins = this.db.prepare(
      'INSERT INTO stardict(word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    for (const r of records) {
      ins.run(r.word, r.phonetic || '', r.definition || '', r.translation || '', r.pos || '', r.collins || 0, r.oxford || 0, r.tag || '', 0, 0, r.exchange || '')
    }
    this.entries = records.length
    this.sizeBytes = bytes.byteLength
    this.fileName = fileName
    return this.status()
  }
  async remove() {
    const freed = this.sizeBytes
    if (this.db) {
      this.db.close()
      this.db = null
    }
    this.entries = 0
    this.sizeBytes = 0
    this.fileName = ''
    return { removed: freed > 0, freedBytes: freed }
  }
}

test('M2 local import: MD and TXT parse headings/sections and index into FTS5', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const mdBytes = strToU8('# 第一节 线性回归\n\n最小二乘法求解权重。\n\n# 第二节 梯度下降\n\n学习率决定收敛速度。\n')
  const mdRes = await router.importLocalFile(mdBytes, 'ml-notes.md')
  assert.equal(mdRes.format, 'md')
  assert.equal(mdRes.pagesImported, 2)
  const mdChapters = await router.handle(`/api/library/${mdRes.sourceId}/chapters`, 'GET')
  assert.equal(mdChapters.pages.length, 2)
  const mdHit = await router.handle('/api/search?q=' + encodeURIComponent('最小二乘法'), 'GET')
  assert.ok(mdHit.items.some(i => i.sourceId === mdRes.sourceId))

  const txtBytes = strToU8('第一章 概论\n\n机器学习从数据中自动学习规律。\n\n第二章 评估\n\n交叉验证防止过拟合。')
  const txtRes = await router.importLocalFile(txtBytes, 'intro.txt')
  assert.equal(txtRes.format, 'txt')
  assert.equal(txtRes.pagesImported, 2)
  const txtHit = await router.handle('/api/search?q=' + encodeURIComponent('交叉验证'), 'GET')
  assert.ok(txtHit.items.some(i => i.sourceId === txtRes.sourceId))
})

test('M2 local import: EPUB extracts OPF/NCX chapters and embedded images with rewritten URLs', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const epubRes = await router.importLocalFile(buildMinimalEpubBytes(), 'dl-book.epub')
  assert.equal(epubRes.format, 'epub')
  assert.equal(epubRes.sourceName, '深度学习电子书')
  assert.equal(epubRes.pagesImported, 1)
  assert.equal(epubRes.assetsImported, 1)

  const chapters = await router.handle(`/api/library/${epubRes.sourceId}/chapters`, 'GET')
  assert.equal(chapters.pages[0].title, '第一章 卷积网络')
  const body = await router.handle(`/api/library/${epubRes.sourceId}/chapters/${chapters.pages[0].id}`, 'GET')
  assert.ok(body.body.includes(`/content/${epubRes.sourceId}/assets/`), 'EPUB image src rewritten to local /content/')
  const hit = await router.handle('/api/search?q=' + encodeURIComponent('局部空间特征'), 'GET')
  assert.ok(hit.items.some(i => i.sourceId === epubRes.sourceId))
})

test('M2 local import: DOCX parses headings/body and extracts embedded images via mammoth', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const docxRes = await router.importLocalFile(buildMinimalDocxBytes(), 'attention.docx')
  assert.equal(docxRes.format, 'docx')
  assert.equal(docxRes.pagesImported, 1)
  assert.equal(docxRes.assetsImported, 1)

  const chapters = await router.handle(`/api/library/${docxRes.sourceId}/chapters`, 'GET')
  const body = await router.handle(`/api/library/${docxRes.sourceId}/chapters/${chapters.pages[0].id}`, 'GET')
  assert.ok(body.body.includes('Scaled Dot-Product Attention'))
  assert.ok(body.body.includes(`/content/${docxRes.sourceId}/assets/docx-img-`), 'DOCX image saved to local assets')
  const hit = await router.handle('/api/search?q=' + encodeURIComponent('Transformer'), 'GET')
  assert.ok(hit.items.some(i => i.sourceId === docxRes.sourceId))
})

test('M2 local import: PDF extracts readable text and indexes into FTS5', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const pdfRes = await router.importLocalFile(buildMinimalPdfBytes('Backpropagation computes gradients efficiently'), 'backprop.pdf')
  assert.equal(pdfRes.format, 'pdf')
  assert.equal(pdfRes.pagesImported, 1)

  const chapters = await router.handle(`/api/library/${pdfRes.sourceId}/chapters`, 'GET')
  const body = await router.handle(`/api/library/${pdfRes.sourceId}/chapters/${chapters.pages[0].id}`, 'GET')
  assert.ok(body.body.includes('Backpropagation computes gradients efficiently'))
  const hit = await router.handle('/api/search?q=Backpropagation', 'GET')
  assert.ok(hit.items.some(i => i.sourceId === pdfRes.sourceId))
})

test('M2 local import: Video + SRT subtitle upload, FTS5 timestamp search, and subtitle clear', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const fakeMp4 = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
  const vidRes = await router.importLocalFile(fakeMp4, 'lecture01.mp4')
  assert.equal(vidRes.format, 'video')
  assert.equal(vidRes.assetsImported, 1)
  const pageId = vidRes.firstPageId
  assert.ok(pageId)

  const bodyBefore = await router.handle(`/api/library/${vidRes.sourceId}/chapters/${pageId}`, 'GET')
  assert.ok(bodyBefore.body.includes('<video') && bodyBefore.body.includes('muted'))

  // Upload .srt subtitle
  const srt = '1\n00:00:02,500 --> 00:00:05,000\n今天我们讲解反向传播算法。\n'
  const up = await router.handle(`/api/sources/${vidRes.sourceId}/chapters/${pageId}/subtitles`, 'POST', {
    filename: 'lecture01.srt',
    content: srt,
  })
  assert.equal(up.cueCount, 1)
  assert.equal(up.cues[0].start, 2.5)

  // Chapter HTML now persists <track>
  const bodyWithTrack = await router.handle(`/api/library/${vidRes.sourceId}/chapters/${pageId}`, 'GET')
  assert.ok(bodyWithTrack.body.includes('<track kind="subtitles"'))

  // FTS5 hits subtitle with timestamp
  const subHit = await router.handle('/api/search?q=' + encodeURIComponent('反向传播算法'), 'GET')
  assert.equal(subHit.items.length, 1)
  assert.equal(subHit.items[0].videoTimestamp, 2.5)

  // Clear subtitle -> removes <track>, file, and FTS5 match
  const cleared = await router.handle(`/api/sources/${vidRes.sourceId}/chapters/${pageId}/subtitles`, 'DELETE')
  assert.equal(cleared.removed, true)
  const bodyAfterClear = await router.handle(`/api/library/${vidRes.sourceId}/chapters/${pageId}`, 'GET')
  assert.ok(!bodyAfterClear.body.includes('<track'))
  const subHitAfter = await router.handle('/api/search?q=' + encodeURIComponent('反向传播算法'), 'GET')
  assert.equal(subHitAfter.items.length, 0)
})

test('M2 local import: failed import rolls back written files cleanly', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  await assert.rejects(() => router.importLocalFile(strToU8('not-a-valid-epub'), 'broken.epub'))
  assert.equal(fs.files.size, 0, 'no orphan files left after failed import')
  const sources = await router.handle('/api/sources', 'GET')
  assert.equal(sources.length, 0)
})

test('M2 local export: generates chapter MD, source MD, and round-trip offline ZIP', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const mdRes = await router.importLocalFile(strToU8('# 导出测试\n\n这是需要导出的正文。'), 'export-demo.md')
  const pageId = mdRes.firstPageId

  const chMd = await router.exportPayload(`/api/sources/${mdRes.sourceId}/chapters/${pageId}/export?format=md`)
  assert.ok(chMd.filename.endsWith('.md'))
  assert.ok(chMd.text.includes('这是需要导出的正文'))

  const srcZip = await router.exportPayload(`/api/sources/${mdRes.sourceId}/export?format=zip`)
  assert.ok(srcZip.filename.endsWith('.zip'))
  assert.ok(srcZip.bytes && srcZip.bytes.byteLength > 50)
})

test('M2 offline dictionary: unmounted soft prompt -> install -> lookup & lemma -> remove', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  const dictStore = new NodeSqliteDictionaryStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs, dictStore)

  // 1. Unmounted -> gentle soft message, never throws
  const before = await router.handle('/api/dictionary/lookup?q=gradient', 'GET')
  assert.equal(before.available, false)
  assert.equal(before.found, false)
  assert.ok(before.message.includes('ecdict.db'))

  // 2. Invalid file rejected
  await assert.rejects(() => router.installDictionaryBytes(strToU8('corrupt-bytes'), 'bad.db'))

  // 3. Install valid test dictionary
  const sampleDict = [
    { word: 'gradient', phonetic: "'greidiənt", translation: 'n. 梯度；坡度\nadj. 倾斜的', tag: 'cet6 ky toefl', exchange: 's:gradients' },
    { word: 'gradients', phonetic: '', translation: 'gradient的复数', tag: '', exchange: '0:gradient/1:s' },
  ]
  const installed = await router.installDictionaryBytes(strToU8(JSON.stringify(sampleDict)), 'test-ecdict.db')
  assert.equal(installed.available, true)
  assert.equal(installed.entries, 2)

  // 4. Lookup exact & inflected form
  const hit = await router.handle('/api/dictionary/lookup?q=gradient', 'GET')
  assert.equal(hit.available, true)
  assert.equal(hit.found, true)
  assert.equal(hit.phonetic, "'greidiənt")
  assert.ok(hit.meanings.some(m => m.text.includes('梯度')))
  assert.ok(hit.tags.includes('CET6'))

  const inflected = await router.handle('/api/dictionary/lookup?q=gradients', 'GET')
  assert.equal(inflected.found, true)
  assert.equal(inflected.lemma, 'gradient')
  assert.ok(inflected.meanings.some(m => m.text.includes('梯度')), 'redirect-only inflected entry resolves to lemma meanings')

  // 5. Remove dictionary -> frees space & returns to unmounted state
  const removed = await router.handle('/api/dictionary', 'DELETE')
  assert.equal(removed.removed, true)
  assert.ok(removed.freedBytes > 0)
  const after = await router.handle('/api/dictionary/lookup?q=gradient', 'GET')
  assert.equal(after.available, false)
})

test('Review fixes: video Blob streaming, purgeChapter/purgeSource full cleanup, FTS5 soft-delete/restore/rename sync', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  const writeBlobCalls = []
  fs.writeBlob = async (relPath, blob) => {
    writeBlobCalls.push(relPath)
    fs.files.set(relPath, new Uint8Array(await blob.arrayBuffer()))
  }
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  // 1. Stream a video Blob without calling writeBytes
  const videoBlob = new Blob([new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: 'video/mp4' })
  const imported = await router.importLocalFile(videoBlob, 'lecture-01.mp4')
  assert.equal(imported.format, 'video')
  assert.equal(writeBlobCalls.length, 1, 'video import should stream via writeBlob')
  const videoRel = writeBlobCalls[0]
  assert.ok(await fs.exists(videoRel))

  // Add a second chapter so purging chapter 1 leaves the source intact
  const ch2 = await router.importLocalChapter(imported.sourceId, strToU8('# 第二章\n\n保留的章节正文'), 'ch2.md')
  const pageId = imported.firstPageId

  // Attach subtitle, cloze note, reading state with review_flag, and submit reviews
  await router.handle(`/api/sources/${imported.sourceId}/chapters/${pageId}/subtitles`, 'POST', {
    filename: 'lec.srt',
    content: '1\n00:00:01,000 --> 00:00:03,000\n反向传播算法详解\n',
  })
  const note = await router.handle('/api/notes', 'POST', {
    note: {
      sourceId: imported.sourceId,
      pageId,
      pageTitle: 'lecture-01',
      quote: '独有关键词笔记',
      content: '这是需要被彻底清理的批注',
      cloze: true,
    },
  })
  await router.handle(`/api/library/${imported.sourceId}/chapters/${pageId}/state`, 'PUT', {
    note: '章节笔记内容',
    review_flag: true,
  })
  await router.handle('/api/review/submit', 'POST', { itemType: 'chapter', itemId: `${imported.sourceId}:${pageId}`, rating: 'good' })
  await router.handle('/api/review/submit', 'POST', { itemType: 'cloze', itemId: note.id, rating: 'good' })

  // 2. Rename ch2 title only -> FTS5 updates title
  await router.handle(`/api/library/${imported.sourceId}/chapters/${ch2.pageId}`, 'PUT', { title: '全新标题检索测试' })
  const renameSearch = await router.handle('/api/search?q=' + encodeURIComponent('全新标题检索测试'), 'GET')
  assert.equal(renameSearch.items.length, 1)

  // 3. Soft-delete chapter 1 -> removed from FTS5 search; restore -> searchable again
  await router.handle(`/api/library/${imported.sourceId}/chapters/${pageId}`, 'DELETE')
  assert.equal((await router.handle('/api/search?q=' + encodeURIComponent('独有关键词笔记'), 'GET')).items.length, 0)
  assert.equal((await router.handle('/api/review/summary', 'GET')).totalCloze, 0)
  const searchWhileTrashed = await router.handle('/api/search?q=' + encodeURIComponent('反向传播算法详解'), 'GET')
  assert.equal(searchWhileTrashed.items.length, 0, 'soft-deleted chapter must not appear in search')

  await router.handle(`/api/library/${imported.sourceId}/chapters/${pageId}/restore`, 'PUT')
  assert.equal((await router.handle('/api/search?q=' + encodeURIComponent('独有关键词笔记'), 'GET')).items.length, 1)
  assert.equal((await router.handle('/api/review/summary', 'GET')).totalCloze, 1)
  const searchAfterRestore = await router.handle('/api/search?q=' + encodeURIComponent('反向传播算法详解'), 'GET')
  assert.equal(searchAfterRestore.items.length, 1, 'restored chapter must be searchable again')

  // 4. Purge chapter 1 -> removes HTML, VTT, exclusive video asset, note FTS5 doc, and review_schedules
  await router.handle(`/api/library/${imported.sourceId}/chapters/${pageId}/purge`, 'DELETE')
  assert.equal(await fs.exists(videoRel), false, 'exclusive video asset must be deleted on purgeChapter')
  const subFilesLeft = Array.from(fs.files.keys()).filter(k => k.endsWith('.vtt'))
  assert.equal(subFilesLeft.length, 0, 'subtitle VTT files must be deleted on purgeChapter')
  const subDbRows = await db.query('SELECT * FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [imported.sourceId, pageId])
  assert.equal(subDbRows.length, 0)
  const noteSearchAfterPurge = await router.handle('/api/search?q=' + encodeURIComponent('独有关键词笔记'), 'GET')
  assert.equal(noteSearchAfterPurge.items.length, 0, 'purged chapter note must be removed from FTS5')
  const schedRows = await db.query('SELECT * FROM review_schedules')
  assert.equal(schedRows.length, 0, 'chapter & cloze review schedules must be removed on purgeChapter')

  // 5. Purge source -> also removes review_schedules for remaining chapters/notes
  const note2 = await router.handle('/api/notes', 'POST', {
    note: { sourceId: imported.sourceId, pageId: ch2.pageId, pageTitle: 'ch2', quote: 'q2', content: 'c2', cloze: true },
  })
  await router.handle('/api/review/submit', 'POST', { itemType: 'cloze', itemId: note2.id, rating: 'good' })
  await router.handle('/api/review/submit', 'POST', { itemType: 'chapter', itemId: `${imported.sourceId}:${ch2.pageId}`, rating: 'good' })
  await router.handle(`/api/sources/${imported.sourceId}/purge`, 'DELETE')
  assert.equal((await db.query('SELECT * FROM review_schedules')).length, 0, 'purgeSource must clean review_schedules')
})

test('Review fixes: XSS sanitization in ZIP media blocks and EPUB + malformed percent href tolerance', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  // 1. Malicious ZIP with script/onerror/javascript inside <video>
  const maliciousZip = zipSync({
    'README.md': strToU8('# XSS 测试包\n\n## 目录\n- [第一章](chapters/01.md)\n'),
    'chapters/01.md': strToU8(
      '---\ntitle: "第一章"\nsource_id: "xss-zip"\npage_id: "p1"\n---\n\n' +
      '<video controls onerror="alert(1)" poster="javascript:alert(2)">' +
      '<script>window.pwn=1</script>' +
      '<source src="javascript:alert(3)" type="video/mp4" />' +
      '<source src="../assets/safe.mp4" type="video/mp4" />' +
      '</video>\n',
    ),
    'assets/safe.mp4': new Uint8Array([1, 2, 3, 4]),
  })
  const zipRes = await router.importZip(maliciousZip, 'xss.zip')
  const { body: zipHtml } = await router.handle(`/api/library/${zipRes.sourceId}/chapters/p1`, 'GET')
  assert.ok(!/onerror/i.test(zipHtml), 'onerror must be stripped from video')
  assert.ok(!/<script/i.test(zipHtml), 'nested script must be stripped from video')
  assert.ok(!/javascript:/i.test(zipHtml), 'javascript: URI must be stripped from media')
  assert.ok(zipHtml.includes('/content/xss-zip/assets/safe.mp4'), 'safe media source must be preserved')

  // 2. Malicious EPUB with XSS + literal % in href
  const epubZip = zipSync({
    'META-INF/container.xml': strToU8(
      '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': strToU8(
      '<package><metadata><dc:title>安全书</dc:title></metadata>' +
      '<manifest><item id="c1" href="100%_chap.xhtml" media-type="application/xhtml+xml"/></manifest>' +
      '<spine><itemref idref="c1"/></spine></package>',
    ),
    'OEBPS/100%_chap.xhtml': strToU8(
      '<html><body><h1>章节</h1><p>安全正文</p>' +
      '<img src="x" onerror="alert(1)" /><iframe src="https://evil.test"></iframe>' +
      '<a href="javascript:alert(2)">bad</a></body></html>',
    ),
  })
  const epubRes = await router.importLocalFile(epubZip, 'xss.epub')
  const { body: epubHtml } = await router.handle(`/api/library/${epubRes.sourceId}/chapters/${epubRes.firstPageId}`, 'GET')
  assert.ok(epubHtml.includes('安全正文'))
  assert.ok(!/onerror/i.test(epubHtml), 'onerror must be stripped from EPUB HTML')
  assert.ok(!/<iframe/i.test(epubHtml), 'iframe must be stripped from EPUB HTML')
  assert.ok(!/javascript:/i.test(epubHtml), 'javascript: href must be stripped from EPUB HTML')
})

test('Review fixes: backup export/re-import round-trip and ZIP export size guard', async () => {
  const db1 = new NodeSqliteExecutor()
  const fs1 = new MemoryFileStore()
  await runMigrations(db1)
  const router1 = new LocalBackendRouter(db1, fs1)

  const grp = await router1.handle('/api/source-groups', 'POST', { name: '备份分组' })
  const imp = await router1.importLocalFile(strToU8('# 备份测试书\n\n这是备份正文。'), 'backup-book.md')
  await router1.handle(`/api/sources/${imp.sourceId}/group`, 'PUT', { groupId: grp.id })
  await router1.handle(`/api/sources/${imp.sourceId}/pin`, 'PUT', { pinned: true })

  await fs1.writeBytes('_media/sample.png', new Uint8Array([1, 2, 3]))
  await fs1.writeText('removed-book/private.txt', 'not part of this backup')
  // Export backup ZIP on device 1 and import into fresh device 2
  const pref = '/api/chapter-order/' + imp.sourceId
  assert.deepEqual(await router1.handle(pref, 'GET'), { descending: false })
  await router1.handle(pref, 'PUT', { descending: true })
  await assert.rejects(router1.handle(pref, 'PUT', { descending: 'false' }))
  const backupZip = await router1.exportPayload('/api/backup?format=zip')
  assert.ok(backupZip.bytes && backupZip.bytes.byteLength > 20)

  const db2 = new NodeSqliteExecutor()
  const fs2 = new MemoryFileStore()
  await runMigrations(db2)
  const router2 = new LocalBackendRouter(db2, fs2)
  const restored = await router2.importZip(backupZip.bytes, backupZip.filename)
  assert.equal(restored.format, 'backup-zip')
  assert.equal(restored.sourceName, '备份测试书')
  assert.deepEqual(await router2.handle(pref, 'GET'), { descending: true })

  const sources2 = await router2.handle('/api/sources', 'GET')
  assert.equal(sources2.length, 1)
  assert.equal(sources2[0].name, '备份测试书')
  assert.equal(sources2[0].groupId, grp.id)
  assert.equal(sources2[0].pinned, true)
  const { pages: pages2 } = await router2.handle(`/api/library/${imp.sourceId}/chapters`, 'GET')
  assert.equal(pages2.length, 1)

  assert.match(await fs2.readText(imp.sourceId + '/' + pages2[0].localPath), /这是备份正文/)
  assert.deepEqual(await fs2.readBytes('_media/sample.png'), new Uint8Array([1, 2, 3]))
  assert.equal(await fs2.exists('removed-book/private.txt'), false)
  // Verify ZIP export size guard via statSize
  const db3 = new NodeSqliteExecutor()
  const fs3 = new MemoryFileStore()
  fs3.statSize = async (rel) => (rel.endsWith('.mp4') ? 220 * 1024 * 1024 : 100)
  await runMigrations(db3)
  const router3 = new LocalBackendRouter(db3, fs3)
  const vid = await router3.importLocalFile(new Uint8Array([1, 2, 3, 4]), 'huge.mp4')
  await assert.rejects(
    () => router3.exportPayload('/api/backup?format=zip'), /180 MB/,
  )
  await assert.rejects(
    () => router3.exportPayload(`/api/sources/${vid.sourceId}/export?format=zip`),
    /180 MB/,
  )
})

test('full Android backup restores video bytes, subtitle cues and subtitle search', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const original = new LocalBackendRouter(db, fs)
  const { sourceId } = await original.importLocalFile(new Uint8Array([1, 2, 3, 4]), 'lesson.mp4')
  const { pages } = await original.handle(`/api/library/${sourceId}/chapters`, 'GET')
  await original.handle(`/api/sources/${sourceId}/chapters/${pages[0].id}/subtitles`, 'POST', {
    filename: 'lesson.srt', content: '1\n00:00:01,000 --> 00:00:03,000\n备份字幕回归\n',
  })
  const backup = await original.exportPayload('/api/backup?format=zip')
  const targetDb = new NodeSqliteExecutor()
  await runMigrations(targetDb)
  const targetFs = new MemoryFileStore()
  const restored = new LocalBackendRouter(targetDb, targetFs)
  await restored.importZip(backup.bytes, backup.filename)
  for (const [path, bytes] of fs.files) assert.deepEqual(await targetFs.readBytes(path), bytes)
  assert.match((await targetDb.query('SELECT cues_json FROM chapter_subtitles'))[0].cues_json, /备份字幕回归/)
  assert.equal((await restored.handle('/api/search?q=备份字幕回归', 'GET')).items.length, 1)
})

test('failed ZIP replacements preserve existing chapters, manifest and media', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)
  await router.importZip(buildPackage(), 'original.zip')
  await fs.writeText('linalg-book/pages/other.html', 'old chapter')
  const original = new Map(fs.files)
  db.transaction = async () => { throw new Error('injected failure') }
  for (const zip of [buildPackage({ withNewChapter: true }), zipSync({
    'backup.json': strToU8(JSON.stringify({ sources: [{ id: 'linalg-book' }] })),
    'content/linalg-book/manifest.json': strToU8('{}'),
    'content/linalg-book/pages/other.html': strToU8('new chapter'),
    'content/linalg-book/assets/new.bin': new Uint8Array([1]),
  })]) {
    await assert.rejects(router.importZip(zip, 'replace.zip'), /injected failure/)
    assert.deepEqual(fs.files, original)
  }
})

test('native SQLite resumes real transactions after a failed begin', async () => {
  const { CapacitorSqliteExecutor } = await import('../src/lib/backend/capacitorSqlite.ts')
  const executor = new CapacitorSqliteExecutor()
  const calls = []
  executor.db = {
    async beginTransaction() {
      calls.push('begin')
      if (calls.length === 1) throw new Error('busy')
    },
    async commitTransaction() { calls.push('commit') },
  }
  await assert.rejects(executor.transaction(async () => calls.push('unexpected')), /busy/)
  await executor.transaction(async () => calls.push('write'))
  assert.deepEqual(calls, ['begin', 'begin', 'write', 'commit'])
})

test('a partial media write rolls back before the backup database transaction starts', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)
  await fs.writeText('_media/clip.mp4', 'original')
  const write = fs.writeBytes.bind(fs)
  let fail = true
  fs.writeBytes = async (path, bytes) => {
    if (fail && path === '_media/clip.mp4') {
      fail = false
      await write(path, bytes.slice(0, 2))
      throw new Error('storage full')
    }
    await write(path, bytes)
  }
  const zip = zipSync({
    'backup.json': strToU8(JSON.stringify({ sources: [{ id: 'demo' }] })),
    'content/demo/new.html': strToU8('new chapter'),
    'content/_media/clip.mp4': strToU8('replacement'),
  })
  await assert.rejects(router.importZip(zip, 'backup.zip'), /storage full/)
  assert.equal(await fs.readText('_media/clip.mp4'), 'original')
  assert.equal(await fs.exists('demo/new.html'), false)
})

test('committed ZIP publication survives interrupted replay and reimport', async () => {
  const { serializeSql } = await import('../src/lib/backend/capacitorSqlite.ts')
  const { recoverFiles } = await import('../src/lib/backend/fileCommit.ts')
  const db = serializeSql(new NodeSqliteExecutor())
  const fs = new MemoryFileStore()
  const staged = new Map()
  let seq = 0
  let fail = false
  fs.publisher = {
    async stage(path, bytes) {
      const id = String(++seq)
      staged.set(id, bytes)
      return { id, path, size: bytes.length, checksum: 'mock' }
    },
    async publish({ id, path }) {
      if (fail) throw new Error('ENOSPC')
      if (staged.has(id)) await fs.writeBytes(path, staged.get(id))
      staged.delete(id)
    },
    async discard(id) { staged.delete(id) },
  }
  await runMigrations(db)
  await recoverFiles(db, fs.publisher)
  const router = new LocalBackendRouter(db, fs)
  await router.importZip(buildPackage(), 'original.zip')
  const original = new Map(fs.files)
  fail = true
  await assert.rejects(router.importZip(buildPackage({ withNewChapter: true }), 'next.zip'), /重启/)
  assert.equal(fs.blocked, true)
  assert.deepEqual(fs.files, original)
  await assert.rejects(recoverFiles(db, fs.publisher), /ENOSPC/)
  fail = false
  await recoverFiles(db, fs.publisher)
  await recoverFiles(db, fs.publisher)
  assert.equal(staged.size, 0)
  assert.notDeepEqual(fs.files, original)
  assert.equal((await db.query('SELECT * FROM pending_files')).length, 0)
})

test('a concurrent foreground note survives background transaction rollback', async () => {
  const { serializeSql } = await import('../src/lib/backend/capacitorSqlite.ts')
  const db = serializeSql(new NodeSqliteExecutor())
  await db.execute('CREATE TABLE edits(note TEXT)')
  let outside
  await assert.rejects(db.transaction(async tx => {
    await tx.run("INSERT INTO edits VALUES('rollback')")
    outside = db.run("INSERT INTO edits VALUES('keep')")
    throw new Error('abort')
  }), /abort/)
  await outside
  assert.deepEqual((await db.query('SELECT note FROM edits')).map(row => row.note), ['keep'])
})

test('reject corrupt stored ZIP payload before writing any files', async () => {
  const fs = new MemoryFileStore()
  const zip = zipSync({ 'README.md': strToU8('original') }, { level: 0 })
  zip[39] ^= 1
  await assert.rejects(new LocalBackendRouter(new NodeSqliteExecutor(), fs).importZip(zip, 'bad.zip'), /解压/)
  assert.equal(fs.files.size, 0)
})

test('page state merges concurrent writes and rolls back failed indexing', async () => {
  const { serializeSql } = await import('../src/lib/backend/capacitorSqlite.ts')
  const db = serializeSql(new NodeSqliteExecutor())
  await runMigrations(db)
  const router = new LocalBackendRouter(db, new MemoryFileStore())
  await router.importZip(buildPackage(), 'book.zip')
  const url = '/api/library/linalg-book/chapters/ch-a/state'
  await Promise.all([
    router.handle(url, 'PUT', { note: 'local' }),
    router.handle(url, 'PUT', { progress: 47 }),
    router.handle(url, 'PUT', { bookmarked: true }),
  ])
  const { state } = await router.handle(url)
  assert.equal(state.note, 'local')
  assert.equal(state.progress, 47)
  assert.equal(state.bookmarked, true)
  await db.execute("CREATE TRIGGER fail_index BEFORE DELETE ON search_docs BEGIN SELECT RAISE(ABORT, 'injected'); END")
  await assert.rejects(router.handle(url, 'PUT', { note: '', progress: 80 }), /injected/)
  assert.deepEqual((await router.handle(url)).state, state)
})

test('failed schema upgrade rolls back DDL and migration marker', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  await assert.rejects(runMigrations(db, [...MIGRATIONS, {
    version: 2, name: 'bad', statements: ['ALTER TABLE notes ADD COLUMN scratch TEXT', 'INVALID SQL'],
  }]))
  assert.ok(!(await db.query('PRAGMA table_info(notes)')).some(row => row.name === 'scratch'))
  assert.equal((await db.query('SELECT MAX(version) AS v FROM schema_migrations'))[0].v, 1)
})

test('missing backup member and malformed table prevent restoration', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const router = new LocalBackendRouter(db, fs)
  for (const payload of [{ sources: [], notes: {} }, { sources: [] }]) {
    const zip = zipSync({
      'backup.json': strToU8(JSON.stringify(payload)),
      'backup_meta.json': strToU8('{"contentFiles":2}'),
      'content/_media/demo.png': strToU8('demo'),
    })
    await assert.rejects(router.importZip(zip, 'broken.zip'), /格式无效|数量/)
    assert.equal(fs.files.size, 0)
  }
})

test('LAN snapshots preserve local edits, ignore export time and respect deletion on replay', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)
  const receive = (body, time = '01') => router.importZip(zipSync({
    'chapter.md': strToU8(`---\nsource_id: "book"\npage_id: "a"\nexported_at: "2026-01-01 10:00:${time}"\n---\n\n${body}`),
  }), 'book.zip', true)
  const first = await receive('desktop')
  assert.equal(first.sourceId, 'book')
  await fs.writeText('book/pages/a.html', 'phone edit')
  assert.equal((await receive('desktop', '02')).duplicate, true)
  const run = db.run.bind(db)
  db.run = async (sql, args) => {
    if (sql.includes('INSERT INTO lan_receipts')) throw new Error('interrupted')
    return run(sql, args)
  }
  await assert.rejects(receive('new desktop edit'), /interrupted/)
  assert.equal((await db.query('SELECT * FROM sources')).length, 1)
  assert.equal((await db.query('SELECT * FROM lan_receipts')).length, 1)
  db.run = run
  const second = await receive('new desktop edit')
  assert.notEqual(second.sourceId, first.sourceId)
  assert.match(await fs.readText(second.sourceId + '/pages/a.html'), /new desktop edit/)
  assert.equal(await fs.readText('book/pages/a.html'), 'phone edit')
  await db.run('DELETE FROM sources WHERE id=?', [second.sourceId])
  await assert.rejects(receive('new desktop edit'), /已删除/)
  await assert.rejects(router.importZip(zipSync({ 'backup.json': strToU8('{}') }), 'x.zip', true), /整库/)
  assert.equal((await db.query('SELECT * FROM lan_receipts')).length, 2)
})

test('chapter index reverses siblings at every depth and preserves collapsed subtrees', async () => {
  const { buildTreeRows, chapterIndex } = await import('../src/lib/chapterTree.ts')
  const pages = ['a', 'aa', 'aaa', 'aab', 'ab', 'b', 'ba', 'bb', 'c'].map(id =>
    Object.freeze({ id, title: id, parentId: id.slice(0, -1) || null }))
  for (const collapsed of [new Set(), new Set(['aa'])]) {
    const rows = buildTreeRows(pages, collapsed, false)
    const index = chapterIndex(rows)
    const expected = collapsed.size ? ['c','b','bb','ba','a','ab','aa'] : ['c','b','bb','ba','a','ab','aa','aab','aaa']
    assert.equal(index.length, expected.length)
    expected.forEach((id, i) => {
      assert.equal(index.at(i, true).page.id, id)
      assert.equal(index.position(id, true), i)
      assert.equal(index.at(i, false), rows[i])
    })
  }
})

test('backup summary counts standalone chapters and excludes trashed chapters', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, new MemoryFileStore())
  const backup = {
    sources: [{ id: 'book-1', name: '自建书', kind: 'book' }],
    chapterEdits: [0, 1].map(deleted => ({
      source_id: 'book-1', id: 'c' + deleted, title: '测试章', body: '<p>正文</p>', deleted,
    })),
  }
  const summary = await router.importZip(zipSync({ 'backup.json': strToU8(JSON.stringify(backup)) }), 'test.zip')
  assert.equal(summary.pagesImported, 1)
})

test('chapter-order rejects unknown or archived sources and backup restore accepts boolean descending', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, new MemoryFileStore())
  await assert.rejects(router.handle('/api/chapter-order/missing-book', 'GET'), /不存在/)
  await assert.rejects(router.handle('/api/chapter-order/missing-book', 'PUT', { descending: true }), /不存在/)
  const backup = {
    sources: [{ id: 'book-bool', name: '布尔排序书', kind: 'book' }],
    chapterOrders: [{ source_id: 'book-bool', descending: true }],
  }
  await router.importZip(zipSync({ 'backup.json': strToU8(JSON.stringify(backup)) }), 'bool.zip')
  assert.deepEqual(await router.handle('/api/chapter-order/book-bool', 'GET'), { descending: true })
  await router.handle('/api/sources/book-bool', 'DELETE')
  await assert.rejects(router.handle('/api/chapter-order/book-bool', 'GET'), /不存在/)
})
