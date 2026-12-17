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
  sources: ['docx', 'pdf', 'epub', 'hwpx', 'md', 'markdown', 'html', 'htm'],
  ingestTargets: ['html', 'md'],
  downloadTargets: ['pdf', 'docx', 'epub', 'hwpx', 'txt', 'html', 'md'],
}

// A PDF source cannot convert to PDF, so that slice must come back disabled.
const PDF_TARGETS = [
  { id: 'html', label: 'HTML', mode: 'ingest' },
  { id: 'md', label: 'MD', mode: 'ingest' },
  { id: 'docx', label: 'DOCX', mode: 'download' },
  { id: 'epub', label: 'EPUB', mode: 'download' },
  { id: 'hwpx', label: 'HWPX', mode: 'download' },
  { id: 'txt', label: 'TXT', mode: 'download' },
]

interface StubState {
  convertPosts: Array<{ target: string; files: string[] }>
  exportPosts: Array<{ sourceId: string; pageId: string | null; format: string; framework?: string }>
  sourceExports: string[]
  frameworks: string[]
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

    if (path === '/api/convert/formats') {
      const ext = url.searchParams.get('ext')
      if (!ext) return route.fulfill({ json: CAPABILITIES })
      return route.fulfill({ json: {
        ext, format: ext, name: ext.toUpperCase(), enabled: true, source: 'filee',
        targets: ext === 'pdf' ? PDF_TARGETS : PDF_TARGETS.concat({ id: 'pdf', label: 'PDF', mode: 'download' }),
        engines: {},
      } })
    }
    if (path === '/api/sources/trash') return route.fulfill({ json: [] })
    if (path === '/api/sources/d2l-zh/frameworks') return route.fulfill({ json: { frameworks: state.frameworks } })
    if (path === '/api/sources/d2l-zh/export') {
      state.sourceExports.push(url.toString())
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/markdown', 'content-disposition': 'attachment; filename="book.md"' },
        body: '# exported',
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
      const body = JSON.parse(request.postData() || '{}')
      state.convertPosts.push({ target: body.target, files: (body.files || []).map((f: { filename: string }) => f.filename) })
      state.jobPolls = 0
      return route.fulfill({ status: 202, json: {
        id: 'job-1', kind: 'files', status: 'queued', progress: 0, message: '排队中', target: body.target, count: 1,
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
          'content-disposition': 'attachment; filename="sample.hwpx"',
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
        target: 'hwpx',
        count: 1,
        result: done
          ? { filename: 'sample.hwpx', size: 11, contentType: 'application/octet-stream', downloadUrl: '/api/convert/job-1/download' }
          : undefined,
      } })
    }
    return route.fulfill({ status: 404, json: { error: '未桩接：' + path } })
  })
  await page.route('**/content/**', route => route.fulfill({
    contentType: 'text/html',
    body: '<article><h2>预备知识</h2><p>示例正文。</p></article>',
  }))
}

function newState(): StubState {
  return {
    convertPosts: [], exportPosts: [], sourceExports: [], frameworks: [], importPosts: [],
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

/** Middle of a slice, derived from the live donut box so the test never hard-codes pixels. */
async function slicePoint(page: Page, index: number) {
  const box = await page.locator('.convert-donut').boundingBox()
  if (!box) throw new Error('donut not open')
  const mid = (-90 + (index + 0.5) * (360 / 7)) * (Math.PI / 180)
  return { x: box.x + box.width / 2 + Math.cos(mid) * 96, y: box.y + box.height / 2 + Math.sin(mid) * 96 }
}

test('source manager prompts for a framework and sends the selected scope', async ({ page }) => {
  const state = newState()
  state.frameworks = ['PyTorch', 'TensorFlow', 'JAX', 'MXNet']
  await stubApi(page, state)
  await page.goto('/')
  await page.getByRole('button', { name: '资料库与导入' }).click()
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
  await page.getByRole('button', { name: '资料库与导入' }).click()
  const manager = page.locator('.source-manager')
  await manager.getByRole('button', { name: '导出资料源' }).click()
  await page.getByRole('menuitem', { name: '导出单文件合集 (MD)' }).click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.has('framework')).toBe(false)
})

test('dragging a file opens the donut at the cursor, slices follow the capabilities and releasing converts', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await expect(page.locator('.reading-app')).toBeVisible()

  await dragOnto(page, '', 640, 360)
  const donut = page.locator('.convert-donut')
  await expect(donut).toBeVisible()
  const box = await donut.boundingBox()
  expect(Math.round(box!.x + box!.width / 2)).toBe(640)
  expect(Math.round(box!.y + box!.height / 2)).toBe(360)

  // centre copy while dragging
  await expect(page.locator('.convert-donut-center')).toContainText('1 个 PDF')
  await expect(page.locator('.convert-donut-center')).toContainText('松开以选择格式')

  // capabilities drive enablement and the ingest marker
  await expect(donut.getByRole('menuitem', { name: 'PDF', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(donut.getByRole('menuitem', { name: 'HTML（入库）' })).toHaveAttribute('aria-disabled', 'false')
  await expect(donut.getByRole('menuitem', { name: 'HWPX', exact: true })).toHaveAttribute('aria-disabled', 'false')

  // hovering a slice updates the centre copy
  const hwpx = await slicePoint(page, 3)
  await dragMove(page, hwpx.x, hwpx.y)
  await expect(page.locator('.convert-donut-center')).toContainText('松开 → HWPX')

  // releasing starts the conversion and the ring fills
  const ring = page.locator('.convert-donut-ring-fill')
  await dragDrop(page, hwpx.x, hwpx.y)
  await expect.poll(() => state.convertPosts.length).toBe(1)
  expect(state.convertPosts[0]).toEqual({ target: 'hwpx', files: ['sample.pdf'] })
  await expect(page.locator('.convert-donut-center')).toContainText('正在转换…')
  await expect.poll(async () => Number(await ring.getAttribute('stroke-dashoffset'))).toBeLessThan(414)
  await expect(page.locator('.toast-item')).toContainText('已转换 sample.hwpx')
  await expect(donut).toBeHidden()

  // an ingest target creates a source, reloads the catalog and selects it
  await dragOnto(page, '', 640, 360)
  await expect(donut).toBeVisible()
  const html = await slicePoint(page, 5)
  await dragMove(page, html.x, html.y)
  await expect(page.locator('.convert-donut-center')).toContainText('松开 → HTML')
  await dragDrop(page, html.x, html.y)
  await expect.poll(() => state.importPosts.length).toBe(1)
  expect(state.importPosts[0]).toEqual({ filename: 'sample.pdf', target: 'html' })
  state.imported = true
  await expect(page.getByText('已入库 1 个文件', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => state.catalogReads['uploaded-src'] || 0).toBeGreaterThan(0)
  await expect(donut).toBeHidden()
})

test('the export donut opens with the shortcut, toggles scope with Tab and closes with Escape', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await expect(page.locator('.reading-app')).toBeVisible()

  const donut = page.locator('.convert-donut')
  await page.keyboard.press('Control+Shift+E')
  await expect(donut).toBeVisible()
  await expect(page.locator('.convert-donut-center')).toContainText('当前章节')
  await expect(page.locator('.convert-donut-center')).toContainText('选择导出格式')
  await expect(donut.getByRole('menuitem')).toHaveCount(7)

  await page.keyboard.press('Tab')
  await expect(page.locator('.convert-donut-center')).toContainText('整本资料源')
  await page.keyboard.press('Tab')
  await expect(page.locator('.convert-donut-center')).toContainText('当前章节')

  await page.keyboard.press('Escape')
  await expect(donut).toBeHidden()

  // the top bar entry opens the same menu
  await page.getByRole('button', { name: '转换与导出' }).click()
  await expect(donut).toBeVisible()
  await page.keyboard.press('3')
  await expect(page.locator('.convert-donut-center')).toContainText('导出 → EPUB')
  await page.keyboard.press('Enter')
  await expect.poll(() => state.exportPosts.length).toBe(1)
  expect(state.exportPosts[0]).toMatchObject({ sourceId: 'd2l-zh', pageId: 'p1', format: 'epub', visual: false })
  await expect(page.locator('.toast-item')).toContainText('已导出', { timeout: 15_000 })
})

test('the ConvertDonut asks for framework scope before Markdown export', async ({ page }) => {
  const state = newState()
  state.frameworks = ['PyTorch', 'TensorFlow', 'JAX', 'MXNet']
  await stubApi(page, state)
  await page.goto('/')
  await page.getByRole('button', { name: '转换与导出' }).click()
  const donut = page.locator('.convert-donut')
  await page.keyboard.press('Tab')
  await page.keyboard.press('7')
  await page.keyboard.press('Enter')
  await expect(donut).toHaveAttribute('data-phase', 'framework')
  await donut.getByRole('button', { name: 'PyTorch' }).click()
  await expect.poll(() => state.sourceExports.length).toBe(1)
  expect(new URL(state.sourceExports[0]).searchParams.get('framework')).toBe('PyTorch')
})

test('dropping onto the chapter editor never opens the donut', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  const editable = page.locator('.editable-body')
  await expect(editable).toBeVisible()

  await dragOnto(page, '.editable-body', 640, 360)
  await expect(page.locator('.convert-donut')).toBeHidden()
  await page.evaluate(() => {
    const target = document.querySelector('.editable-body')!
    target.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, clientX: 640, clientY: 360,
      dataTransfer: (window as unknown as { __dt: DataTransfer }).__dt,
    }))
  })
  await expect(page.locator('.convert-donut')).toBeHidden()
  expect(state.convertPosts).toEqual([])
  expect(state.importPosts).toEqual([])
})

test('mixed multi-file upload resolves target per file extension', async ({ page }) => {
  const state = newState()
  await stubApi(page, state)
  await page.goto('/')
  await page.getByRole('button', { name: '资料库与导入' }).click()
  const manager = page.locator('.source-manager')
  await expect(manager).toBeVisible()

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
})
