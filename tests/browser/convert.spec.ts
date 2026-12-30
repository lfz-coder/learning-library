import { test, expect, type Page } from '@playwright/test'

const SOURCE = {
  id: 'd2l-zh',
  name: '动手学深度学习',
  homepage: 'https://zh.d2l.ai/',
  description: '示例资料源',
  kind: 'book',
  crawlPattern: '',
  enabled: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}

const UPLOADED_SOURCE = {
  ...SOURCE,
  id: 'uploaded-src',
  name: 'sample.pdf',
  kind: 'file',
  homepage: '',
}

const PAGE = {
  id: 'p1',
  sourceId: 'd2l-zh',
  parentId: null,
  title: '第一章 预备知识',
  slug: 'p1',
  order: 0,
  pageType: 'article',
  originalUrl: 'https://zh.d2l.ai/p1.html',
  localPath: 'p1.html',
}

const CAPABILITIES = {
  enabled: true,
  sources: ['docx', 'pdf', 'epub', 'md', 'markdown', 'html', 'htm'],
  ingestTargets: ['html', 'md'],
  downloadTargets: ['pdf', 'docx', 'epub', 'txt', 'html', 'md'],
}

// A PDF source cannot convert to PDF, so that card must come back disabled.
const PDF_TARGETS = [
  { id: 'html', label: 'HTML', mode: 'ingest' },
  { id: 'md', label: 'MD', mode: 'ingest' },
  { id: 'docx', label: 'DOCX', mode: 'download' },
  { id: 'epub', label: 'EPUB', mode: 'download' },
  { id: 'txt', label: 'TXT', mode: 'download' },
]

interface StubState {
  convertEnabled: boolean
  convertPosts: Array<{ target: string; files: string[] }>
  exportPosts: Array<{ sourceId: string; pageId: string | null; format: string; visual?: boolean; framework?: string }>
  sourceExports: string[]
  chapterExports: string[]
  frameworks: string[]
  frameworkFetches: number
  frameworksGate?: Promise<void>
  pageHtml?: string
  importPosts: Array<{ filename: string; target?: string }>
  catalogReads: Record<string, number>
  jobPolls: number
  importPolls: number
  imported: boolean
}

async function stubApi(page: Page, state: StubState) {
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const method = request.method()
    if (method === 'GET' && path.startsWith('/api/chapter-order/')) return route.fulfill({ json: { descending: false } })

    if (path === '/api/convert/formats') {
      const ext = url.searchParams.get('ext')
      if (!ext) {
        return route.fulfill({
          json: state.convertEnabled
            ? CAPABILITIES
            : { enabled: false, sources: [], ingestTargets: [], downloadTargets: [] },
        })
      }
      return route.fulfill({ json: {
        ext, format: ext, name: ext.toUpperCase(), enabled: state.convertEnabled, source: 'filee',
        targets: ext === 'pdf' ? PDF_TARGETS : PDF_TARGETS.concat({ id: 'pdf', label: 'PDF', mode: 'download' }),
        engines: {},
      } })
    }
    if (path === '/api/sources/trash') return route.fulfill({ json: [] })
    if (path === '/api/sources/d2l-zh/frameworks') {
      state.frameworkFetches++
      if (state.frameworksGate) await state.frameworksGate
      return route.fulfill({ json: { frameworks: state.frameworks } })
    }
    if (path === '/api/sources/d2l-zh/chapters/p1/export') {
      state.chapterExports.push(url.toString())
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/markdown', 'content-disposition': 'attachment; filename="chapter.md"' },
        body: '# chapter',
      })
    }
    if (path === '/api/sources/d2l-zh/export') {
      state.sourceExports.push(url.toString())
      const fmt = url.searchParams.get('format') || 'zip'
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': fmt === 'zip' ? 'application/zip' : 'text/markdown',
          'content-disposition': `attachment; filename="book.${fmt}"`,
        },
        body: fmt === 'zip' ? Buffer.from('PK\x03\x04fake-zip') : '# exported',
      })
    }
    if (path === '/api/sources') {
      return route.fulfill({ json: state.imported ? [UPLOADED_SOURCE, SOURCE] : [SOURCE] })
    }
    if (path === '/api/import') {
      if (method === 'POST') return route.fulfill({ json: [] })
      if (!state.imported && !state.importPosts.length) return route.fulfill({ json: [] })
      state.importPolls++
      const done = state.importPolls >= 2
      return route.fulfill({ json: [{
        id: 'task-1',
        sourceId: 'uploaded-src',
        status: done ? 'succeeded' : 'running',
        progress: done ? 100 : 45,
        message: done ? '导入完成' : '正在转换',
      }] })
    }
    if (path === '/api/import/file') {
      const body = JSON.parse(request.postData() || '{}')
      state.importPosts.push({ filename: body.filename, target: body.target })
      return route.fulfill({ status: 202, json: {
        id: 'task-1', sourceId: 'uploaded-src', status: 'queued', progress: 0, message: '排队中',
      } })
    }
    if (path === '/api/metrics') {
      return route.fulfill({ json: { requests: 0, pages: 1, assets: 0, errors: 0, workers: 0, queueDepth: 0, tasks: 0 } })
    }
    if (path === '/api/diagnostics') return route.fulfill({ json: [] })
    if (path.startsWith('/api/library/')) {
      const sourceId = path.split('/')[3]
      state.catalogReads[sourceId] = (state.catalogReads[sourceId] || 0) + 1
      return route.fulfill({ json: { pages: sourceId === 'd2l-zh' ? [PAGE] : [], trash: [] } })
    }
    if (path === '/api/convert/file') {
      const ct = request.headers()['content-type'] || ''
      let target = ''
      let files: string[] = []
      if (ct.includes('multipart/form-data')) {
        const raw = request.postData() || ''
        const targetMatch = /name="target"\r?\n\r?\n([^\r\n]+)/.exec(raw)
        target = targetMatch ? targetMatch[1].trim() : ''
        for (const m of raw.matchAll(/filename="([^"]+)"/g)) {
          files.push(m[1])
        }
      } else {
        const body = JSON.parse(request.postData() || '{}')
        target = body.target
        files = (body.files || []).map((f: { filename: string }) => f.filename)
      }
      state.convertPosts.push({ target, files })
      state.jobPolls = 0
      return route.fulfill({ status: 202, json: {
        id: 'job-1', kind: 'files', status: 'queued', progress: 0, message: '排队中', target, count: files.length || 1,
      } })
    }
    if (path === '/api/export/convert') {
      const body = JSON.parse(request.postData() || '{}')
      state.exportPosts.push(body)
      state.jobPolls = 0
      return route.fulfill({ status: 202, json: {
        id: 'job-1', kind: 'export', status: 'queued', progress: 0, message: '排队中', target: body.format, count: 1,
      } })
    }
    if (path === '/api/convert/job-1/download') {
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="sample.docx"',
        },
        body: Buffer.from('fake-binary'),
      })
    }
    if (path === '/api/convert/job-1') {
      if (method === 'DELETE') return route.fulfill({ status: 204, body: '' })
      state.jobPolls++
      const done = state.jobPolls > 2
      return route.fulfill({ json: {
        id: 'job-1',
        kind: 'files',
        status: done ? 'succeeded' : 'running',
        progress: done ? 100 : state.jobPolls * 30,
        message: done ? '完成' : '转换中',
        target: 'docx',
        count: 1,
        result: done
          ? { filename: 'sample.docx', size: 11, contentType: 'application/octet-stream', downloadUrl: '/api/convert/job-1/download' }
          : undefined,
      } })
    }
    return route.fulfill({ status: 404, json: { error: '未桩接：' + path } })
  })
  await page.route('**/content/**', route => route.fulfill({
    contentType: 'text/html',
    body: state.pageHtml ?? '<article><h2>预备知识</h2><p>示例正文。</p></article>',
  }))
}

function newState(): StubState {
  return {
    convertEnabled: true,
    convertPosts: [], exportPosts: [], sourceExports: [], chapterExports: [],
    frameworks: [], frameworkFetches: 0, importPosts: [],
    catalogReads: {}, jobPolls: 0, importPolls: 0, imported: false,
  }
}

async function dragOnto(page: Page, selector: string, x: number, y: number) {
  await page.evaluate(({ selector, x, y }) => {
    const target = selector ? document.querySelector(selector) : document.body
    if (!target) throw new Error('missing target ' + selector)
    const transfer = new DataTransfer()
    transfer.items.add(new File(['%PDF-1.4 fake'], 'sample.pdf', { type: 'application/pdf' }))
    ;(window as unknown as { __dt: DataTransfer }).__dt = transfer
    const fire = (type: string) => target.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer,
    }))
    fire('dragenter')
    fire('dragover')
  }, { selector, x, y })
}

async function dragMove(page: Page, x: number, y: number) {
  await page.evaluate(({ x, y }) => {
    document.body.dispatchEvent(new DragEvent('dragover', {
      bubbles: true, cancelable: true, clientX: x, clientY: y,
      dataTransfer: (window as unknown as { __dt: DataTransfer }).__dt,
    }))
  }, { x, y })
}

async function dragDrop(page: Page, x: number, y: number) {
  await page.evaluate(({ x, y }) => {
    document.body.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, clientX: x, clientY: y,
      dataTransfer: (window as unknown as { __dt: DataTransfer }).__dt,
    }))
  }, { x, y })
}

test('source manager prompts for a framework and sends the selected scope', async ({ page }) => {
  const state = newState()
  state.frameworks = ['PyTorch', 'TensorFlow', 'JAX', 'MXNet']
  await stubApi(page, state)
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const manager = page.locator('.source-manager')
  await expect(manager).toBeVisible()
  await manager.getByRole('button', { name: '导出资料源' }).click()
  await page.getByRole('menuitem', { name: '导出单文件合集 (MD)' }).click()
  const dialog = page.getByRole('dialog', { name: '选择导出范围' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'PyTorch' }).click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.get('framework')).toBe('PyTorch')
})

test('source manager directly downloads Markdown when no framework scope exists', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const manager = page.locator('.source-manager')
  await manager.getByRole('button', { name: '导出资料源' }).click()
  await page.getByRole('menuitem', { name: '导出单文件合集 (MD)' }).click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.has('framework')).toBe(false)
})

test('dragging a file opens the centered paper drop card, follows capabilities, and converts or ingests', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await expect(page.locator('.reading-app')).toBeVisible()

  await dragOnto(page, '', 640, 360)
  const card = page.locator('.file-drop-card')
  await expect(card).toBeVisible()
  await expect(card).toContainText('1 个 PDF')
  await expect(card).toContainText('松开以选择目标格式')

  // Capabilities drive enablement and the ingest badge
  await expect(card.locator('[data-drop-format="pdf"]')).toHaveAttribute('aria-disabled', 'true')
  await expect(card.locator('[data-drop-format="html"]')).toHaveAttribute('aria-disabled', 'false')
  await expect(card.locator('[data-drop-format="docx"]')).toHaveAttribute('aria-disabled', 'false')

  // Hovering a format card while dragging previews the target and releasing starts conversion
  const docxBox = await card.locator('[data-drop-format="docx"]').boundingBox()
  expect(docxBox).not.toBeNull()
  await dragMove(page, docxBox!.x + docxBox!.width / 2, docxBox!.y + docxBox!.height / 2)
  await expect(card).toContainText('松开即可转换为 DOCX')

  await dragDrop(page, docxBox!.x + docxBox!.width / 2, docxBox!.y + docxBox!.height / 2)
  await expect.poll(() => state.convertPosts.length).toBe(1)
  expect(state.convertPosts[0]).toEqual({ target: 'docx', files: ['sample.pdf'] })
  await expect(card.locator('[role="progressbar"]')).toBeVisible()
  await expect(page.locator('.toast-item')).toContainText('已转换 sample.docx', { timeout: 15_000 })
  await expect(card).toBeHidden()

  // Dropping onto the window without hitting a card enters choose phase and clicking HTML ingests
  await dragOnto(page, '', 120, 120)
  await expect(card).toBeVisible()
  await dragDrop(page, 120, 120)
  await expect(card).toHaveAttribute('data-phase', 'choose')
  await card.locator('[data-drop-format="html"]').click()
  await expect.poll(() => state.importPosts.length).toBe(1)
  expect(state.importPosts[0]).toEqual({ filename: 'sample.pdf', target: 'html' })
  state.imported = true
  await expect(page.getByText('已入库 1 个文件', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => state.catalogReads['uploaded-src'] || 0).toBeGreaterThan(0)
  await expect(card).toBeHidden()
})

test('top-bar export popover anchors below header with zero overlap, switches scope, exports ZIP/PDF, and rail-footer has no duplicate export', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await expect(page.locator('.reading-app')).toBeVisible()

  // Left rail footer should only contain 资料管理, no duplicate export button
  await expect(page.locator('.rail-footer').getByRole('button', { name: '导出当前资料源' })).toHaveCount(0)
  await expect(page.locator('.rail-footer').getByRole('button', { name: '资料管理' })).toBeVisible()
  await expect(page.locator('.app-bar').getByRole('button', { name: '资料管理' })).toHaveCount(0)

  const panel = page.locator('.export-panel')
  await page.keyboard.press('Control+Shift+E')
  await expect(panel).toBeVisible()

  // Zero overlap with the top bar
  const barBox = await page.locator('.app-bar').boundingBox()
  const panelBox = await panel.boundingBox()
  expect(barBox).not.toBeNull()
  expect(panelBox).not.toBeNull()
  expect(panelBox!.y).toBeGreaterThanOrEqual(barBox!.y + barBox!.height - 1)

  // Default chapter scope
  await expect(panel).toHaveAttribute('data-scope', 'chapter')
  await expect(panel.locator('.export-target-hint')).toContainText('第一章 预备知识')
  await expect(panel.locator('[data-export-item="zip"]')).toHaveCount(0)
  await expect(panel.locator('.export-format-card')).toHaveCount(6)
  await expect(panel.locator('[data-export-item="hwpx"]')).toHaveCount(0)

  // Tab toggles scope to full source and reveals featured ZIP card
  await page.keyboard.press('Tab')
  await expect(panel).toHaveAttribute('data-scope', 'source')
  await expect(panel.locator('.export-target-hint')).toContainText('动手学深度学习 · 共 1 篇')
  await expect(panel.locator('[data-export-item="zip"]')).toBeVisible()
  await expect(panel.locator('.export-zip-badge')).toHaveText('离线归档')

  // Clicking ZIP card triggers synchronous ZIP export
  await panel.locator('[data-export-item="zip"]').click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.get('format')).toBe('zip')
  await expect(panel).toBeHidden()

  // Top-bar button opens panel; clicking PDF starts visual export with progress bar
  await page.getByRole('button', { name: '导出与转换' }).click()
  await expect(panel).toBeVisible()
  await panel.locator('[data-export-item="pdf"]').click()
  await expect.poll(() => state.exportPosts.length).toBe(1)
  expect(state.exportPosts[0]).toMatchObject({ sourceId: 'd2l-zh', pageId: 'p1', format: 'pdf', visual: true })
  await expect(panel.locator('[role="progressbar"]')).toBeVisible()
  await expect(page.locator('.toast-item', { hasText: '已导出 sample.docx' })).toBeVisible({ timeout: 15_000 })
  await expect(panel).toBeHidden()

  // Escape closes cleanly
  await page.getByRole('button', { name: '导出与转换' }).click()
  await expect(panel).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
})

test('export popover prefetches & caches inline framework pills and closes on outside click', async ({ page }) => {
  const state = newState()
  state.frameworks = ['PyTorch', 'TensorFlow', 'JAX', 'MXNet']
  await stubApi(page, state)
  await page.goto('/')

  await page.getByRole('button', { name: '导出与转换' }).click()
  const panel = page.locator('.export-panel')
  await expect(panel).toBeVisible()

  // Inline framework pills appear without a secondary step
  const fwGroup = panel.getByRole('group', { name: '代码框架版本' })
  await expect(fwGroup).toBeVisible()
  await expect(fwGroup.getByRole('button', { name: '全部版本' })).toHaveAttribute('aria-pressed', 'true')
  await expect(fwGroup.getByRole('button', { name: 'PyTorch' })).toBeVisible()

  // Switch scope by clicking segmented button, select PyTorch, export Markdown
  await panel.getByRole('button', { name: '整本资料源' }).click()
  await fwGroup.getByRole('button', { name: 'PyTorch' }).click()
  await panel.locator('[data-export-item="md"]').click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.get('framework')).toBe('PyTorch')
  await expect(panel).toBeHidden()

  // Re-opening uses cached frameworks (no extra fetch) and remembers PyTorch; outside click closes cleanly
  await page.getByRole('button', { name: '导出与转换' }).click()
  await expect(panel).toBeVisible()
  expect(state.frameworkFetches).toBe(1)
  await expect(fwGroup.getByRole('button', { name: 'PyTorch' })).toHaveAttribute('aria-pressed', 'true')
  await page.locator('.center-stage').click({ position: { x: 40, y: 120 } })
  await expect(panel).toBeHidden()
})

test('export popover immediately renders current chapter frameworks aligned with active variant even while source frameworks are pending', async ({ page }) => {
  let releaseFrameworks!: () => void
  const state = newState()
  state.frameworks = ['PyTorch', 'TensorFlow', 'JAX', 'MXNet']
  state.frameworksGate = new Promise<void>(resolve => { releaseFrameworks = resolve })
  state.pageHtml = `
    <article>
      <h2>预备知识</h2>
      <div class="panel-tabset"><ul role="tablist">
        <li><a role="tab" aria-controls="p1-pt" aria-selected="true">PyTorch</a></li>
        <li><a role="tab" aria-controls="p1-tf" aria-selected="false">TensorFlow</a></li>
      </ul><div class="tab-content">
        <div id="p1-pt"><pre>import torch</pre></div>
        <div id="p1-tf"><pre>import tensorflow</pre></div>
      </div></div>
      <div class="panel-tabset"><ul role="tablist">
        <li><a role="tab" aria-controls="p2-pt" aria-selected="true">PyTorch</a></li>
        <li><a role="tab" aria-controls="p2-tf" aria-selected="false">TensorFlow</a></li>
      </ul><div class="tab-content">
        <div id="p2-pt"><pre>torch.ones(2)</pre></div>
        <div id="p2-tf"><pre>tf.ones(2)</pre></div>
      </div></div>
    </article>`
  await stubApi(page, state)
  await page.goto('/')

  // Switch active reader tab to TensorFlow before opening export popover
  const tfTab = page.locator('.reader [role="tab"]', { hasText: 'TensorFlow' }).first()
  await expect(tfTab).toBeVisible()
  await tfTab.click()

  // Open export popover while /api/sources/d2l-zh/frameworks is still blocked
  await page.getByRole('button', { name: '导出与转换' }).click()
  const panel = page.locator('.export-panel')
  await expect(panel).toBeVisible()

  const fwGroup = panel.getByRole('group', { name: '代码框架版本' })
  await expect(fwGroup).toBeVisible()
  await expect(fwGroup.getByRole('button', { name: 'TensorFlow' })).toHaveAttribute('aria-pressed', 'true')

  // Clicking Markdown exports immediately using TensorFlow without waiting for source frameworks
  await panel.locator('[data-export-item="md"]').click()
  await expect.poll(() => state.chapterExports.length).toBe(1)
  expect(new URL(state.chapterExports[0]).searchParams.get('framework')).toBe('TensorFlow')
  await expect(panel).toBeHidden()
  releaseFrameworks()
})

test('clicking export while frameworks are still loading avoids race and prompts confirmation for multi-framework sources', async ({ page }) => {
  let releaseFrameworks!: () => void
  const state = newState()
  state.frameworks = ['PyTorch', 'TensorFlow', 'JAX', 'MXNet']
  state.frameworksGate = new Promise<void>(resolve => { releaseFrameworks = resolve })
  await stubApi(page, state)
  await page.goto('/')

  // Open panel while background /frameworks prefetch is still in flight
  await page.getByRole('button', { name: '导出与转换' }).click()
  const panel = page.locator('.export-panel')
  await expect(panel).toBeVisible()
  await expect(panel.locator('.export-fw-loading')).toContainText('正在检测代码框架版本')

  // Click Markdown BEFORE frameworks resolve
  await panel.locator('[data-export-item="md"]').click()

  // Release the single in-flight frameworks request
  releaseFrameworks()

  // Must NOT silently export without letting the user see/confirm frameworks, and must NOT duplicate the fetch
  const fwGroup = panel.getByRole('group', { name: '代码框架版本' })
  await expect(fwGroup).toBeVisible()
  await expect(panel.locator('.export-fw-hint')).toContainText('已检测到多个代码框架版本')
  expect(state.chapterExports.length).toBe(0)
  expect(state.frameworkFetches).toBe(1)

  // Now select PyTorch and click Markdown -> exports cleanly
  await fwGroup.getByRole('button', { name: 'PyTorch' }).click()
  await panel.locator('[data-export-item="md"]').click()
  await expect.poll(() => state.chapterExports.length).toBe(1)
  expect(new URL(state.chapterExports[0]).searchParams.get('framework')).toBe('PyTorch')
  await expect(panel).toBeHidden()
})

test('export popover remains available for sync ZIP and Markdown when converter backend is disabled', async ({ page }) => {
  const state = newState()
  state.convertEnabled = false
  await stubApi(page, state)
  await page.goto('/')

  const trigger = page.getByRole('button', { name: '导出与转换' })
  await expect(trigger).toBeVisible()
  await trigger.click()
  const panel = page.locator('.export-panel')
  await expect(panel).toBeVisible()

  await expect(panel.locator('[data-export-item="md"]')).toBeEnabled()
  await expect(panel.locator('[data-export-item="pdf"]')).toBeDisabled()
  await expect(panel.locator('[data-export-item="docx"]')).toBeDisabled()

  await panel.getByRole('button', { name: '整本资料源' }).click()
  await expect(panel.locator('[data-export-item="zip"]')).toBeEnabled()
  await panel.locator('[data-export-item="zip"]').click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.get('format')).toBe('zip')
})

test('dropping onto the chapter editor never opens the file drop card', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  const editable = page.locator('.editable-body')
  await expect(editable).toBeVisible()

  await dragOnto(page, '.editable-body', 640, 360)
  await expect(page.locator('.file-drop-card')).toBeHidden()
  await page.evaluate(() => {
    const target = document.querySelector('.editable-body')!
    target.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, clientX: 640, clientY: 360,
      dataTransfer: (window as unknown as { __dt: DataTransfer }).__dt,
    }))
  })
  await expect(page.locator('.file-drop-card')).toBeHidden()
  expect(state.convertPosts).toEqual([])
  expect(state.importPosts).toEqual([])
})

test('mixed multi-file upload resolves target per file extension', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const manager = page.locator('.source-manager')
  await expect(manager).toBeVisible()

  // Verify the "+ 添加资料" dropdown menu exposes both online/blank creation and local upload
  await manager.getByRole('button', { name: '添加资料', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /上传本地文档/ })).toContainText('PDF / DOCX / EPUB / MD / HTML')
  await page.keyboard.press('Escape')

  await manager.locator('input[type="file"][multiple]').setInputFiles([
    { name: 'notes.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Hi</h1>') },
    { name: 'report.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('PK\x03\x04fake') },
    { name: 'guide.md', mimeType: 'text/markdown', buffer: Buffer.from('# Guide') },
  ])
  await expect.poll(() => state.importPosts.length).toBe(3)
  expect(state.importPosts).toEqual([
    { filename: 'notes.html', target: 'html' },
    { filename: 'report.docx', target: 'md' },
    { filename: 'guide.md', target: 'md' },
  ])
  // Uploading local files automatically switches the dialog to the Import Tasks tab
  await expect(page.getByRole('tab', { name: /导入任务/ })).toHaveAttribute('aria-selected', 'true')
})
