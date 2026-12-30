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

test('migrations: runs cleanly, confirms FTS5, and preserves data across next version upgrade', async () => {
  const db = new NodeSqliteExecutor()
  assert.equal(await verifyFts5Support(db), true)

  const res1 = await runMigrations(db)
  assert.equal(res1.previousVersion, 0)
  assert.equal(res1.currentVersion, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(res1.appliedVersions, MIGRATIONS.map(m => m.version))
  assert.equal(res1.fts5Available, true)

  // Idempotent re-run
  const resAgain = await runMigrations(db)
  assert.deepEqual(resAgain.appliedVersions, [])

  // Insert data before simulated next migration
  const now = new Date().toISOString()
  await db.run(
    `INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`,
    ['s1', JSON.stringify({ id: 's1', name: '测试资料' }), now, now],
  )

  // Apply a simulated next migration (adding a column) and verify data is preserved
  const nextVersion = CURRENT_SCHEMA_VERSION + 1
  const nextMigrations = [
    ...MIGRATIONS,
    {
      version: nextVersion,
      name: 'add_test_marker',
      statements: ['ALTER TABLE sources ADD COLUMN test_marker TEXT DEFAULT "ok"'],
    },
  ]
  const res2 = await runMigrations(db, nextMigrations)
  assert.equal(res2.previousVersion, CURRENT_SCHEMA_VERSION)
  assert.equal(res2.currentVersion, nextVersion)
  assert.deepEqual(res2.appliedVersions, [nextVersion])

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
    version: CURRENT_SCHEMA_VERSION + 1, name: 'bad', statements: ['ALTER TABLE notes ADD COLUMN scratch TEXT', 'INVALID SQL'],
  }]))
  assert.ok(!(await db.query('PRAGMA table_info(notes)')).some(row => row.name === 'scratch'))
  assert.equal((await db.query('SELECT MAX(version) AS v FROM schema_migrations'))[0].v, CURRENT_SCHEMA_VERSION)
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
  }), 'book.zip', { lan: true, conflictMode: 'copy' })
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

test('chapter history on Android local backend: delete single, cross-chapter isolation, clear all, restore & autoBackup markDirty', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const dirtyReasons = []
  const origMarkDirty = router.autoBackup.markDirty.bind(router.autoBackup)
  router.autoBackup.markDirty = (reason) => {
    dirtyReasons.push(reason)
    return origMarkDirty(reason)
  }

  await router.handle('/api/sources', 'POST', {
    source: { id: 'book-hist', name: '历史测试书', homepage: '', description: '', kind: 'book', crawlPattern: '', enabled: true },
  })
  const chA = await router.handle('/api/library/book-hist/chapters', 'POST', { title: '第一章', body: '<p>初版A</p>' })
  const chB = await router.handle('/api/library/book-hist/chapters', 'POST', { title: '第二章', body: '<p>初版B</p>' })

  // Create 3 snapshots for chA and 1 for chB
  await router.handle(`/api/library/book-hist/chapters/${chA.id}`, 'PUT', { title: '第一章 v2', body: '<p>第二版A</p>' })
  await router.handle(`/api/library/book-hist/chapters/${chA.id}`, 'PUT', { title: '第一章 v3', body: '<p>第三版A</p>' })
  await router.handle(`/api/library/book-hist/chapters/${chA.id}`, 'PUT', { title: '第一章 v4', body: '<p>第四版A</p>' })
  await router.handle(`/api/library/book-hist/chapters/${chB.id}`, 'PUT', { title: '第二章 v2', body: '<p>第二版B</p>' })

  const listA = await router.handle(`/api/library/book-hist/chapters/${chA.id}/history`, 'GET')
  assert.equal(listA.items.length, 3)
  const entry0 = await router.handle(`/api/library/book-hist/chapters/${chA.id}/history/${listA.items[0].id}`, 'GET')
  assert.equal(entry0.body, '<p>第三版A</p>')

  const catalogBefore = await router.handle('/api/library/book-hist/chapters', 'GET')
  const pageABefore = catalogBefore.pages.find(p => p.id === chA.id)
  assert.equal(pageABefore.historyCount, 3)
  const revBefore = pageABefore.revision

  // Cross-chapter delete rejected & does not mark dirty
  dirtyReasons.length = 0
  await assert.rejects(
    router.handle(`/api/library/book-hist/chapters/${chB.id}/history/${listA.items[0].id}`, 'DELETE'),
    /历史版本不存在/,
  )
  await assert.rejects(
    router.handle(`/api/library/book-hist/chapters/${chA.id}/history/999999`, 'DELETE'),
    /历史版本不存在/,
  )
  assert.deepEqual(dirtyReasons, [])

  // Single delete succeeds, matches PC response shape, marks dirty, preserves body & revision
  const delRes = await router.handle(`/api/library/book-hist/chapters/${chA.id}/history/${listA.items[0].id}`, 'DELETE')
  assert.deepEqual(delRes, { ok: true, deletedId: listA.items[0].id, historyCount: 2 })
  assert.deepEqual(dirtyReasons, ['delete_chapter_history'])
  assert.equal((await router.handle(`/api/library/book-hist/chapters/${chA.id}`, 'GET')).body, '<p>第四版A</p>')
  const pageAAfterSingle = (await router.handle('/api/library/book-hist/chapters', 'GET')).pages.find(p => p.id === chA.id)
  assert.equal(pageAAfterSingle.revision, revBefore)
  assert.equal(pageAAfterSingle.historyCount, 2)

  // Clear all remaining snapshots for chA
  dirtyReasons.length = 0
  const clearRes = await router.handle(`/api/library/book-hist/chapters/${chA.id}/history`, 'DELETE')
  assert.deepEqual(clearRes, { ok: true, deletedCount: 2, historyCount: 0 })
  assert.deepEqual(dirtyReasons, ['clear_chapter_history'])
  assert.equal((await router.handle(`/api/library/book-hist/chapters/${chA.id}`, 'GET')).body, '<p>第四版A</p>')
  const pageAAfterClear = (await router.handle('/api/library/book-hist/chapters', 'GET')).pages.find(p => p.id === chA.id)
  assert.equal(pageAAfterClear.revision, revBefore)
  assert.equal(pageAAfterClear.historyCount, 0)

  // Clearing already-empty chapter returns deletedCount: 0 and does NOT mark dirty
  dirtyReasons.length = 0
  const clearEmpty = await router.handle(`/api/library/book-hist/chapters/${chA.id}/history`, 'DELETE')
  assert.deepEqual(clearEmpty, { ok: true, deletedCount: 0, historyCount: 0 })
  assert.deepEqual(dirtyReasons, [])

  // chB history is completely untouched and restorable
  const listB = await router.handle(`/api/library/book-hist/chapters/${chB.id}/history`, 'GET')
  assert.equal(listB.items.length, 1)
  const restored = await router.handle(`/api/library/book-hist/chapters/${chB.id}/history/${listB.items[0].id}/restore`, 'POST', { revision: 2 })
  assert.equal(restored.revision, 3)
  assert.equal((await router.handle(`/api/library/book-hist/chapters/${chB.id}`, 'GET')).body, '<p>初版B</p>')
  router.autoBackup.stop()
})

test('P0-6 Android encoding detection: decodes GB18030/GBK TXT & MD cleanly alongside UTF-8/BOM', async () => {
  const { decodeTextBytes, parseMarkdownDocument, parsePlainTextDocument } = await import('../src/lib/backend/localImport.ts')
  // Real GBK/GB18030 bytes for "# 中文标题\n\n这是 GBK 编码的测试段落。"
  const gbkBytes = new Uint8Array([
    0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2, 0x0a, 0x0a,
    0xd5, 0xe2, 0xca, 0xc7, 0x20, 0x47, 0x42, 0x4b, 0x20, 0xb1, 0xe0, 0xc2,
    0xeb, 0xb5, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0xb6, 0xce, 0xc2, 0xe4, 0xa1, 0xa3,
  ])
  const decoded = decodeTextBytes(gbkBytes)
  assert.equal(decoded, '# 中文标题\n\n这是 GBK 编码的测试段落。')

  const md = parseMarkdownDocument(gbkBytes, 'gbk_note.md', true)
  assert.equal(md.title, '中文标题')
  assert.match(md.chapters[0].html, /这是 GBK 编码的测试段落。/)

  const txt = parsePlainTextDocument(gbkBytes, 'gbk_note.txt', false)
  assert.match(txt.chapters[0].html, /这是 GBK 编码的测试段落。/)

  // UTF-8 BOM stripped cleanly
  const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('UTF8正常文本')])
  assert.equal(decodeTextBytes(utf8Bom), 'UTF8正常文本')
})

test('P0-7 Android chapters/reorder route executes before :pageId and never creates ghost id="reorder" chapter', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  await router.handle('/api/sources', 'POST', {
    source: { id: 'book-reorder', name: '排序测试书', homepage: '', description: '', kind: 'book', crawlPattern: '', enabled: true },
  })
  const c1 = await router.handle('/api/library/book-reorder/chapters', 'POST', { title: '第一章', body: '<p>1</p>' })
  const c2 = await router.handle('/api/library/book-reorder/chapters', 'POST', { title: '第二章', body: '<p>2</p>' })
  const c3 = await router.handle('/api/library/book-reorder/chapters', 'POST', { title: '第三章', body: '<p>3</p>' })

  // Move c3 to top
  const res = await router.handle('/api/library/book-reorder/chapters/reorder', 'PUT', {
    pageId: c3.id,
    parentId: null,
    siblingIds: [c3.id, c1.id, c2.id],
  })
  assert.equal(res.id, c3.id)
  assert.deepEqual(res.siblingIds, [c3.id, c1.id, c2.id])

  const listed = await router.handle('/api/library/book-reorder/chapters', 'GET')
  assert.equal(listed.pages.length, 3, 'Must NOT create a 4th ghost chapter with id="reorder"')
  assert.equal(listed.pages.some(p => p.id === 'reorder'), false)
  assert.deepEqual(listed.pages.map(p => p.id), [c3.id, c1.id, c2.id])

  // Nest c2 inside c3, then verify cycle move (c3 under c2) is rejected
  await router.handle('/api/library/book-reorder/chapters/reorder', 'PUT', {
    pageId: c2.id,
    parentId: c3.id,
    siblingIds: [c2.id],
  })
  const afterNest = await router.handle('/api/library/book-reorder/chapters', 'GET')
  assert.equal(afterNest.pages.find(p => p.id === c2.id).parentId, c3.id)
  await assert.rejects(
    router.handle('/api/library/book-reorder/chapters/reorder', 'PUT', {
      pageId: c3.id,
      parentId: c2.id,
      siblingIds: [c3.id],
    }),
    /子目录/,
  )
  router.autoBackup.stop()
})

test('P1-6 Android PDF password error & scanned-page PNG fallback with truncation guard', async () => {
  const { execFileSync } = await import('node:child_process')
  const { parsePdfDocument } = await import('../src/lib/backend/localImport.ts')

  // Generate real password-encrypted PDF and real scanned (no-text) 3-page PDF using PyMuPDF
  const encB64 = execFileSync('python3', [
    '-c',
    'import base64, pymupdf; d=pymupdf.open(); p=d.new_page(); p.insert_text((72,72),"Secret"); print(base64.b64encode(d.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256,user_pw="pw123",owner_pw="own123")).decode())',
  ], { encoding: 'utf8' }).trim()
  const encBytes = Uint8Array.from(Buffer.from(encB64, 'base64'))
  await assert.rejects(
    parsePdfDocument(encBytes, 'locked.pdf', false),
    /已加密受密码保护/,
  )

  const scanB64 = execFileSync('python3', [
    '-c',
    'import base64, pymupdf; d=pymupdf.open(); [d.new_page(width=200,height=200).draw_rect(pymupdf.Rect(10,10,190,190)) for _ in range(3)]; print(base64.b64encode(d.tobytes()).decode())',
  ], { encoding: 'utf8' }).trim()
  const scanBytes = Uint8Array.from(Buffer.from(scanB64, 'base64'))
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const savedAssets = []
  const parsed = await parsePdfDocument(scanBytes, 'scan.pdf', false, {
    maxScannedPages: 2,
    renderPageToPng: async () => fakePng,
    saveScannedPagePng: async (name, data) => {
      savedAssets.push({ name, size: data.byteLength })
      return `../assets/${name}`
    },
  })
  assert.equal(parsed.assetsImported, 2)
  assert.equal(savedAssets.length, 2)
  assert.match(parsed.chapters[0].html, /pdf-page-scanned/)
  assert.match(parsed.chapters[0].html, /\.\.\/assets\/pdf-page-0001\.png/)
  assert.match(parsed.chapters[0].html, /扫描件页数截断提示/)
})

test('P0-3/P1-7/P2-1 helpers: accurate SPA shell detection, extension strip, PDF default md, no hwpx', async () => {
  const { isAppShellFallback } = await import('../src/lib/catalog.ts')
  const { stripFileExtension } = await import('../src/lib/convertApi.ts')
  const { RING_ORDER, defaultUploadTarget } = await import('../src/lib/convertFormats.ts')

  assert.equal(isAppShellFallback('<div id="app"></div><svg><text>Diagram</text></svg>'), false)
  assert.equal(isAppShellFallback('<script type="module" src="/@vite/client"></script><div id="app"></div>'), true)
  assert.equal(isAppShellFallback('<html><body><div id="app" data-koma-app-shell="true"></div></body></html>'), true)

  assert.equal(stripFileExtension('PixCake云协同与影楼生态图.html'), 'PixCake云协同与影楼生态图')
  assert.equal(stripFileExtension('report.v2.pdf'), 'report.v2')
  assert.equal(defaultUploadTarget('paper.pdf'), 'md')
  assert.equal(RING_ORDER.includes('hwpx'), false)
})

test('H-5 Android decodeTextBytes decodes Big5 Traditional Chinese, short GB18030, and UTF-32 BOM cleanly', async () => {
  const { execFileSync } = await import('node:child_process')
  const { decodeTextBytes } = await import('../src/lib/backend/localImport.ts')

  const big5B64 = execFileSync('python3', [
    '-c',
    'import base64; print(base64.b64encode("繁體中文測試".encode("big5")).decode())',
  ], { encoding: 'utf8' }).trim()
  const big5Bytes = Uint8Array.from(Buffer.from(big5B64, 'base64'))
  assert.equal(decodeTextBytes(big5Bytes), '繁體中文測試')

  for (const shortGb of ['中国', '中文', '测试', '阅格', '您好']) {
    const gbB64 = execFileSync('python3', [
      '-c',
      `import base64; print(base64.b64encode(${JSON.stringify(shortGb)}.encode("gb18030")).decode())`,
    ], { encoding: 'utf8' }).trim()
    assert.equal(decodeTextBytes(Uint8Array.from(Buffer.from(gbB64, 'base64'))), shortGb)
  }

  // UTF-32LE BOM (FF FE 00 00) must NOT be misread as UTF-16LE
  const utf32LeB64 = execFileSync('python3', [
    '-c',
    'import base64; print(base64.b64encode("阅格UTF32".encode("utf-32")).decode())',
  ], { encoding: 'utf8' }).trim()
  assert.equal(decodeTextBytes(Uint8Array.from(Buffer.from(utf32LeB64, 'base64'))), '阅格UTF32')

  const utf32BeB64 = execFileSync('python3', [
    '-c',
    'import base64; print(base64.b64encode(b"\\x00\\x00\\xfe\\xff" + "阅格BE".encode("utf-32-be")).decode())',
  ], { encoding: 'utf8' }).trim()
  assert.equal(decodeTextBytes(Uint8Array.from(Buffer.from(utf32BeB64, 'base64'))), '阅格BE')
})

test('H-7 Android parsePdfDocument preserves scanned truncation notice under production splitIntoChapters=true', async () => {
  const { execFileSync } = await import('node:child_process')
  const { parsePdfDocument } = await import('../src/lib/backend/localImport.ts')

  // 22 blank pages triggers 20-page chunk splitting when splitIntoChapters=true
  const scan22B64 = execFileSync('python3', [
    '-c',
    'import base64, pymupdf; d=pymupdf.open(); [d.new_page(width=200,height=200) for _ in range(22)]; print(base64.b64encode(d.tobytes()).decode())',
  ], { encoding: 'utf8' }).trim()
  const scan22Bytes = Uint8Array.from(Buffer.from(scan22B64, 'base64'))
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const parsed = await parsePdfDocument(scan22Bytes, 'big-scan.pdf', true, {
    maxScannedPages: 2,
    renderPageToPng: async () => fakePng,
    saveScannedPagePng: async name => `../assets/${name}`,
  })
  assert.equal(parsed.chapters.length, 2, '22 pages should split into 2 chunk chapters')
  const lastChapter = parsed.chapters[parsed.chapters.length - 1]
  assert.match(lastChapter.html, /pdf-scan-truncated/)
  assert.match(lastChapter.html, /扫描件页数截断提示/)
  assert.match(lastChapter.html, /其余 20 页未渲染/)
})

test('M-8 Android reorderChapter preserves body=NULL for imported pages, rejects archived sources, and filters cross-parent siblingIds', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  await router.handle('/api/sources', 'POST', {
    source: { id: 'imp-book', name: '导入排序书', homepage: '', description: '', kind: 'book', crawlPattern: '', enabled: true },
  })
  // Insert two imported pages directly into imported_pages (no chapter_edits rows yet)
  const nowIso = new Date().toISOString()
  await db.run(
    `INSERT INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
     VALUES (?, ?, NULL, ?, ?, 'article', '', ?, ?, ?),
            (?, ?, NULL, ?, ?, 'article', '', ?, ?, ?)`,
    ['imp-book', 'imp-1', '导入章1', 'imp-1', 'pages/imp-1.html', 0, nowIso,
     'imp-book', 'imp-2', '导入章2', 'imp-2', 'pages/imp-2.html', 1, nowIso],
  )
  await fs.writeText('imp-book/pages/imp-1.html', '<p>Imported 1</p>')
  await fs.writeText('imp-book/pages/imp-2.html', '<p>Imported 2</p>')

  await router.handle('/api/library/imp-book/chapters/reorder', 'PUT', {
    pageId: 'imp-2',
    parentId: null,
    siblingIds: ['imp-2', 'imp-1'],
  })
  const listed = await router.handle('/api/library/imp-book/chapters', 'GET')
  assert.deepEqual(listed.pages.map(p => p.id), ['imp-2', 'imp-1'])
  assert.equal(listed.pages[0].edited, false, 'Imported page must keep edited=false after reorder')
  assert.equal(listed.pages[1].edited, false)
  const editRows = await db.query('SELECT id, body FROM chapter_edits WHERE source_id = ?', ['imp-book'])
  assert.ok(editRows.every(r => r.body === null), 'chapter_edits.body must stay NULL for imported pages')

  // Cross-parent siblingIds must NOT pollute another parent's child sort_order
  const pA = await router.handle('/api/library/imp-book/chapters', 'POST', { title: '父A', body: '<p>A</p>' })
  const pB = await router.handle('/api/library/imp-book/chapters', 'POST', { title: '父B', body: '<p>B</p>' })
  const cA = await router.handle('/api/library/imp-book/chapters', 'POST', { title: '子A', parentId: pA.id, body: '<p>cA</p>' })
  const cB = await router.handle('/api/library/imp-book/chapters', 'POST', { title: '子B', parentId: pB.id, body: '<p>cB</p>' })
  const beforeList = await router.handle('/api/library/imp-book/chapters', 'GET')
  const beforeCB = beforeList.pages.find(p => p.id === cB.id)

  const reorderRes = await router.handle('/api/library/imp-book/chapters/reorder', 'PUT', {
    pageId: cA.id,
    parentId: pA.id,
    siblingIds: [cB.id, cA.id],
  })
  assert.equal(reorderRes.siblingIds.includes(cB.id), false, 'Cross-parent siblingId must be filtered out')
  const afterList = await router.handle('/api/library/imp-book/chapters', 'GET')
  const afterCB = afterList.pages.find(p => p.id === cB.id)
  assert.equal(afterCB.parentId, pB.id)
  assert.equal(afterCB.order, beforeCB.order)

  // Archived source must reject reorder
  await router.handle('/api/sources/imp-book', 'DELETE')
  await assert.rejects(
    router.handle('/api/library/imp-book/chapters/reorder', 'PUT', {
      pageId: 'imp-1',
      parentId: null,
      siblingIds: ['imp-1', 'imp-2'],
    }),
    /回收站|不存在/,
  )
  router.autoBackup.stop()
})

test('H-1 prepareSandboxedOriginalHtml strips meta refresh, enforces zero-script CSP by default, and originalHtmlUrl omits token', async () => {
  const { originalHtmlUrl, prepareSandboxedOriginalHtml } = await import('../src/lib/catalog.ts')
  const { setDesktopBackendConfig } = await import('../src/lib/desktopBridge.ts')

  setDesktopBackendConfig({
    ready: true,
    baseUrl: 'http://127.0.0.1:8787',
    token: 'SUPER_SECRET_INTERNAL_TOKEN',
    port: 8787,
    storageMode: 'portable',
    dataDir: '/tmp/data',
    readOnly: false,
    runtimeKind: 'desktop',
    lockConflict: null,
    error: null,
  })
  try {
    const url = originalHtmlUrl('src-1', 'page-1')
    assert.equal(url.includes('SUPER_SECRET_INTERNAL_TOKEN'), false, 'Token must never be in iframe URL')
    assert.equal(url.includes('token='), false)
  } finally {
    setDesktopBackendConfig(null)
  }

  const raw = '<html><head><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body><script>1+1</script></body></html>'
  const zeroJs = prepareSandboxedOriginalHtml(raw, false)
  assert.equal(zeroJs.hasScripts, true)
  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(zeroJs.html), false)
  assert.match(zeroJs.html, /script-src 'none'/)
  assert.match(zeroJs.html, /connect-src 'none'/)

  const withJs = prepareSandboxedOriginalHtml(raw, true)
  assert.match(withJs.html, /script-src 'unsafe-inline'/)
  assert.match(withJs.html, /connect-src 'none'/)
})

test('Batch 3 P0-8: Android imports .html/.htm (UTF-8 & GBK) with sandboxed original-html endpoint and dual-view metadata', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  // UTF-8 rich HTML with <style>, <svg><foreignObject>, and <meta http-equiv="refresh">
  const richHtml = `<!DOCTYPE html>
<html><head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0;url=https://evil.example">
  <title>生态架构图</title>
  <style>.node { fill: #2563eb; }</style>
</head><body>
  <h1>云协同架构</h1>
  <svg width="200" height="80"><foreignObject width="200" height="80"><div>中文节点标签</div></foreignObject></svg>
</body></html>`

  const summary = await router.importLocalFile(new TextEncoder().encode(richHtml), 'eco.html')
  assert.equal(summary.format, 'html')
  assert.equal(summary.pagesImported, 1)

  const listed = await router.handle(`/api/library/${summary.sourceId}/chapters`, 'GET')
  assert.equal(listed.pages.length, 1)
  const page = listed.pages[0]
  assert.equal(page.hasOriginalHtml, true)
  assert.equal(page.preferOriginalHtml, true)

  // Original HTML endpoint returns decoded UTF-8 HTML with meta refresh stripped
  const origHtml = await router.handle(`/api/library/${summary.sourceId}/chapters/${page.id}/original-html`, 'GET')
  assert.equal(typeof origHtml, 'string')
  assert.match(origHtml, /中文节点标签/)
  assert.match(origHtml, /<style>/)
  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(origHtml), false)

  // Editing switches preferOriginalHtml to false while keeping hasOriginalHtml true
  await router.handle(`/api/library/${summary.sourceId}/chapters/${page.id}`, 'PUT', {
    title: page.title,
    body: '<p>用户编辑后的精简正文</p>',
  })
  const afterEdit = await router.handle(`/api/library/${summary.sourceId}/chapters`, 'GET')
  assert.equal(afterEdit.pages[0].hasOriginalHtml, true)
  assert.equal(afterEdit.pages[0].preferOriginalHtml, false)

  // Append .htm chapter into an existing source
  const htmBytes = new Uint8Array([
    // GBK bytes for "<h1>中文网页</h1><p>正文</p>"
    0x3c, 0x68, 0x31, 0x3e, 0xd6, 0xd0, 0xce, 0xc4, 0xcd, 0xf8, 0xd2, 0xb3, 0x3c, 0x2f, 0x68, 0x31, 0x3e,
    0x3c, 0x70, 0x3e, 0xd5, 0xfd, 0xce, 0xc4, 0x3c, 0x2f, 0x70, 0x3e,
  ])
  const appended = await router.importLocalChapter(summary.sourceId, htmBytes, 'gbk-page.htm')
  assert.equal(appended.title, '中文网页')
  const gbkOrig = await router.handle(`/api/library/${summary.sourceId}/chapters/${appended.pageId}/original-html`, 'GET')
  assert.match(gbkOrig, /中文网页/)

  // Archived source and traversal IDs must be rejected
  await assert.rejects(
    router.handle(`/api/library/${summary.sourceId}/chapters/..%2Fsecret/original-html`, 'GET'),
    /无效/,
  )
  await router.handle(`/api/sources/${summary.sourceId}`, 'DELETE')
  await assert.rejects(
    router.handle(`/api/library/${summary.sourceId}/chapters/${page.id}/original-html`, 'GET'),
    /回收站|不存在/,
  )
  router.autoBackup.stop()
})

test('Batch 3 P1-5: Android .md import preserves personal-markdown wrapper for native editing/export', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const md = '---\ntitle: 原生MD笔记\n---\n\n# 原生MD笔记\n\n包含 **加粗** 与 `code_block` 源码。'
  const summary = await router.importLocalFile(new TextEncoder().encode(md), 'native.md')
  assert.equal(summary.format, 'md')
  const { pages } = await router.handle(`/api/library/${summary.sourceId}/chapters`, 'GET')
  assert.equal(pages[0].edited, true)
  const { body } = await router.handle(`/api/library/${summary.sourceId}/chapters/${pages[0].id}`, 'GET')
  assert.match(body, /class="personal-markdown"/)
  assert.match(body, /data-markdown="[^"]*`code_block`/)

  const chRes = await router.importLocalChapter(summary.sourceId, new TextEncoder().encode('## 子节\n\n子节源码'), 'sub.md')
  assert.equal(chRes.format, 'md')
  const subBody = (await router.handle(`/api/library/${summary.sourceId}/chapters/${chRes.pageId}`, 'GET')).body
  assert.match(subBody, /class="personal-markdown"/)
  assert.match(subBody, /子节源码/)
  router.autoBackup.stop()
})

test('Batch 3 P1-9: Android backup restores chapter_edit_history & media + mobileWebImport WeChat/DOMParser/120 images', async () => {
  const { extractArticleFromHtml, downloadAndRewriteArticleImages, DEFAULT_MAX_ARTICLE_IMAGES } = await import(
    '../src/lib/backend/mobileWebImport.ts'
  )

  // 1. Backup restore with chapterEditHistory & media (and backward compat without them)
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const now = new Date().toISOString()
  const backup = {
    sources: [{ id: 'hist-src', name: '带历史备份', homepage: '', description: '', kind: 'file', crawlPattern: '', enabled: true }],
    chapterEdits: [
      { source_id: 'hist-src', id: 'ch-1', title: '第一章', parent_id: null, body: '<p>最新正文</p>', deleted: 0, revision: 2 },
    ],
    chapterEditHistory: [
      { source_id: 'hist-src', page_id: 'ch-1', title: '第一章', body: '<p>初版草稿</p>', origin: 'manual', revision: 1, char_count: 11, created_at: now },
    ],
    media: [
      { id: 'media-abc', filename: 'diagram.png', content_type: 'image/png', local_path: '_media/media-abc.png', size: 128, checksum: 'sha-abc', created_at: now },
    ],
  }
  await router.importZip(
    zipSync({
      'backup.json': strToU8(JSON.stringify(backup)),
      'content/_media/media-abc.png': new Uint8Array([1, 2, 3, 4]),
    }),
    'full-with-history.zip',
  )
  const histRows = await db.query('SELECT * FROM chapter_edit_history WHERE source_id = ? AND page_id = ?', ['hist-src', 'ch-1'])
  assert.equal(histRows.length, 1)
  assert.equal(histRows[0].body, '<p>初版草稿</p>')
  const mediaRows = await db.query('SELECT * FROM media WHERE id = ?', ['media-abc'])
  assert.equal(mediaRows.length, 1)
  assert.equal(mediaRows[0].filename, 'diagram.png')

  // Legacy backup without chapterEditHistory/media still works cleanly
  await router.importZip(
    zipSync({
      'backup.json': strToU8(JSON.stringify({
        sources: [{ id: 'legacy-src', name: '旧版备份', homepage: '', description: '', kind: 'file', crawlPattern: '', enabled: true }],
      })),
    }),
    'legacy.zip',
  )
  assert.equal((await db.query('SELECT id FROM sources WHERE id = ?', ['legacy-src'])).length, 1)

  // 2. WeChat mp.weixin.qq.com extraction (#activity-name, #js_name, #js_content, data-src, SVG preserved)
  const wechatHtml = `<!DOCTYPE html><html><body>
    <h1 id="activity-name">深入理解架构演进</h1>
    <a id="js_name">工程技术周刊</a>
    <div id="js_content" style="visibility: hidden; opacity: 0;">
      <p>微信公众号正文内容，这里有足够长的文字说明用于通过正文长度阈值检测与验证。</p>
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" data-src="https://mmbiz.qpic.cn/mmbiz_png/demo123/640?wx_fmt=png" alt="配图" />
      <svg width="100" height="40"><rect width="100" height="40" /></svg>
    </div>
  </body></html>`
  const extracted = extractArticleFromHtml(wechatHtml, 'https://mp.weixin.qq.com/s/test123')
  assert.equal(extracted.title, '深入理解架构演进')
  assert.match(extracted.html, /工程技术周刊/)
  assert.deepEqual(extracted.imageUrls, ['https://mmbiz.qpic.cn/mmbiz_png/demo123/640?wx_fmt=png'])

  // 3. Image limit raised to 120 by default and configurable
  assert.equal(DEFAULT_MAX_ARTICLE_IMAGES, 120)
  const manyImgs = Array.from({ length: 65 }, (_, i) => `https://cdn.example.com/img_${i}.png`)
  let fetchedCount = 0
  const stubScraper = {
    async httpGet() {
      fetchedCount++
      return { status: 200, bytes: 100 }
    },
  }
  const dlRes = await downloadAndRewriteArticleImages({
    html: manyImgs.map(u => `<img src="${u}" />`).join(''),
    imageUrls: manyImgs,
    sourceId: 's1',
    referer: 'https://example.com/',
    scraper: stubScraper,
    taskId: 't1',
    isCancelled: () => false,
  })
  assert.equal(fetchedCount, 65)
  assert.equal(dlRes.downloadedAssets.length, 65)
  router.autoBackup.stop()
})

test('Batch 3 P1-10: Android URL avoids double-encoding for CJK/space/#/% and soft-deleting parent promotes children', async () => {
  const { CapacitorFileStore, encodeContentRelPath, decodeContentUrlToRelPath } = await import(
    '../src/lib/backend/capacitorFs.ts'
  )

  // 1. URL encoding boundary (Chinese, space, #, %) must NEVER double-encode (%25)
  const rawRel = '中文 书#1/assets/图 #2 50%.png'
  const encodedOnce = encodeContentRelPath(rawRel)
  assert.equal(encodedOnce, '%E4%B8%AD%E6%96%87%20%E4%B9%A6%231/assets/%E5%9B%BE%20%232%2050%25.png')
  assert.equal(decodeContentUrlToRelPath(`/content/${encodedOnce}`), rawRel)
  // Feeding an already-encoded /content/... URL back through decode -> toPublicUrl produces IDENTICAL single encoding
  const capFs = new CapacitorFileStore()
  const pubUrl = capFs.toPublicUrl(decodeContentUrlToRelPath(`/content/${encodedOnce}`))
  assert.equal(pubUrl, `/content/${encodedOnce}`)
  assert.equal(pubUrl.includes('%25E4'), false, 'Must not double-encode UTF-8 bytes')
  assert.equal(pubUrl.includes('%2520'), false, 'Must not double-encode space')
  assert.equal(pubUrl.includes('%2523'), false, 'Must not double-encode #')

  // 2. Soft-deleting parent chapter promotes direct children to parent's parentId
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  await router.handle('/api/sources', 'POST', {
    source: { id: 'tree-src', name: '树结构测试', homepage: '', description: '', kind: 'file', crawlPattern: '', enabled: true },
  })
  const grand = await router.handle('/api/library/tree-src/chapters', 'POST', { title: '祖父章', body: '<p>G</p>' })
  const parent = await router.handle('/api/library/tree-src/chapters', 'POST', { title: '父章', parentId: grand.id, body: '<p>P</p>' })
  const child = await router.handle('/api/library/tree-src/chapters', 'POST', { title: '子章', parentId: parent.id, body: '<p>C</p>' })

  await router.handle(`/api/library/tree-src/chapters/${parent.id}`, 'DELETE')
  const { pages, trash } = await router.handle('/api/library/tree-src/chapters', 'GET')
  assert.equal(trash.some(t => t.id === parent.id), true)
  const promotedChild = pages.find(p => p.id === child.id)
  assert.ok(promotedChild, 'Child chapter must stay visible (no orphan)')
  assert.equal(promotedChild.parentId, grand.id, 'Child must be promoted to deleted parent parentId')
  router.autoBackup.stop()
})

test('Batch 3 P2-2, P2-5, P2-6: Android replaceSourceId, EPUB SVG dual href, archived chapter reject & poster scraper', async () => {
  const { formatSourceHint } = await import('../src/lib/convertFormats.ts')
  assert.equal(
    formatSourceHint(['docx', 'pdf', 'epub', 'md', 'markdown', 'txt', 'html', 'htm', 'drawio', 'zip']),
    'PDF / DOCX / EPUB / MD / HTML / TXT / DRAWIO / ZIP',
  )

  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  let posterCalls = 0
  const stubScraper = {
    async extractVideoPoster(req) {
      posterCalls++
      await fs.writeBytes(req.posterRelPath, new Uint8Array([0xff, 0xd8, 0xff]))
      return { ok: true, bytes: 3 }
    },
  }
  const router = new LocalBackendRouter(db, fs, undefined, stubScraper)

  // 1. P2-2: Android replaceSourceId keeps sourceId, notes, reading_states, and preserves original on failure
  const created = await router.importLocalFile(new TextEncoder().encode('# 原版V1\n\nV1正文'), 'doc.md')
  const sid = created.sourceId
  const pid = created.firstPageId
  await router.handle(`/api/library/${sid}/chapters/${pid}/state`, 'PUT', { note: '移动端保留笔记', progress: 80 })
  await router.handle('/api/notes', 'POST', {
    note: { id: 'mob-note-1', source_id: sid, page_id: pid, page_title: '原版V1', quote: 'V1正文', content: '保留批注' },
  })

  // Failed replacement (unsupported ext) leaves original untouched
  await assert.rejects(router.importLocalFile(new Uint8Array([1, 2]), 'bad.exe', { replaceSourceId: sid }))
  assert.match((await router.handle(`/api/library/${sid}/chapters/${pid}`, 'GET')).body, /V1正文/)

  // Valid in-place replacement via POST /api/import/file with replaceSourceId
  const v2B64 = Buffer.from('# 更新V2\n\nV2新正文').toString('base64')
  const taskRes = await router.handle('/api/import/file', 'POST', {
    filename: 'doc-v2.md',
    data: v2B64,
    replaceSourceId: sid,
  })
  assert.equal(taskRes.sourceId, sid)
  assert.equal(taskRes.status, 'succeeded')
  const updatedPages = (await router.handle(`/api/library/${sid}/chapters`, 'GET')).pages
  assert.equal(updatedPages.length, 1)
  assert.equal(updatedPages[0].id, pid)
  assert.match((await router.handle(`/api/library/${sid}/chapters/${pid}`, 'GET')).body, /V2新正文/)
  assert.equal((await router.handle(`/api/library/${sid}/chapters/${pid}/state`, 'GET')).state.note, '移动端保留笔记')
  assert.equal((await router.handle(`/api/notes?sourceId=${sid}`, 'GET')).length, 1)

  // 2. P2-5: Android EPUB rewrites both <image xlink:href> and <image href>
  const epubBytes = zipSync({
    'META-INF/container.xml': strToU8(
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': strToU8(
      '<package><metadata><dc:title>SVG封面书</dc:title></metadata>' +
        '<manifest><item id="c" href="cover.xhtml" media-type="application/xhtml+xml"/>' +
        '<item id="i1" href="images/c1.png" media-type="image/png"/>' +
        '<item id="i2" href="images/c2.png" media-type="image/png"/></manifest>' +
        '<spine><itemref idref="c"/></spine></package>',
    ),
    'OEBPS/cover.xhtml': strToU8(
      '<html><body><svg><image xlink:href="images/c1.png"/><image href="images/c2.png"/></svg></body></html>',
    ),
    'OEBPS/images/c1.png': new Uint8Array([1, 2, 3]),
    'OEBPS/images/c2.png': new Uint8Array([4, 5, 6]),
  })
  const epubRes = await router.importLocalFile(epubBytes, 'svg-cover.epub')
  assert.equal(epubRes.assetsImported, 2)
  const epubBody = (await router.handle(`/api/library/${epubRes.sourceId}/chapters/${epubRes.firstPageId}`, 'GET')).body
  assert.equal(epubBody.includes('images/c1.png'), false)
  assert.equal(epubBody.includes('images/c2.png'), false)
  assert.match(epubBody, /\/content\/[^"]+\/assets\/epub-/)

  // 3. P2-6: Android importLocalChapter passes video poster scraper and rejects archived/nonexistent sources
  const vidCh = await router.importLocalChapter(sid, new Uint8Array([0, 0, 0, 24]), 'clip.mp4')
  assert.equal(posterCalls, 1)
  assert.equal(vidCh.assetCount, 2)
  const vidHtml = (await router.handle(`/api/library/${sid}/chapters/${vidCh.pageId}`, 'GET')).body
  assert.match(vidHtml, /poster="\/content\//)

  await assert.rejects(
    router.importLocalChapter('nonexistent-src', new TextEncoder().encode('hi'), 'a.txt'),
    /不存在|回收站/,
  )
  await router.handle(`/api/sources/${sid}`, 'DELETE')
  await assert.rejects(
    router.importLocalChapter(sid, new TextEncoder().encode('hi'), 'a.txt'),
    /不存在|回收站/,
  )
  router.autoBackup.stop()
})

test('Batch 3 Review C-1, M-7, L-3: prepareSandboxedOriginalHtml resists comment bypass, detects inline events, and RICH_SANITIZE_OPTIONS declares USE_PROFILES', async () => {
  const { prepareSandboxedOriginalHtml, RICH_SANITIZE_OPTIONS } = await import('../src/lib/catalog.ts')

  // L-3: explicit USE_PROFILES declaration
  assert.deepEqual(RICH_SANITIZE_OPTIONS.USE_PROFILES, {
    html: true,
    svg: true,
    svgFilters: true,
    mathMl: true,
  })

  // C-1: <!-- <head> --> comment bypass must NOT trap CSP meta inside comment
  const commentHeadAttack =
    '<!-- <head> --><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><meta http-equiv="refresh" content="0;url=https://evil.invalid"><title>x</title></head><body><img src="https://evil.invalid/leak"></body></html>'
  const resHead = prepareSandboxedOriginalHtml(commentHeadAttack, false)
  const strippedComments = resHead.html.replace(/<!--[\s\S]*?-->/g, '')
  assert.match(strippedComments, /<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*connect-src 'none'/i)
  assert.equal(/default-src \*/i.test(strippedComments), false, 'Existing permissive CSP meta must be stripped')
  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(strippedComments), false, 'Meta refresh must be stripped')
  const headOpenIdx = strippedComments.search(/<head\b[^>]*>/i)
  const cspIdx = strippedComments.indexOf('Content-Security-Policy')
  assert.ok(headOpenIdx >= 0 && cspIdx > headOpenIdx, 'CSP meta must be placed inside real <head>')

  // C-1: <!-- <html> --> without real <head> must also keep CSP outside comments
  const commentHtmlAttack = '<!-- <html> --><body><p>Body</p></body>'
  const resHtml = prepareSandboxedOriginalHtml(commentHtmlAttack, false)
  const strippedHtml = resHtml.html.replace(/<!--[\s\S]*?-->/g, '')
  assert.match(strippedHtml, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'/i)

  // M-7: hasScripts detects inline event attributes like onclick=
  const inlineEventHtml = '<html><head></head><body><button onclick="togglePanel()">Click</button></body></html>'
  assert.equal(prepareSandboxedOriginalHtml(inlineEventHtml, false).hasScripts, true)
  const staticHtml = '<html><head></head><body><!-- <script>alert(1)</script> --><p>Pure text</p></body></html>'
  assert.equal(prepareSandboxedOriginalHtml(staticHtml, false).hasScripts, false)
})

test('Batch 3 Review C-4, H-2, M-6: Android replaceSourceId restores original files on rollback, supports local EPUB/PDF book, maps multi-chapter IDs, and excludes .zip from reuploadAccept', async () => {
  const {
    importLocalFileAsSource,
    SUPPORTED_LOCAL_REUPLOAD_ACCEPT,
  } = await import('../src/lib/backend/localImport.ts')
  const { formatSourceHint } = await import('../src/lib/convertFormats.ts')

  // M-6: reupload accept excludes .zip, includes .m4v; empty formatSourceHint returns empty string
  assert.equal(SUPPORTED_LOCAL_REUPLOAD_ACCEPT.includes('.zip'), false)
  assert.equal(SUPPORTED_LOCAL_REUPLOAD_ACCEPT.includes('.m4v'), true)
  assert.equal(formatSourceHint([]), '')

  // C-4: 1-to-1 replaceSourceId transaction failure must RESTORE overwritten page & source HTML (never delete!)
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const origHtml = '<html><head><title>原版页</title></head><body><h1>V1标题</h1><p>V1原版正文</p></body></html>'
  const initial = await importLocalFileAsSource(new TextEncoder().encode(origHtml), 'page.html', db, fs)
  const sid = initial.sourceId
  const pid = initial.firstPageId
  const pageRel = `${sid}/pages/${pid}.html`
  const srcRel = `${sid}/source/${pid}.html`
  const origPageSnap = await fs.readText(pageRel)
  const origSrcSnap = await fs.readText(srcRel)
  assert.ok(origPageSnap && origSrcSnap)

  // Wrap db to throw during transaction
  const failingDb = Object.create(db)
  failingDb.transaction = async () => {
    throw new Error('simulated sqlite failure')
  }
  const v2Html = '<html><head><title>新版页</title></head><body><h1>V2标题</h1><p>V2覆盖正文</p></body></html>'
  await assert.rejects(
    importLocalFileAsSource(new TextEncoder().encode(v2Html), 'page-v2.html', failingDb, fs, undefined, {
      replaceSourceId: sid,
    }),
    /simulated sqlite failure/,
  )
  assert.equal(await fs.exists(pageRel), true, 'Original page HTML must survive failed 1-to-1 replace')
  assert.equal(await fs.exists(srcRel), true, 'Original source HTML must survive failed 1-to-1 replace')
  assert.equal(await fs.readText(pageRel), origPageSnap)
  assert.equal(await fs.readText(srcRel), origSrcSnap)

  // H-2: Local imported EPUB (kind='book', homepage='') allows in-place replaceSourceId
  const epubV1 = zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
    'content.opf': strToU8(
      '<package><metadata><dc:title>本地电子书</dc:title></metadata>' +
        '<manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
        '<spine><itemref idref="c1"/></spine></package>',
    ),
    'c1.xhtml': strToU8('<html><body><h1>第一章</h1><p>EPUB_V1_BODY</p></body></html>'),
  })
  const epubRes = await importLocalFileAsSource(epubV1, 'book.epub', db, fs)
  const epubRow = (await db.query('SELECT payload FROM sources WHERE id = ?', [epubRes.sourceId]))[0]
  assert.equal(JSON.parse(epubRow.payload).kind, 'book')
  const epubReplaced = await importLocalFileAsSource(
    new TextEncoder().encode('# 第一章\n\nBOOK_V2_REPLACED'),
    'book-v2.md',
    db,
    fs,
    undefined,
    { replaceSourceId: epubRes.sourceId },
  )
  assert.equal(epubReplaced.sourceId, epubRes.sourceId)
  assert.equal(epubReplaced.firstPageId, epubRes.firstPageId)

  // Online source with remote homepage must still be rejected
  await db.run(
    `INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`,
    ['online-site', JSON.stringify({ id: 'online-site', name: '在线站点', homepage: 'https://example.com', kind: 'website' }), '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
  )
  await assert.rejects(
    importLocalFileAsSource(new TextEncoder().encode('# Hi'), 'a.md', db, fs, undefined, { replaceSourceId: 'online-site' }),
    /仅本地文件导入/,
  )

  // H-2: Multi-chapter replaceSourceId preserves matching page_ids across renamed file
  const mdMulti1 = '# 导论\n\n导论一\n\n# 总结\n\n总结一\n'
  const multi1 = await importLocalFileAsSource(new TextEncoder().encode(mdMulti1), 'v1.md', db, fs)
  const oldPages = await db.query('SELECT id, title FROM imported_pages WHERE source_id = ? ORDER BY catalog_order ASC', [multi1.sourceId])
  assert.equal(oldPages.length, 2)
  const mdMulti2 = '# 导论\n\n导论二\n\n# 总结\n\n总结二\n'
  await importLocalFileAsSource(new TextEncoder().encode(mdMulti2), 'renamed-v2.md', db, fs, undefined, {
    replaceSourceId: multi1.sourceId,
  })
  const newPages = await db.query('SELECT id, title FROM imported_pages WHERE source_id = ? ORDER BY catalog_order ASC', [multi1.sourceId])
  assert.deepEqual(newPages.map(p => p.id), oldPages.map(p => p.id))
})

test('Batch 3 Review H-3: htmlSanitize fallback blocks /onerror=, unquoted/entity javascript:, SVG animate; mobileWebImport blocks file:// and parses wx_fmt', async () => {
  const { stripDangerousHtmlFallback } = await import('../src/lib/backend/htmlSanitize.ts')
  const { extractArticleFromHtml, guessImageExt } = await import('../src/lib/backend/mobileWebImport.ts')

  // H-3: Fallback sanitizer bypass hardening
  const slashEvent = stripDangerousHtmlFallback('<img src="x"/onerror=alert(1)>')
  assert.equal(/onerror/i.test(slashEvent), false, `Expected onerror stripped, got: ${slashEvent}`)

  const unquotedJs = stripDangerousHtmlFallback('<a href=javascript:alert(1)>click</a>')
  assert.equal(/javascript:/i.test(unquotedJs), false, `Expected unquoted javascript: neutralized, got: ${unquotedJs}`)

  const entityJs = stripDangerousHtmlFallback('<a href="&#106;avascript:alert(1)">click</a><a href="&#x6a;avascript:alert(2)">c2</a>')
  assert.equal(/avascript/i.test(entityJs), false, `Expected entity-encoded javascript: neutralized, got: ${entityJs}`)

  const svgAttack = stripDangerousHtmlFallback(
    '<svg><script>alert(1)</script><foreignObject><body onload=alert(2)>x</body></foreignObject>' +
      '<animate attributeName="href" values="javascript:alert(3)"></animate>' +
      '<set attributeName="xlink:href" to="javascript:alert(4)"/>' +
      '<rect width="10" height="10"/></svg>',
  )
  assert.equal(/<script/i.test(svgAttack), false)
  assert.equal(/foreignobject/i.test(svgAttack), false)
  assert.equal(/<animate/i.test(svgAttack), false)
  assert.equal(/<set\b/i.test(svgAttack), false)
  assert.match(svgAttack, /<rect\b/)

  // H-3: mobileWebImport rejects file:// image/link protocols and recognizes wx_fmt
  assert.equal(guessImageExt('https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg'), '.jpg')
  assert.equal(guessImageExt('https://mmbiz.qpic.cn/mmbiz_webp/abc/640?wx_fmt=webp'), '.webp')
  assert.equal(guessImageExt('https://mmbiz.qpic.cn/mmbiz_gif/abc/640?wx_fmt=gif'), '.gif')
  assert.equal(guessImageExt('https://cdn.example.com/photo?format=png'), '.png')

  const badProtoHtml = `<!DOCTYPE html><html><body><article>
    <h1>协议校验测试</h1>
    <p>这里是一段足够长的文章正文，确保文章主体容器能够被准确选中并进行协议过滤测试。</p>
    <img src="file:///etc/passwd" alt="bad" />
    <img src="https://mmbiz.qpic.cn/mmbiz_jpg/ok/640?wx_fmt=jpeg" alt="good" />
    <a href="file:///etc/hosts">bad-link</a>
    <a href="https://example.com/ok">good-link</a>
  </article></body></html>`
  const extracted = extractArticleFromHtml(badProtoHtml, 'https://example.com/post/1')
  assert.equal(extracted.html.includes('file:///etc/passwd'), false)
  assert.equal(extracted.html.includes('file:///etc/hosts'), false)
  assert.deepEqual(extracted.imageUrls, ['https://mmbiz.qpic.cn/mmbiz_jpg/ok/640?wx_fmt=jpeg'])
})

test('Batch 3 Review H-5: Android video poster extraction succeeds under real stageImport publisher', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  await db.execute('CREATE TABLE IF NOT EXISTS pending_files(id TEXT PRIMARY KEY, path TEXT UNIQUE, size INTEGER, checksum TEXT)')

  // Attach a real staging publisher that ONLY writes files into `fs` during `publish()`
  const incoming = new Map()
  let seq = 0
  fs.publisher = {
    async stage(path, data) {
      const id = `stage-${++seq}`
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer())
      incoming.set(id, { path, bytes })
      return { id, path, size: bytes.byteLength, checksum: `chk-${seq}` }
    },
    async publish(file) {
      const entry = incoming.get(file.id)
      if (entry) {
        await fs.writeBytes(file.path, entry.bytes)
        incoming.delete(file.id)
      }
    },
    async discard(id) {
      incoming.delete(id)
    },
  }

  let verifiedVideoExistsAtExtract = false
  const strictScraper = {
    async extractVideoPoster(req) {
      // Simulate real Android MediaMetadataRetriever: fails if video isn't published to content/ yet!
      const existsOnDisk = await fs.exists(req.videoRelPath)
      if (!existsOnDisk) {
        throw new Error(`ENOENT: ${req.videoRelPath} does not exist yet!`)
      }
      verifiedVideoExistsAtExtract = true
      await fs.writeBytes(req.posterRelPath, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))
      return { ok: true, bytes: 4 }
    },
  }

  const router = new LocalBackendRouter(db, fs, undefined, strictScraper)
  const imported = await router.importLocalFile(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), 'demo.mp4')
  assert.equal(verifiedVideoExistsAtExtract, true, 'extractVideoPoster must run AFTER stageImport publishes the video')
  assert.equal(imported.assetsImported, 2)
  const { body } = await router.handle(`/api/library/${imported.sourceId}/chapters/${imported.firstPageId}`, 'GET')
  assert.match(body, /<video[^>]+poster="\/content\/[^"]+\/assets\/poster-[^"]+\.jpg"/)

  // Also test chapter video import under stageImport
  verifiedVideoExistsAtExtract = false
  const chVid = await router.importLocalChapter(imported.sourceId, new Uint8Array([0, 0, 0, 32]), 'clip2.mp4')
  assert.equal(verifiedVideoExistsAtExtract, true)
  assert.equal(chVid.assetCount, 2)
  const chBody = (await router.handle(`/api/library/${imported.sourceId}/chapters/${chVid.pageId}`, 'GET')).body
  assert.match(chBody, /<video[^>]+poster="\/content\/[^"]+\/assets\/poster-[^"]+\.jpg"/)
  router.autoBackup.stop()
})

test('Batch 3 Review H-6, M-1, L-2: Android stripFrontmatter preserves --- prose, htmlToSimpleMarkdown restores data-markdown tables, and Markdown splitting respects CommonMark fences/indent', async () => {
  const { stripFrontmatter, parseMarkdownDocument, wrapPersonalMarkdown } = await import('../src/lib/backend/localImport.ts')
  const { htmlToSimpleMarkdown } = await import('../src/lib/backend/localExport.ts')

  // H-6: stripFrontmatter must NOT swallow ordinary prose between --- horizontal rules
  const proseWithHr = '---\nThis is NOT YAML prose paragraph!\nStill prose.\n---\n\n# Real Heading\nBody'
  const stripped = stripFrontmatter(proseWithHr)
  assert.equal(stripped.title, undefined)
  assert.match(stripped.body, /This is NOT YAML prose paragraph!/)

  // Valid YAML frontmatter IS stripped
  const validFm = '---\ntitle: "YAML标题"\ntags:\n  - a\n---\n\n正文内容'
  const strippedFm = stripFrontmatter(validFm)
  assert.equal(strippedFm.title, 'YAML标题')
  assert.equal(strippedFm.body, '正文内容')

  // H-6: htmlToSimpleMarkdown recovers raw Markdown from personal-markdown wrapper (preserving tables & math)
  const rawMd = '# 表格示例\n\n| ColA | ColB |\n| --- | --- |\n| 1 | 2 |\n\n$a_1 + b_2$'
  const wrapped = wrapPersonalMarkdown(rawMd, '<h1>表格示例</h1><table><tr><th>ColA</th><th>ColB</th></tr><tr><td>1</td><td>2</td></tr></table>')
  const exportedMd = htmlToSimpleMarkdown(wrapped)
  assert.equal(exportedMd, rawMd)

  // M-1 + L-2: 4-space indented # comment & mixed ``` / ~~~ fences must not mis-split; split chapters omit duplicate leading H1
  const complexMd = [
    '# 第一章',
    '',
    '    # indented_code_comment',
    '',
    '```md',
    '~~~',
    '# still_inside_backtick_fence',
    '```',
    '',
    'Inline ```code``` on one line.',
    '',
    '# 第二章',
    '',
    '第二章正文。',
  ].join('\n')
  const parsed = parseMarkdownDocument(new TextEncoder().encode(complexMd), 'guide.md', true)
  assert.deepEqual(parsed.chapters.map(c => c.title), ['第一章', '第二章'])
  // L-2: split chapter HTML avoids duplicate top-level <h1>第一章</h1>
  assert.equal(parsed.chapters[0].html.includes('<h1>第一章</h1>'), false)
  assert.equal(parsed.chapters[1].html.includes('<h1>第二章</h1>'), false)
  assert.match(parsed.chapters[1].html, /第二章正文/)
})

test('Batch 3 Review H-7: Android soft-delete/restore preserves tree symmetry, rejects nonexistent ID, and purge promotes children', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  await router.handle('/api/sources', 'POST', {
    source: { id: 'sym-tree', name: '树对称测试', homepage: '', description: '', kind: 'file', crawlPattern: '', enabled: true },
  })
  const grand = await router.handle('/api/library/sym-tree/chapters', 'POST', { title: '祖父章', body: '<p>G</p>' })
  const parent = await router.handle('/api/library/sym-tree/chapters', 'POST', { title: '父章', parentId: grand.id, body: '<p>P</p>' })
  const child = await router.handle('/api/library/sym-tree/chapters', 'POST', { title: '子章', parentId: parent.id, body: '<p>C</p>' })

  // Deleting nonexistent chapter throws & creates NO ghost trash entry
  await assert.rejects(
    router.handle('/api/library/sym-tree/chapters/nonexistent-ghost-id', 'DELETE'),
    /不存在|已删除/,
  )
  const beforeTrash = (await router.handle('/api/library/sym-tree/chapters', 'GET')).trash
  assert.equal(beforeTrash.some(t => t.id === 'nonexistent-ghost-id'), false)

  // Soft delete parent -> child dynamically promoted to grand
  await router.handle(`/api/library/sym-tree/chapters/${parent.id}`, 'DELETE')
  let listed = await router.handle('/api/library/sym-tree/chapters', 'GET')
  assert.equal(listed.pages.find(p => p.id === child.id)?.parentId, grand.id)

  // Restore parent -> child MUST revert back under parent!
  await router.handle(`/api/library/sym-tree/chapters/${parent.id}/restore`, 'PUT')
  listed = await router.handle('/api/library/sym-tree/chapters', 'GET')
  assert.equal(listed.pages.find(p => p.id === child.id)?.parentId, parent.id, 'Restoring parent must restore original tree structure')

  // Soft delete parent again, then permanently PURGE parent -> child persistently promoted to grand
  await router.handle(`/api/library/sym-tree/chapters/${parent.id}`, 'DELETE')
  await router.handle(`/api/library/sym-tree/chapters/${parent.id}/purge`, 'DELETE')
  listed = await router.handle('/api/library/sym-tree/chapters', 'GET')
  assert.equal(listed.pages.find(p => p.id === child.id)?.parentId, grand.id)
  const childRow = (await db.query('SELECT parent_id FROM chapter_edits WHERE source_id = ? AND id = ?', ['sym-tree', child.id]))[0]
  assert.equal(childRow.parent_id, grand.id, 'Purge must persistently update child parent_id in DB')
  router.autoBackup.stop()
})

test('Batch 3 Review H-8: literal %20 / %23 / %2B filenames round-trip without 404 distortion', async () => {
  const { encodeContentRelPath, decodeContentUrlToRelPath } = await import('../src/lib/backend/capacitorFs.ts')
  const { resolveContentUrl } = await import('../src/lib/backend/index.ts')

  for (const name of ['100%20done.png', 'a%23b%2Bc.png', '中文 50%20off.png']) {
    const rawRel = `src1/assets/${name}`
    const encoded = `/content/${encodeContentRelPath(rawRel)}`
    assert.equal(decodeContentUrlToRelPath(encoded), rawRel)
    // Passing encoded URL through resolveContentUrl preserves exact single encoding of literal %
    const resolved = resolveContentUrl(encoded)
    assert.equal(decodeContentUrlToRelPath(resolved), rawRel, `Round-trip distorted for ${name}: ${resolved}`)
  }
})

test('Batch 3 Review M-5: saveMedia writes media table, hot snapshot backs up & restores media, and manifest.json original_html works cross-platform', async () => {
  const { MemorySnapshotStorage } = await import('../src/lib/backend/localAutoBackup.ts')
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const snapStore = new MemorySnapshotStorage()
  const router = new LocalBackendRouter(db, fs, undefined, undefined, snapStore)

  // 1. saveMedia persists metadata into media table
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const saved = await router.handle('/api/media', 'POST', {
    data: `data:image/png;base64,${tinyPngB64}`,
    filename: 'diagram.png',
    contentType: 'image/png',
  })
  assert.match(saved.url, /^\/content\/_media\/.+\.png$/)
  const mediaRows = await db.query('SELECT * FROM media')
  assert.equal(mediaRows.length, 1)
  assert.equal(mediaRows[0].filename, 'diagram.png')
  assert.equal(mediaRows[0].content_type, 'image/png')
  assert.ok(mediaRows[0].size > 0)
  assert.ok(mediaRows[0].checksum.length >= 32)

  // 2. Hot snapshot buildStandardPayload exports media and restore recovers it into a fresh DB
  const payload = await router.autoBackup.buildStandardPayload()
  assert.equal(Array.isArray(payload.media), true)
  assert.equal(payload.media.length, 1)
  const snap = await router.autoBackup.createSnapshot({ trigger: 'manual', tier: 'manual', force: true })
  const exported = await router.autoBackup.readSnapshotExport(String(snap.snapshotId))
  assert.ok(exported.bytes && exported.bytes.byteLength > 0)
  const db2 = new NodeSqliteExecutor()
  const fs2 = new MemoryFileStore()
  await runMigrations(db2)
  const router2 = new LocalBackendRouter(db2, fs2, undefined, undefined, new MemorySnapshotStorage())
  await router2.importHotSnapshot(exported.bytes, 'replace')
  const restoredMedia = await db2.query('SELECT * FROM media')
  assert.equal(restoredMedia.length, 1)
  assert.equal(restoredMedia[0].filename, 'diagram.png')

  // 3. PC->Android backup restore: manifest.json original_html pointing to source/<custom>.html preserves hasOriginalHtml
  const pcRichHtml = '<!DOCTYPE html><html><head><style>.box{color:red}</style></head><body><svg width="80" height="40"><rect/></svg><p>PC原版富HTML</p></body></html>'
  const pcZip = zipSync({
    'backup.json': strToU8(
      JSON.stringify({
        sources: [{ id: 'pc-rich', name: 'PC富HTML源', homepage: '', description: '', kind: 'file', crawlPattern: '', enabled: true }],
        importedPages: [
          {
            source_id: 'pc-rich',
            id: 'pg-hash-1',
            parent_id: null,
            title: '富页面',
            slug: 'rich',
            page_type: 'article',
            original_url: 'file:///custom-name.html',
            local_path: 'pages/pg-hash-1.html',
            catalog_order: 0,
            updated_at: '2026-12-28T00:00:00Z',
          },
        ],
      }),
    ),
    'content/pc-rich/manifest.json': strToU8(
      JSON.stringify({
        sourceId: 'pc-rich',
        pages: [{ id: 'pg-hash-1', title: '富页面', local_path: 'pages/pg-hash-1.html', original_html: 'source/custom-name.html' }],
      }),
    ),
    'content/pc-rich/pages/pg-hash-1.html': strToU8('<p>精简正文</p>'),
    'content/pc-rich/source/custom-name.html': strToU8(pcRichHtml),
  })
  await router2.importZip(pcZip, 'pc-backup.zip')
  const listedPc = await router2.handle('/api/library/pc-rich/chapters', 'GET')
  assert.equal(listedPc.pages[0].hasOriginalHtml, true, 'PC->Android restore must detect original_html from manifest.json')
  const origServed = await router2.handle('/api/library/pc-rich/chapters/pg-hash-1/original-html', 'GET')
  assert.match(origServed, /PC原版富HTML/)

  router.autoBackup.stop()
  router2.autoBackup.stop()
})

test('source kinds: Android ZIP round-trip, upload-origin parity, and legacy file promotion', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  // 1. Export & re-import ZIP preserves source_kind ('paper') and sets sourceOrigin='upload'
  await router.handle('/api/sources', 'POST', {
    source: { id: 'paper-1', name: '论文集', homepage: '', description: 'desc', kind: 'paper', crawlPattern: '', enabled: true },
  })
  await router.handle('/api/library/paper-1/chapters', 'POST', { title: '摘要', body: '<p>正文</p>' })
  const exportedZip = await router.exportPayload('/api/sources/paper-1/export?format=zip')
  const db2 = new NodeSqliteExecutor()
  const fs2 = new MemoryFileStore()
  await runMigrations(db2)
  const router2 = new LocalBackendRouter(db2, fs2)
  const importedZip = await router2.importLocalFile(exportedZip.bytes, 'paper-1.zip')
  assert.equal(importedZip.sourceId, 'paper-1')
  const list2 = await router2.handle('/api/sources', 'GET')
  const importedSrc = list2.find(s => s.id === 'paper-1')
  assert.equal(importedSrc.kind, 'paper')
  assert.equal(importedSrc.sourceOrigin, 'upload')

  // Customizing kind on phone and re-importing same ZIP preserves phone's customized kind
  await router2.handle('/api/sources/paper-1', 'PUT', {
    source: { ...importedSrc, kind: 'docs' },
  })
  await router2.importLocalFile(exportedZip.bytes, 'paper-1.zip')
  const list2After = await router2.handle('/api/sources', 'GET')
  assert.equal(list2After.find(s => s.id === 'paper-1').kind, 'docs')
  assert.equal(list2After.find(s => s.id === 'paper-1').sourceOrigin, 'upload')

  // Frontmatter source_kind: "file" is ignored and falls back to 'notes'
  const fileKindZip = zipSync({
    'README.md': strToU8('# 旧包\n\n## 目录\n\n- [一](01.md)\n'),
    '01.md': strToU8('---\ntitle: "一"\nsource_kind: "file"\n---\n\n正文\n'),
  })
  const impFileKind = await router2.importLocalFile(fileKindZip, 'legacy-pkg.zip')
  const srcFileKind = (await router2.handle('/api/sources', 'GET')).find(s => s.id === impFileKind.sourceId)
  assert.equal(srcFileKind.kind, 'notes')
  assert.equal(srcFileKind.sourceOrigin, 'upload')

  // Chapter 1 source_kind: "file" must not shadow Chapter 2 valid "paper"
  const mixedKindZip = zipSync({
    'README.md': strToU8('# 混合包\n\n## 目录\n\n- [一](01.md)\n- [二](02.md)\n'),
    '01.md': strToU8('---\ntitle: "一"\nsource_kind: "file"\n---\n\n正文1\n'),
    '02.md': strToU8('---\ntitle: "二"\nsource_kind: "paper"\n---\n\n正文2\n'),
  })
  const impMixedKind = await router2.importLocalFile(mixedKindZip, 'mixed-pkg.zip')
  const srcMixedKind = (await router2.handle('/api/sources', 'GET')).find(s => s.id === impMixedKind.sourceId)
  assert.equal(srcMixedKind.kind, 'paper')
  assert.equal(srcMixedKind.sourceOrigin, 'upload')

  // 2. Local file import infers semantic kind ('docs' for .md) + sourceOrigin='upload'
  const mdRes = await router.importLocalFile(strToU8('# 指南\n\n正文'), 'guide.md')
  const mdSrc = (await router.handle('/api/sources', 'GET')).find(s => s.id === mdRes.sourceId)
  assert.equal(mdSrc.kind, 'docs')
  assert.equal(mdSrc.sourceOrigin, 'upload')

  // 3. New manual notes source has sourceOrigin='' and is rejected by replaceSourceId
  await router.handle('/api/sources', 'POST', {
    source: { id: 'manual-notes', name: '手写笔记', homepage: '', description: '', kind: 'notes', crawlPattern: '', enabled: true },
  })
  const manualSrc = (await router.handle('/api/sources', 'GET')).find(s => s.id === 'manual-notes')
  assert.equal(manualSrc.sourceOrigin, '')
  await assert.rejects(
    () => router.importLocalFile(strToU8('# 覆盖'), 'overwrite.md', { replaceSourceId: 'manual-notes' }),
    /仅本地文件导入/,
  )

  // 4. Legacy Android EPUB/PDF (kind='book', homepage='', no sourceOrigin) stays replaceable & promotes
  const legacyPayload = JSON.stringify({
    id: 'legacy-android-epub',
    name: '旧电子书',
    homepage: '',
    description: '',
    kind: 'book',
    crawlPattern: '',
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  })
  await db.run(
    'INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
    ['legacy-android-epub', legacyPayload, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
  )
  await router.importLocalFile(strToU8('# 新版电子书'), 'book-v2.md', { replaceSourceId: 'legacy-android-epub' })
  const promotedLegacy = (await router.handle('/api/sources', 'GET')).find(s => s.id === 'legacy-android-epub')
  assert.equal(promotedLegacy.kind, 'book')
  assert.equal(promotedLegacy.sourceOrigin, 'upload')

  // 5. Editing legacy kind='file' to kind='paper' promotes sourceOrigin='upload'
  await db.run(
    'INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
    [
      'legacy-file-android',
      JSON.stringify({ id: 'legacy-file-android', name: '旧文件', homepage: '', description: '', kind: 'file', crawlPattern: '', enabled: true }),
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z',
    ],
  )
  await router.handle('/api/sources/legacy-file-android', 'PUT', {
    source: { id: 'legacy-file-android', name: '旧文件', homepage: '', description: '', kind: 'paper', crawlPattern: '', enabled: true },
  })
  const promotedFile = (await router.handle('/api/sources', 'GET')).find(s => s.id === 'legacy-file-android')
  assert.equal(promotedFile.kind, 'paper')
  assert.equal(promotedFile.sourceOrigin, 'upload')

  // 6. Frontmatter escaping/unescaping prevents newline injection and preserves backslashes/quotes
  await router.handle('/api/sources', 'POST', {
    source: {
      id: 'tricky-kind-android',
      name: '特殊类型',
      homepage: '',
      description: '',
      kind: 'lab\\notes "v1"\nsource_id: hijacked',
      crawlPattern: '',
      enabled: true,
    },
  })
  await router.handle('/api/library/tricky-kind-android/chapters', 'POST', { title: '章一', body: '<p>正文</p>' })
  const trickyZip = await router.exportPayload('/api/sources/tricky-kind-android/export?format=zip')
  const db3 = new NodeSqliteExecutor()
  const fs3 = new MemoryFileStore()
  await runMigrations(db3)
  const router3 = new LocalBackendRouter(db3, fs3)
  const impTricky = await router3.importLocalFile(trickyZip.bytes, 'tricky.zip')
  assert.equal(impTricky.sourceId, 'tricky-kind-android')
  const trickySrc = (await router3.handle('/api/sources', 'GET')).find(s => s.id === 'tricky-kind-android')
  assert.equal(trickySrc.kind, 'lab\\notes "v1" source_id: hijacked')
})

test('LAN one-click full sync restores 14 tables, streams paginated media, and rebuilds FTS5 search', async () => {
  const http = await import('node:http')
  const crypto = await import('node:crypto')
  const { runFullLanSync } = await import('../src/lib/lanTransfer.ts')
  const { MemorySnapshotStorage } = await import('../src/lib/backend/localAutoBackup.ts')

  // Prepare a PC-like v3 hot snapshot containing a disk-based imported_pages source + rich notes + plan + review_schedules.source_id
  const diskHtml = '<article><h1>深度学习矩阵求导</h1><p>雅可比矩阵与反向传播核心公式推导</p></article>'
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const srcHtml = '<html><body>Original Rich HTML</body></html>'
  const mediaFiles = {
    'd2l-zh/pages/ch1.html': Buffer.from(diskHtml, 'utf-8'),
    'd2l-zh/assets/fig1.png': imgBytes,
    'd2l-zh/source/original.html': Buffer.from(srcHtml, 'utf-8'),
  }
  const manifestList = Object.entries(mediaFiles).map(([relPath, buf]) => ({
    relPath,
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    contentType: relPath.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8',
  }))

  const backupPayload = {
    formatVersion: 3,
    exportedAt: '2026-12-30T00:00:00Z',
    sourceGroups: [{ id: 'grp-ai', name: 'AI 经典', sortOrder: 1, createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' }],
    sources: [{
      id: 'd2l-zh',
      name: '动手学深度学习',
      homepage: 'https://zh.d2l.ai',
      description: 'D2L',
      kind: 'book',
      groupId: 'grp-ai',
      pinned: true,
      pinnedAt: '2026-12-29T00:00:00Z',
      enabled: true,
      createdAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-29T00:00:00Z',
    }],
    archivedSources: [],
    importedPages: [{
      source_id: 'd2l-zh',
      id: 'ch1',
      parent_id: null,
      title: '矩阵求导',
      slug: 'ch1',
      page_type: 'article',
      original_url: '',
      local_path: 'pages/ch1.html',
      catalog_order: 0,
      updated_at: '2026-12-29T00:00:00Z',
    }],
    importedAssets: [],
    chapterEdits: [],
    chapterEditHistory: [{
      source_id: 'd2l-zh',
      page_id: 'ch1',
      title: '矩阵求导',
      body: diskHtml,
      origin: 'manual',
      revision: 2,
      char_count: diskHtml.length,
      created_at: '2026-12-29T01:00:00Z',
    }],
    chapterOrders: [{ source_id: 'd2l-zh', descending: 1 }],
    readingStates: [{
      source_id: 'd2l-zh',
      page_id: 'ch1',
      note: '重点章节',
      progress: 75,
      bookmarked: 1,
      review_flag: 1,
      plan_json: JSON.stringify([{ id: 'p1', title: '推导雅可比矩阵', done: true, priority: 'core' }]),
      updated_at: '2026-12-29T01:00:00Z',
    }],
    notes: [{
      id: 'note-d2l-1',
      source_id: 'd2l-zh',
      page_id: 'ch1',
      page_title: '矩阵求导',
      quote: '雅可比矩阵',
      content: '核心概念批注',
      anchor: JSON.stringify({ exact: '雅可比矩阵', start: 0, end: 5 }),
      color: 'rose',
      style: 'wavy',
      tags: ['精读', '公式'],
      cloze: 1,
      created_at: '2026-12-29T01:00:00Z',
      updated_at: '2026-12-29T01:00:00Z',
    }],
    media: [],
    vocabulary: [],
    reviewSchedules: [{
      item_type: 'cloze',
      item_id: 'note-d2l-1',
      source_id: 'd2l-zh',
      interval_days: 3,
      ease_factor: 2.5,
      reps: 1,
      lapses: 0,
      due_at: '2026-12-31T00:00:00Z',
      last_reviewed_at: '2026-12-29T01:00:00Z',
      last_rating: 'good',
      updated_at: '2026-12-29T01:00:00Z',
    }],
    chapterSubtitles: [],
  }
  const backupBytes = strToU8(JSON.stringify(backupPayload))
  const backupSha = crypto.createHash('sha256').update(backupBytes).digest('hex')
  const snapManifest = {
    schemaVersion: 1,
    backupFormatVersion: 3,
    snapshotId: '20261230-000000-manual-abcd',
    createdAt: '2026-12-30T00:00:00Z',
    tier: 'manual',
    trigger: 'lan-sync',
    device: { platform: 'pc-darwin', hostname: 'mac', appVersion: '1.0.0', libraryId: 'pc-lib' },
    counts: { sources: 1, archivedSources: 0, chapters: 1, notes: 1, readingStates: 1, vocabulary: 0, reviewSchedules: 1 },
    payload: { file: 'backup.json', rawBytes: backupBytes.byteLength, sha256: backupSha },
  }
  const hotSnapZip = zipSync({
    'backup.json': backupBytes,
    'manifest.json': strToU8(JSON.stringify(snapManifest)),
  })

  const pairCode = '246810'
  let manifestPageCalls = 0
  const server = http.createServer((req, res) => {
    if (req.headers['x-pair-code'] !== pairCode) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/lan/hot-snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      res.end(Buffer.from(hotSnapZip))
      return
    }
    if (url.pathname === '/lan/media-manifest') {
      manifestPageCalls++
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Math.min(2, Number(url.searchParams.get('limit') || 2))
      const slice = manifestList.slice(offset, offset + limit)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        sourceId: null,
        totalFiles: manifestList.length,
        totalBytes: manifestList.reduce((s, f) => s + f.size, 0),
        offset,
        limit,
        hasMore: offset + slice.length < manifestList.length,
        files: slice,
      }))
      return
    }
    if (url.pathname === '/lan/media-file') {
      const rel = url.searchParams.get('path') || ''
      const buf = mediaFiles[rel]
      if (!buf) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) })
      res.end(buf)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const db = new NodeSqliteExecutor()
    const fs = new MemoryFileStore()
    await runMigrations(db)
    const storage = new MemorySnapshotStorage()
    const router = new LocalBackendRouter(db, fs, undefined, storage)

    const stages = []
    const res = await runFullLanSync(`http://127.0.0.1:${port}`, pairCode, {
      mode: 'replace',
      router,
      onProgress: ev => stages.push(ev.stage),
    })
    assert.equal(res.cancelled, false)
    assert.ok(res.preRestoreSnapshotId, 'must auto-create pre-restore safety snapshot')
    assert.equal(res.media.downloadedFiles, 3)
    assert.equal(manifestPageCalls >= 2, true, 'must paginate media manifest')
    assert.deepEqual(res.reindexedSources, ['d2l-zh'])
    assert.ok(stages.includes('hot-snapshot') && stages.includes('reindex') && stages.includes('done'))

    // Verify lossless DB restoration
    const noteRows = await db.query('SELECT * FROM notes WHERE id = ?', ['note-d2l-1'])
    assert.equal(noteRows.length, 1)
    assert.equal(noteRows[0].color, 'rose')
    assert.equal(noteRows[0].style, 'wavy')
    assert.equal(noteRows[0].cloze, 1)
    assert.match(noteRows[0].anchor_json, /雅可比矩阵/)
    assert.match(noteRows[0].tags_json, /精读/)

    const stateRows = await db.query('SELECT * FROM reading_states WHERE source_id = ? AND page_id = ?', ['d2l-zh', 'ch1'])
    assert.equal(stateRows[0].bookmarked, 1)
    assert.equal(stateRows[0].review_flag, 1)
    assert.match(stateRows[0].plan_json, /推导雅可比矩阵/)

    const rsRows = await db.query('SELECT * FROM review_schedules WHERE item_id = ?', ['note-d2l-1'])
    assert.equal(rsRows[0].source_id, 'd2l-zh')

    // Verify disk HTML + assets + source/*.html landed and FTS5 search immediately finds disk chapter text!
    assert.equal(await fs.readText('d2l-zh/source/original.html'), srcHtml)
    const searchRes = await router.handle('/api/search?q=' + encodeURIComponent('雅可比矩阵'), 'GET')
    assert.ok(searchRes.items.some(hit => hit.sourceId === 'd2l-zh' && hit.docType === 'chapter'), 'FTS5 must index newly synced disk HTML')
  } finally {
    server.close()
  }
})

test('Single-source ZIP restores source_meta.json losslessly, updates in place on LAN, parses legacy plan, and filters source/*.html', async () => {
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const router = new LocalBackendRouter(db, fs)

  const sourceMeta = {
    formatVersion: 1,
    sourceId: 'pix-arch',
    source: { id: 'pix-arch', name: '精修架构', homepage: '', description: 'v1', kind: 'notes', pinned: true },
    sourceGroup: { id: 'grp-1', name: '核心技术', sortOrder: 1 },
    chapterOrder: { source_id: 'pix-arch', descending: 1 },
    chapterEditHistory: [{
      source_id: 'pix-arch',
      page_id: 'p1',
      title: '总览',
      body: '<p>旧版本</p>',
      origin: 'manual',
      revision: 1,
      char_count: 10,
      created_at: '2026-12-28T00:00:00Z',
    }],
    readingStates: [{
      source_id: 'pix-arch',
      page_id: 'p1',
      note: '精读笔记',
      progress: 60,
      bookmarked: 1,
      review_flag: 1,
      plan_json: JSON.stringify([{ id: 'pl-1', title: '梳理渲染管线', done: true, priority: 'core' }]),
    }],
    notes: [{
      id: 'n-precise-1',
      source_id: 'pix-arch',
      page_id: 'p1',
      page_title: '总览',
      quote: '显存池化',
      content: '带精确锚点',
      anchor: JSON.stringify({ exact: '显存池化', start: 0, end: 4 }),
      color: 'sky',
      style: 'underline',
      tags: ['便利贴', '性能'],
      cloze: 1,
    }],
  }

  const zip1 = zipSync({
    'README.md': strToU8('# 精修架构\n\n## 目录\n\n- [总览](01-overview.md)\n'),
    '01-overview.md': strToU8('---\ntitle: "总览"\nsource_id: "pix-arch"\npage_id: "p1"\n---\n\n# 总览\n\n显存池化设计方案'),
    'source_meta.json': strToU8(JSON.stringify(sourceMeta)),
    'source/original.html': strToU8('<html><body>Rich Original</body></html>'),
    'source/evil.js': strToU8('alert(1)'),
    'source/bad.xhtml': strToU8('<html/>'),
    'source/nested/sub.html': strToU8('<p>nested</p>'),
  })

  const first = await router.importZip(zip1, 'pix-arch.zip', true)
  assert.equal(first.sourceId, 'pix-arch')
  assert.equal(await fs.readText('pix-arch/source/original.html'), '<html><body>Rich Original</body></html>')
  assert.equal(await fs.exists('pix-arch/source/evil.js'), false)
  assert.equal(await fs.exists('pix-arch/source/bad.xhtml'), false)
  assert.equal(await fs.exists('pix-arch/source/nested/sub.html'), false)

  const notes1 = await db.query('SELECT * FROM notes WHERE id = ?', ['n-precise-1'])
  assert.equal(notes1[0].color, 'sky')
  assert.equal(notes1[0].style, 'underline')
  assert.equal(notes1[0].cloze, 1)
  assert.match(notes1[0].anchor_json, /显存池化/)
  assert.match(notes1[0].tags_json, /性能/)

  const states1 = await db.query('SELECT * FROM reading_states WHERE source_id = ? AND page_id = ?', ['pix-arch', 'p1'])
  assert.equal(states1[0].bookmarked, 1)
  assert.equal(states1[0].review_flag, 1)
  assert.match(states1[0].plan_json, /梳理渲染管线/)

  const hist1 = await db.query('SELECT * FROM chapter_edit_history WHERE source_id = ?', ['pix-arch'])
  assert.equal(hist1.length, 1)

  // Re-pull updated version via LAN (default conflictMode='update'): MUST update in place without creating a duplicate copy!
  const zip2 = zipSync({
    'README.md': strToU8('# 精修架构\n\n## 目录\n\n- [总览](01-overview.md)\n'),
    '01-overview.md': strToU8('---\ntitle: "总览"\nsource_id: "pix-arch"\npage_id: "p1"\n---\n\n# 总览\n\n全新零拷贝渲染管线'),
    'source_meta.json': strToU8(JSON.stringify(sourceMeta)),
  })
  const second = await router.importZip(zip2, 'pix-arch-v2.zip', true)
  assert.equal(second.sourceId, 'pix-arch')
  assert.equal((await db.query('SELECT id FROM sources')).length, 1, 'must not create duplicate copy on default LAN update')
  const searchUpdated = await router.handle('/api/search?q=' + encodeURIComponent('零拷贝渲染管线'), 'GET')
  assert.ok(searchUpdated.items.some(hit => hit.sourceId === 'pix-arch'), 'FTS5 must be rebuilt after in-place LAN update')

  // Legacy ZIP without source_meta.json must still parse `## 学习计划` instead of hardcoding '[]'
  const legacyMd = [
    '---',
    'title: "旧版章节"',
    'source_id: "legacy-plan-src"',
    'page_id: "lp1"',
    'progress: 50%',
    '---',
    '',
    '# 旧版章节',
    '',
    '正文段落',
    '',
    '---',
    '',
    '## 学习计划',
    '',
    '- [x] [核心] 完成核心公式推导 _(完成于 2026-12-28 14:20)_',
    '  > 注意边界条件',
    '  - 参考链接：[论文原文](https://example.com/paper)',
    '- [ ] [了解] 阅读附录实现',
  ].join('\n')
  const legacyZip = zipSync({
    'README.md': strToU8('# 旧版资料\n\n## 目录\n\n- [旧版章节](01.md)\n'),
    '01.md': strToU8(legacyMd),
  })
  await router.importZip(legacyZip, 'legacy.zip', false)
  const legacyStates = await db.query('SELECT plan_json FROM reading_states WHERE source_id = ? AND page_id = ?', ['legacy-plan-src', 'lp1'])
  const parsedPlan = JSON.parse(legacyStates[0].plan_json)
  assert.equal(parsedPlan.length, 2)
  assert.equal(parsedPlan[0].done, true)
  assert.equal(parsedPlan[0].priority, 'core')
  assert.equal(parsedPlan[0].title, '完成核心公式推导')
  assert.equal(parsedPlan[0].note, '注意边界条件')
  assert.equal(parsedPlan[0].evidence[0].url, 'https://example.com/paper')
  assert.equal(parsedPlan[1].done, false)
  assert.equal(parsedPlan[1].priority, 'optional')
})

test('Large single-source LAN pull uses zero-OOM /meta + streaming media channel without touching /zip', async () => {
  const http = await import('node:http')
  const crypto = await import('node:crypto')
  const { pullSourceFromLanDesktop } = await import('../src/lib/lanTransfer.ts')

  const pageHtml = '<article><h1>Linux 内核调度器</h1><p>CFS 红黑树完全公平调度实现细节</p></article>'
  const pageBuf = Buffer.from(pageHtml, 'utf-8')
  const pairCode = '135791'
  let zipCalled = false
  let metaCalled = false

  const server = http.createServer((req, res) => {
    if (req.headers['x-pair-code'] !== pairCode) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/lan/sources/linux-big/zip') {
      zipCalled = true
      res.writeHead(500)
      res.end()
      return
    }
    if (url.pathname === '/lan/sources/linux-big/meta') {
      metaCalled = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        formatVersion: 1,
        sourceId: 'linux-big',
        source: { id: 'linux-big', name: 'Linux 内核（383MB）', homepage: '', description: '大源', kind: 'book', enabled: true },
        importedPages: [{
          source_id: 'linux-big',
          id: 'cfs',
          parent_id: null,
          title: 'Linux 内核调度器',
          slug: 'cfs',
          page_type: 'article',
          original_url: '',
          local_path: 'pages/cfs.html',
          catalog_order: 0,
        }],
        chapterEdits: [],
        chapterEditHistory: [],
        readingStates: [],
        notes: [],
        chapterSubtitles: [],
        estimatedBytes: 383 * 1024 * 1024,
      }))
      return
    }
    if (url.pathname === '/lan/media-manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        sourceId: 'linux-big',
        totalFiles: 1,
        totalBytes: pageBuf.length,
        offset: 0,
        limit: 2000,
        hasMore: false,
        files: [{
          relPath: 'linux-big/pages/cfs.html',
          size: pageBuf.length,
          sha256: crypto.createHash('sha256').update(pageBuf).digest('hex'),
          contentType: 'text/html; charset=utf-8',
        }],
      }))
      return
    }
    if (url.pathname === '/lan/media-file' && url.searchParams.get('path') === 'linux-big/pages/cfs.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(pageBuf.length) })
      res.end(pageBuf)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const db = new NodeSqliteExecutor()
    const fs = new MemoryFileStore()
    await runMigrations(db)
    const router = new LocalBackendRouter(db, fs)

    const summary = await pullSourceFromLanDesktop(
      `http://127.0.0.1:${port}`,
      pairCode,
      'linux-big',
      'Linux 内核',
      undefined,
      { estimatedBytes: 383 * 1024 * 1024, supportsSingleSourceMeta: true, router },
    )
    assert.equal(metaCalled, true)
    assert.equal(zipCalled, false, 'large single source must NEVER hit /zip base64 path')
    assert.equal(summary.format, 'single-source-meta')
    assert.equal(summary.sourceId, 'linux-big')
    assert.equal(summary.assetsImported, 1)
    assert.equal(await fs.readText('linux-big/pages/cfs.html'), pageHtml)
    const searchRes = await router.handle('/api/search?q=' + encodeURIComponent('完全公平调度'), 'GET')
    assert.ok(searchRes.items.some(hit => hit.sourceId === 'linux-big'))
  } finally {
    server.close()
  }
})

test('SQLite v4 migration adds & backfills review_schedules.source_id and backup ZIP maps d2l -> d2l-zh', async () => {
  const { MIGRATIONS } = await import('../src/lib/backend/migrations.ts')
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()

  // Simulate upgrading an existing v3 database
  await runMigrations(db, MIGRATIONS.filter(m => m.version <= 3))
  await db.run(
    `INSERT INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
     VALUES('n1', 'book-a', 'p1', '章一', 'q', 'c', NULL, 'amber', 'highlight', '[]', 1, '2026-12-29T00:00:00Z', '2026-12-29T00:00:00Z')`,
  )
  await db.run(
    `INSERT INTO review_schedules(item_type, item_id, interval_days, ease_factor, reps, lapses, due_at, updated_at)
     VALUES('chapter', 'book-a:p1', 1, 2.5, 1, 0, '2026-12-30T00:00:00Z', '2026-12-29T00:00:00Z')`,
  )
  await db.run(
    `INSERT INTO review_schedules(item_type, item_id, interval_days, ease_factor, reps, lapses, due_at, updated_at)
     VALUES('cloze', 'n1', 2, 2.5, 1, 0, '2026-12-30T00:00:00Z', '2026-12-29T00:00:00Z')`,
  )

  const migRes = await runMigrations(db)
  assert.deepEqual(migRes.appliedVersions, [4])
  const rows = await db.query('SELECT item_type, item_id, source_id FROM review_schedules ORDER BY item_type')
  assert.equal(rows.find(r => r.item_type === 'chapter').source_id, 'book-a')
  assert.equal(rows.find(r => r.item_type === 'cloze').source_id, 'book-a')

  // Backup ZIP with historical folder `content/d2l/...` for `sourceId = "d2l-zh"`
  const router = new LocalBackendRouter(db, fs)
  const backupJson = {
    formatVersion: 3,
    sources: [{ id: 'd2l-zh', name: '动手学深度学习', homepage: '', description: '', kind: 'book', enabled: true }],
    importedPages: [{ source_id: 'd2l-zh', id: 'ch1', title: '第一章', local_path: 'pages/ch1.html', catalog_order: 0 }],
    reviewSchedules: [{
      item_type: 'chapter',
      item_id: 'd2l-zh:ch1',
      source_id: 'd2l-zh',
      interval_days: 5,
      ease_factor: 2.5,
      reps: 2,
      lapses: 0,
      due_at: '2026-12-31T00:00:00Z',
      updated_at: '2026-12-29T00:00:00Z',
    }],
  }
  const backupZip = zipSync({
    'backup.json': strToU8(JSON.stringify(backupJson)),
    'content/d2l/pages/ch1.html': strToU8('<article><h1>D2L 历史目录映射测试</h1></article>'),
    'content/d2l/assets/fig.png': strToU8('PNGDATA'),
  })
  const imported = await router.importZip(backupZip, 'd2l-backup.zip')
  assert.equal(imported.format, 'backup-zip')
  assert.equal(await fs.readText('d2l-zh/pages/ch1.html'), '<article><h1>D2L 历史目录映射测试</h1></article>')
  assert.equal(await fs.exists('d2l-zh/assets/fig.png'), true)
  const d2lSched = await db.query('SELECT source_id FROM review_schedules WHERE item_id = ?', ['d2l-zh:ch1'])
  assert.equal(d2lSched[0].source_id, 'd2l-zh')
})

test('Review C-1: manifest-only source (empty importedPages in hot-snapshot) mirrors manifest.json into imported_pages and FTS5', async () => {
  const http = await import('node:http')
  const crypto = await import('node:crypto')
  const { runFullLanSync } = await import('../src/lib/lanTransfer.ts')
  const { MemorySnapshotStorage } = await import('../src/lib/backend/localAutoBackup.ts')

  const ch1Html = '<article><h1>动手学深度学习</h1><p>随机梯度下降与反向传播推导</p></article>'
  const ch2Html = '<article><h1>卷积神经网络</h1><p>二维互相关运算与填充步幅</p></article>'
  const manifestJson = JSON.stringify({
    sourceId: 'd2l-zh',
    pages: [
      { id: 'ch1', title: '第一章 梯度下降', localPath: 'pages/ch1.html', order: 0 },
      { id: 'ch2', title: '第二章 卷积网络', localPath: 'pages/ch2.html', order: 1 },
    ],
  })
  const mediaFiles = {
    'd2l-zh/manifest.json': Buffer.from(manifestJson, 'utf-8'),
    'd2l-zh/pages/ch1.html': Buffer.from(ch1Html, 'utf-8'),
    'd2l-zh/pages/ch2.html': Buffer.from(ch2Html, 'utf-8'),
  }
  const manifestList = Object.entries(mediaFiles).map(([relPath, buf]) => ({
    relPath,
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    contentType: relPath.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8',
  }))

  // Realistic PC hot-snapshot: d2l-zh has ZERO rows in importedPages!
  const backupPayload = {
    formatVersion: 3,
    exportedAt: '2026-12-30T00:00:00Z',
    sourceGroups: [],
    sources: [{
      id: 'd2l-zh',
      name: '动手学深度学习',
      homepage: 'https://zh.d2l.ai',
      description: 'D2L',
      kind: 'book',
      enabled: true,
      createdAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-29T00:00:00Z',
    }],
    archivedSources: [],
    importedPages: [],
    importedAssets: [],
    chapterEdits: [],
    chapterEditHistory: [],
    chapterOrders: [],
    readingStates: [],
    notes: [],
    media: [],
    vocabulary: [],
    reviewSchedules: [],
    chapterSubtitles: [],
  }
  const backupBytes = strToU8(JSON.stringify(backupPayload))
  const snapManifest = {
    schemaVersion: 1,
    backupFormatVersion: 3,
    snapshotId: '20261230-010000-manual-c1test',
    createdAt: '2026-12-30T01:00:00Z',
    tier: 'manual',
    trigger: 'lan-sync',
    device: { platform: 'pc-darwin', hostname: 'mac', appVersion: '1.0.0', libraryId: 'pc-lib' },
    counts: { sources: 1, archivedSources: 0, chapters: 0, notes: 0, readingStates: 0, vocabulary: 0, reviewSchedules: 0 },
    payload: { file: 'backup.json', rawBytes: backupBytes.byteLength, sha256: crypto.createHash('sha256').update(backupBytes).digest('hex') },
  }
  const hotSnapZip = zipSync({
    'backup.json': backupBytes,
    'manifest.json': strToU8(JSON.stringify(snapManifest)),
  })

  const pairCode = '778899'
  const server = http.createServer((req, res) => {
    if (req.headers['x-pair-code'] !== pairCode) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/lan/hot-snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      res.end(Buffer.from(hotSnapZip))
      return
    }
    if (url.pathname === '/lan/media-manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        sourceId: null,
        totalFiles: manifestList.length,
        totalBytes: manifestList.reduce((s, f) => s + f.size, 0),
        offset: 0,
        limit: 2000,
        hasMore: false,
        files: manifestList,
      }))
      return
    }
    if (url.pathname === '/lan/media-file') {
      const buf = mediaFiles[url.searchParams.get('path') || '']
      if (!buf) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) })
      res.end(buf)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const db = new NodeSqliteExecutor()
    const fs = new MemoryFileStore()
    await runMigrations(db)
    const router = new LocalBackendRouter(db, fs, undefined, new MemorySnapshotStorage())

    await runFullLanSync(`http://127.0.0.1:${port}`, pairCode, { mode: 'replace', router })

    // Chapters must be mirrored from d2l-zh/manifest.json into imported_pages!
    const listed = await router.handle('/api/library/d2l-zh/chapters', 'GET')
    assert.equal(listed.pages.length, 2)
    assert.deepEqual(listed.pages.map(p => p.id), ['ch1', 'ch2'])

    // FTS5 search must hit text from the manifest-backed disk chapters!
    const searchRes = await router.handle('/api/search?q=' + encodeURIComponent('二维互相关运算'), 'GET')
    assert.ok(searchRes.items.some(hit => hit.sourceId === 'd2l-zh' && hit.pageId === 'ch2'))
    router.autoBackup.stop()
  } finally {
    server.close()
  }
})

test('Review H-1: validateLanMediaRelPath blocks malicious source/, versions/, traversal, and cross-source paths', async () => {
  const { validateLanMediaRelPath, syncMissingLanMedia } = await import('../src/lib/lanTransfer.ts')

  // Valid paths
  assert.equal(validateLanMediaRelPath('pixcake/pages/ch1.html'), null)
  assert.equal(validateLanMediaRelPath('pixcake/source/original.html', 'pixcake'), null)
  assert.equal(validateLanMediaRelPath('pixcake/source/legacy.htm', 'pixcake'), null)
  assert.equal(validateLanMediaRelPath('_media/shared.png'), null)

  // Malicious paths MUST be rejected
  for (const bad of [
    'pixcake/source/evil.js',
    'pixcake/source/bad.xhtml',
    'pixcake/source/nested/sub.html',
    'pixcake/source/.hidden.html',
    'pixcake/versions/v1/old.html',
    'pixcake/../other/pages/a.html',
    'pixcake//pages/a.html',
    'pixcake\\pages\\a.html',
    'pixcake/pages/.DS_Store',
    'pixcake/pages/file.tmp',
    'pixcake/pages/a\x00.html',
  ]) {
    assert.notEqual(validateLanMediaRelPath(bad), null, `expected rejection for ${bad}`)
  }
  // Cross-source isolation in single-source mode
  assert.notEqual(validateLanMediaRelPath('other-source/pages/ch1.html', 'pixcake'), null)

  // syncMissingLanMedia refuses to write malicious files even when passed directly
  const fs = new MemoryFileStore()
  const syncRes = await syncMissingLanMedia('http://127.0.0.1:1', '123456', {
    sourceId: 'pixcake',
    fileStore: fs,
    files: [
      { relPath: 'pixcake/source/evil.js', size: 8, sha256: '', contentType: 'application/javascript' },
      { relPath: 'other-source/pages/ch1.html', size: 8, sha256: '', contentType: 'text/html' },
      { relPath: 'pixcake/versions/v1/old.html', size: 8, sha256: '', contentType: 'text/html' },
    ],
  })
  assert.equal(syncRes.downloadedFiles, 0)
  assert.equal(syncRes.failedFiles.length, 3)
  assert.equal(await fs.exists('pixcake/source/evil.js'), false)
  assert.equal(await fs.exists('other-source/pages/ch1.html'), false)
})

test('Review H-2, H-3, H-4: importSingleSourceMeta & importChapters preserve local state, clean orphan subtitles, keep lan_pull history, and prevent cross-source note hijacking', async () => {
  const { MemorySnapshotStorage } = await import('../src/lib/backend/localAutoBackup.ts')
  const db = new NodeSqliteExecutor()
  const fs = new MemoryFileStore()
  await runMigrations(db)
  const storage = new MemorySnapshotStorage()
  const router = new LocalBackendRouter(db, fs, undefined, storage)

  // Seed another source 'victim-src' with a note whose ID will be targeted by collision attack
  await router.handle('/api/sources', 'POST', {
    source: { id: 'victim-src', name: '受害源', homepage: '', description: '', kind: 'notes', enabled: true },
  })
  await db.run(
    `INSERT INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
     VALUES('shared-note-id', 'victim-src', 'vp1', '受害章', '原引用', '受害源珍贵笔记', NULL, 'amber', 'highlight', '[]', 0, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')`,
  )

  // Seed target source 'book-a' with higher local progress, local note, local plan, pinned=1, local chapter_edit, and an orphan subtitle
  await db.run(
    `INSERT INTO sources(id, payload, archived, pinned, pinned_at, created_at, updated_at)
     VALUES('book-a', ?, 0, 1, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')`,
    [JSON.stringify({ id: 'book-a', name: 'Book A', homepage: '', description: '', kind: 'notes', enabled: true })],
  )
  await db.run(
    `INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
     VALUES('book-a', 'p1', '手机本地精读笔记', 90, 1, 1, ?, '2026-12-29T10:00:00Z')`,
    [JSON.stringify([{ id: 'local-pl', title: '手机本地计划', done: false, priority: 'core' }])],
  )
  await db.run(
    `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, revision)
     VALUES('book-a', 'p1', '本地标题', NULL, '<p>手机本地修改的正文</p>', 0, 2)`,
  )
  await db.run(
    `INSERT INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
     VALUES('book-a', 'p1', 'assets/old-orphan.vtt', '旧字幕', 'zh', '[]', '2026-12-28T00:00:00Z')`,
  )

  // H-2 + H-3: Pull /meta with lower progress (20), empty note/plan, pinned=false, new body, new subtitle, and colliding note ID
  await router.importSingleSourceMeta({
    formatVersion: 1,
    sourceId: 'book-a',
    source: { id: 'book-a', name: 'Book A Updated', homepage: '', description: '', kind: 'notes', pinned: false },
    importedPages: [{ source_id: 'book-a', id: 'p1', title: 'PC标题', local_path: 'pages/p1.html', catalog_order: 0 }],
    chapterEdits: [{ source_id: 'book-a', id: 'p1', title: 'PC更新标题', body: '<p>PC新版正文</p>', deleted: 0, revision: 3 }],
    chapterEditHistory: [],
    readingStates: [{ source_id: 'book-a', page_id: 'p1', note: '', progress: 20, bookmarked: 0, review_flag: 0, plan_json: '[]', updated_at: '2026-12-28T00:00:00Z' }],
    notes: [{ id: 'shared-note-id', source_id: 'book-a', page_id: 'p1', page_title: 'P1', quote: '恶意覆盖', content: '试图劫持', color: 'rose', style: 'wavy' }],
    chapterSubtitles: [{ source_id: 'book-a', page_id: 'p1', rel_path: 'assets/new.vtt', label: '新字幕', srclang: 'en', cues_json: '[]' }],
  })

  // Verify H-2: phone's higher progress, note, plan, bookmarked, pinned preserved!
  const srcRow = (await db.query('SELECT pinned FROM sources WHERE id = ?', ['book-a']))[0]
  assert.equal(srcRow.pinned, 1, 'local pinned=1 must be preserved')
  const stRow = (await db.query('SELECT * FROM reading_states WHERE source_id = ? AND page_id = ?', ['book-a', 'p1']))[0]
  assert.equal(stRow.progress, 90)
  assert.equal(stRow.note, '手机本地精读笔记')
  assert.equal(stRow.bookmarked, 1)
  assert.match(stRow.plan_json, /手机本地计划/)
  // Orphan subtitle removed, only new subtitle remains
  const subs = await db.query('SELECT rel_path FROM chapter_subtitles WHERE source_id = ?', ['book-a'])
  assert.deepEqual(subs.map(s => s.rel_path), ['assets/new.vtt'])
  // Local edit body saved to chapter_edit_history with origin='lan_pull'
  const hist = await db.query("SELECT * FROM chapter_edit_history WHERE source_id = 'book-a' AND origin = 'lan_pull'")
  assert.equal(hist.length, 1)
  assert.equal(hist[0].body, '<p>手机本地修改的正文</p>')
  // Pre-restore snapshot created
  const snaps = await router.autoBackup.listSnapshots()
  assert.ok(snaps.some(s => s.tier === 'pre-restore'))

  // Verify H-3: victim-src's note was NOT overwritten or hijacked!
  const victimNote = (await db.query('SELECT * FROM notes WHERE id = ?', ['shared-note-id']))[0]
  assert.equal(victimNote.source_id, 'victim-src')
  assert.equal(victimNote.content, '受害源珍贵笔记')

  // Verify H-4 + H-3 in importChapters (single-source ZIP):
  // Mark book-a/p1 locally deleted=1, then import a ZIP whose source_meta.json has chapterEdits deleted=0 & new body + colliding note ID
  await db.run("UPDATE chapter_edits SET deleted = 1, body = '<p>本地旧稿</p>' WHERE source_id = 'book-a' AND id = 'p1'")
  const zipH4 = zipSync({
    'README.md': strToU8('# Book A\n\n## 目录\n\n- [PC新章](01.md)\n'),
    '01.md': strToU8('---\ntitle: "PC新章"\nsource_id: "book-a"\npage_id: "p1"\n---\n\n# PC新章\n\nZIP正文'),
    'source_meta.json': strToU8(JSON.stringify({
      formatVersion: 1,
      sourceId: 'book-a',
      source: { id: 'book-a', name: 'Book A', kind: 'notes' },
      chapterEdits: [{ source_id: 'book-a', id: 'p1', title: 'PC恢复标题', body: '<p>PC恢复正文</p>', deleted: 0, revision: 5 }],
      notes: [{ id: 'shared-note-id', source_id: 'book-a', page_id: 'p1', page_title: 'P1', quote: 'ZIP碰撞', content: '不应覆盖victim' }],
    })),
  })
  await router.importZip(zipH4, 'book-a.zip', true)
  const editAfterZip = (await db.query('SELECT * FROM chapter_edits WHERE source_id = ? AND id = ?', ['book-a', 'p1']))[0]
  assert.equal(editAfterZip.deleted, 0, 'H-4: sourceMeta.chapterEdits must clear stale local deleted=1')
  assert.equal(editAfterZip.body, '<p>PC恢复正文</p>')
  const victimNoteAfterZip = (await db.query('SELECT * FROM notes WHERE id = ?', ['shared-note-id']))[0]
  assert.equal(victimNoteAfterZip.source_id, 'victim-src')
  assert.equal(victimNoteAfterZip.content, '受害源珍贵笔记')
  router.autoBackup.stop()
})

test('Review M-3, L-1, L-2: cancelled full sync skips full reindex; paren URLs & body headings preserved; v4 migration idempotent + vocab backfill', async () => {
  const http = await import('node:http')
  const crypto = await import('node:crypto')
  const { runFullLanSync } = await import('../src/lib/lanTransfer.ts')
  const { MemorySnapshotStorage } = await import('../src/lib/backend/localAutoBackup.ts')
  const { MIGRATIONS } = await import('../src/lib/backend/migrations.ts')

  // L-2: v4 migration idempotent when review_schedules.source_id ALREADY exists + backfills vocab
  const dbMig = new NodeSqliteExecutor()
  await runMigrations(dbMig, MIGRATIONS.filter(m => m.version <= 3))
  await dbMig.execute("ALTER TABLE review_schedules ADD COLUMN source_id TEXT NOT NULL DEFAULT ''")
  await dbMig.run(
    `INSERT INTO vocabulary(id, word, word_lower, phonetic, meanings_json, tags_json, source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at)
     VALUES('voc-backfill-1', 'tensor', 'tensor', '', '[]', '[]', 'd2l-zh', 'p1', 'P1', '', '', 1, 0, '2026-12-29T00:00:00Z', '2026-12-29T00:00:00Z')`,
  )
  await dbMig.run(
    `INSERT INTO review_schedules(item_type, item_id, interval_days, ease_factor, reps, lapses, due_at, updated_at)
     VALUES('vocab', 'voc-backfill-1', 1, 2.5, 1, 0, '2026-12-30T00:00:00Z', '2026-12-29T00:00:00Z')`,
  )
  const migRes = await runMigrations(dbMig)
  assert.deepEqual(migRes.appliedVersions, [4])
  const vocabSched = (await dbMig.query("SELECT source_id FROM review_schedules WHERE item_id = 'voc-backfill-1'"))[0]
  assert.equal(vocabSched.source_id, 'd2l-zh')

  // L-1: URL with parentheses in evidence + chapter body containing `---\n\n## 学习计划` before real trailing section
  const fsL1 = new MemoryFileStore()
  const routerL1 = new LocalBackendRouter(dbMig, fsL1)
  const trickyMd = [
    '---',
    'title: "课程大纲"',
    'source_id: "syllabus-src"',
    'page_id: "syl-1"',
    '---',
    '',
    '# 课程大纲',
    '',
    '引言段落',
    '',
    '---',
    '',
    '## 学习计划',
    '',
    '这是正文自己写的课程安排段落，绝不能被误截断。',
    '',
    '---',
    '',
    '## 学习计划',
    '',
    '- [x] [核心] 阅读维基词条 _(完成于 2026-12-29 10:00)_',
    '  ![示意图](assets/fig(1).png)',
    '  - 参考链接：[Matrix](https://en.wikipedia.org/wiki/Matrix_(mathematics))',
  ].join('\n')
  const trickyZip = zipSync({
    'README.md': strToU8('# 课程大纲\n\n## 目录\n\n- [课程大纲](01.md)\n'),
    '01.md': strToU8(trickyMd),
  })
  await routerL1.importZip(trickyZip, 'syllabus.zip', false)
  const sylBody = (await routerL1.handle('/api/library/syllabus-src/chapters/syl-1', 'GET')).body
  assert.match(sylBody, /这是正文自己写的课程安排段落/)
  const sylState = (await dbMig.query("SELECT plan_json FROM reading_states WHERE source_id = 'syllabus-src' AND page_id = 'syl-1'"))[0]
  const sylPlan = JSON.parse(sylState.plan_json)
  assert.equal(sylPlan.length, 1)
  assert.equal(sylPlan[0].evidence.length, 2)
  assert.equal(sylPlan[0].evidence[0].url, '/content/syllabus-src/assets/fig(1).png')
  assert.equal(sylPlan[0].evidence[1].url, 'https://en.wikipedia.org/wiki/Matrix_(mathematics)')

  // M-3: Cancelling runFullLanSync during media sync skips full reindex
  const backupPayload = {
    formatVersion: 3,
    exportedAt: '2026-12-30T00:00:00Z',
    sourceGroups: [],
    sources: [
      { id: 'src-a', name: 'Src A', homepage: '', description: '', kind: 'book', enabled: true },
      { id: 'src-b', name: 'Src B', homepage: '', description: '', kind: 'book', enabled: true },
    ],
    archivedSources: [],
    importedPages: [],
    importedAssets: [],
    chapterEdits: [],
    chapterEditHistory: [],
    chapterOrders: [],
    readingStates: [],
    notes: [],
    media: [],
    vocabulary: [],
    reviewSchedules: [],
    chapterSubtitles: [],
  }
  const backupBytes = strToU8(JSON.stringify(backupPayload))
  const snapManifest = {
    schemaVersion: 1,
    backupFormatVersion: 3,
    snapshotId: '20261230-020000-manual-m3cancel',
    createdAt: '2026-12-30T02:00:00Z',
    tier: 'manual',
    trigger: 'lan-sync',
    device: { platform: 'pc-darwin', hostname: 'mac', appVersion: '1.0.0', libraryId: 'pc-lib' },
    counts: { sources: 2, archivedSources: 0, chapters: 0, notes: 0, readingStates: 0, vocabulary: 0, reviewSchedules: 0 },
    payload: { file: 'backup.json', rawBytes: backupBytes.byteLength, sha256: crypto.createHash('sha256').update(backupBytes).digest('hex') },
  }
  const hotSnapZip = zipSync({
    'backup.json': backupBytes,
    'manifest.json': strToU8(JSON.stringify(snapManifest)),
  })
  const pairCode = '334455'
  const abortCtrl = new AbortController()
  const server = http.createServer((req, res) => {
    if (req.headers['x-pair-code'] !== pairCode) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/lan/hot-snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      res.end(Buffer.from(hotSnapZip))
      return
    }
    if (url.pathname === '/lan/media-manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        sourceId: null,
        totalFiles: 2,
        totalBytes: 20,
        offset: 0,
        limit: 2000,
        hasMore: false,
        files: [
          { relPath: 'src-a/pages/p1.html', size: 10, sha256: '', contentType: 'text/html' },
          { relPath: 'src-b/pages/p1.html', size: 10, sha256: '', contentType: 'text/html' },
        ],
      }))
      return
    }
    if (url.pathname === '/lan/media-file') {
      abortCtrl.abort()
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': '10' })
      res.end(Buffer.from('<p>123</p>'))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const dbCancel = new NodeSqliteExecutor()
    const fsCancel = new MemoryFileStore()
    await runMigrations(dbCancel)
    const routerCancel = new LocalBackendRouter(dbCancel, fsCancel, undefined, new MemorySnapshotStorage())
    const resCancel = await runFullLanSync(`http://127.0.0.1:${port}`, pairCode, {
      mode: 'replace',
      router: routerCancel,
      signal: abortCtrl.signal,
    })
    assert.equal(resCancel.cancelled, true)
    assert.deepEqual(resCancel.reindexedSources, [], 'cancelled sync with 0 downloaded files must not run full reindex')
    routerCancel.autoBackup.stop()
  } finally {
    server.close()
    routerL1.autoBackup.stop()
  }
})
