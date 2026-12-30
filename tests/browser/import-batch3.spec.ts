import { expect, test, type Page } from '@playwright/test'

test('Batch 3 UI: upload hint derives TXT/DRAWIO/ZIP from formats API and reupload sends replaceSourceId', async ({ page }) => {
  const uploadedPayloads: Array<Record<string, unknown>> = []
  let chapterBody = '<h1>初始版本</h1><p>初始正文内容。</p>'
  let tasks: Array<Record<string, unknown>> = []

  const source = {
    id: 'file-src-1',
    name: '本地研究报告',
    homepage: '',
    description: '上传文件导入：report.md',
    kind: 'file',
    crawlPattern: '',
    enabled: true,
    imported: true,
    createdAt: '2026-12-28T00:00:00Z',
    updatedAt: '2026-12-28T00:00:00Z',
  }

  await page.addInitScript(() => {
    localStorage.setItem('learning-library:active-source', 'file-src-1')
  })

  await page.route('**/api/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    const method = req.method()

    if (path === '/api/sources' && method === 'GET') {
      return route.fulfill({ json: [source] })
    }
    if (path === '/api/sources/trash' && method === 'GET') {
      return route.fulfill({ json: [] })
    }
    if (path === '/api/source-groups' && method === 'GET') {
      return route.fulfill({ json: [] })
    }
    if (path === '/api/convert/formats' && method === 'GET') {
      return route.fulfill({
        json: {
          enabled: true,
          sources: ['docx', 'pdf', 'epub', 'md', 'markdown', 'txt', 'html', 'htm', 'drawio', 'zip'],
          ingestTargets: ['html', 'md'],
          downloadTargets: ['pdf', 'docx', 'epub', 'txt', 'html', 'md'],
        },
      })
    }
    if (path === '/api/import/file' && method === 'POST') {
      const body = JSON.parse(req.postData() || '{}') as Record<string, unknown>
      uploadedPayloads.push(body)
      chapterBody = '<h1>原地替换后的新版</h1><p>替换成功且原资料源 ID 不变。</p>'
      const task = {
        id: `task-reupload-${uploadedPayloads.length}`,
        sourceId: String(body.replaceSourceId || 'file-src-1'),
        status: 'succeeded',
        progress: 100,
        message: '导入完成',
        updatedAt: new Date().toISOString(),
      }
      tasks = [task]
      return route.fulfill({ status: 202, json: task })
    }
    if (path === '/api/import' && method === 'GET') {
      return route.fulfill({ json: tasks })
    }
    if (path === '/api/library/file-src-1/chapters' && method === 'GET') {
      return route.fulfill({
        json: {
          pages: [
            {
              id: 'p-1',
              sourceId: 'file-src-1',
              snapshotFolder: 'file-src-1',
              parentId: null,
              title: '报告正文',
              slug: 'report',
              order: 0,
              pageType: 'article',
              originalUrl: 'file:///report.md',
              localPath: 'pages/p-1.html',
              edited: true,
              revision: 1,
            },
          ],
          trash: [],
        },
      })
    }
    if (path === '/api/library/file-src-1/chapters/p-1' && method === 'GET') {
      return route.fulfill({ json: { id: 'p-1', title: '报告正文', body: chapterBody, revision: 1 } })
    }
    if (path === '/api/library/file-src-1/chapters/p-1/state' && method === 'GET') {
      return route.fulfill({ json: { state: { note: '保留笔记', progress: 50, bookmarked: false, review_flag: false, plan: [] } } })
    }
    if (path === '/api/library/file-src-1/states' && method === 'GET') {
      return route.fulfill({ json: { states: { 'p-1': { note: '保留笔记', progress: 50, bookmarked: false, review_flag: false, plan: [] } } } })
    }
    if (path === '/api/notes' && method === 'GET') {
      return route.fulfill({ json: [] })
    }
    if (path === '/api/review/summary' && method === 'GET') {
      return route.fulfill({ json: { dueCount: 0, totalCount: 0 } })
    }
    if (path === '/api/vocabulary' && method === 'GET') {
      return route.fulfill({ json: { items: [], total: 0 } })
    }
    if (path === '/api/auto-backup/status' && method === 'GET') {
      return route.fulfill({ json: { enabled: false, dirty: false, snapshots: [] } })
    }
    if (path === '/api/system/lock-status' && method === 'GET') {
      return route.fulfill({ json: { locked: false, readOnly: false } })
    }
    if (path === '/api/metrics' && method === 'GET') {
      return route.fulfill({ json: {} })
    }
    if (path === '/api/diagnostics' && method === 'GET') {
      return route.fulfill({ json: [] })
    }
    return route.fulfill({ json: {} })
  })

  await page.goto('/')
  await expect(page.locator('.reader .snapshot')).toContainText('初始正文内容')

  // Open 资料管理 dialog
  await page.getByRole('button', { name: /资料管理/ }).click()
  const dialog = page.locator('dialog.library-dialog[open]')
  await expect(dialog).toBeVisible()

  // 1. P2-6: Verify "添加资料" dropdown derives upload hint including TXT / DRAWIO / ZIP
  await dialog.getByRole('button', { name: '添加资料' }).click()
  const uploadItem = page.locator('.action-menu-item', { hasText: '上传本地文档' })
  await expect(uploadItem).toBeVisible()
  await expect(uploadItem).toContainText('TXT')
  await expect(uploadItem).toContainText('DRAWIO')
  await expect(uploadItem).toContainText('ZIP')
  await page.keyboard.press('Escape')

  // 2. P2-2: Trigger "重新上传文件" in-place replacement via SourceManager hidden reuploadInput
  const card = dialog.locator('.source-card', { hasText: '本地研究报告' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: /更多/ }).click()
  const reuploadMenuBtn = page.locator('.action-menu-item', { hasText: '重新上传文件' })
  await expect(reuploadMenuBtn).toBeVisible()
  await expect(reuploadMenuBtn).toContainText('原地替换')

  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    reuploadMenuBtn.click(),
  ])
  await fileChooser.setFiles({
    name: 'report-v2.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Updated TXT v2 content', 'utf-8'),
  })

  await expect.poll(() => uploadedPayloads.length).toBe(1)
  expect(uploadedPayloads[0].replaceSourceId).toBe('file-src-1')
  expect(uploadedPayloads[0].filename).toBe('report-v2.txt')
  expect(uploadedPayloads[0].target).toBe('md')
  expect(uploadedPayloads[0].name).toBeUndefined()

  // H-2: Synchronous succeeded replacement (e.g. .zip / instant replace) MUST refresh reader body automatically!
  await page.keyboard.press('Escape')
  await expect(page.locator('.reader .snapshot')).toContainText('替换成功且原资料源 ID 不变')
})

test('Batch 3 Review C-1: original HTML sandbox resists <!-- <head> --> CSP bypass and resets script opt-in across same pageId on another source or replace', async ({ page }) => {
  const blockedLeakRequests: string[] = []
  let activeOriginalVersion = 1

  const sources = [
    {
      id: 'orig-src-a',
      name: '原版HTML源A',
      homepage: '',
      description: '上传文件导入：index.html',
      kind: 'file',
      crawlPattern: '',
      enabled: true,
      imported: true,
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
    },
    {
      id: 'orig-src-b',
      name: '原版HTML源B',
      homepage: '',
      description: '上传文件导入：index.html',
      kind: 'file',
      crawlPattern: '',
      enabled: true,
      imported: true,
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
    },
  ]

  // Maliciously crafted HTML with <!-- <head> --> comment trap trying to bypass offline CSP
  const htmlA = () =>
    `<!-- <head> --><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><title>A</title></head><body>` +
    `<p id="marker">SOURCE_A_V${activeOriginalVersion}</p>` +
    `<img src="https://csp-leak-probe.invalid/leak-a.png" />` +
    `<script>document.getElementById('marker').setAttribute('data-script-ran', 'yes');</script>` +
    `</body></html>`

  const htmlB =
    `<!-- <head> --><html><head><title>B</title></head><body>` +
    `<p id="marker">SOURCE_B_SAME_PAGE_ID</p>` +
    `<script>document.getElementById('marker').setAttribute('data-script-ran', 'yes');</script>` +
    `</body></html>`

  await page.addInitScript(() => {
    localStorage.setItem('learning-library:active-source', 'orig-src-a')
  })

  await page.route('https://csp-leak-probe.invalid/**', async route => {
    blockedLeakRequests.push(route.request().url())
    await route.abort()
  })

  await page.route('**/api/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    const method = req.method()

    if (path === '/api/sources' && method === 'GET') {
      return route.fulfill({ json: sources })
    }
    if (path === '/api/sources/trash' || path === '/api/source-groups' || path === '/api/notes' || path === '/api/diagnostics') {
      return route.fulfill({ json: [] })
    }
    if (path === '/api/convert/formats') {
      return route.fulfill({ json: { enabled: true, sources: ['html', 'htm', 'md'], ingestTargets: ['html', 'md'], downloadTargets: ['md'] } })
    }
    if (path === '/api/import' && method === 'GET') {
      return route.fulfill({ json: [] })
    }
    if (path === '/api/library/orig-src-a/chapters' && method === 'GET') {
      return route.fulfill({
        json: {
          pages: [
            {
              id: 'same-page-id',
              sourceId: 'orig-src-a',
              snapshotFolder: 'orig-src-a',
              parentId: null,
              title: '交互页A',
              slug: 'index',
              order: 0,
              pageType: 'article',
              originalUrl: 'file:///index.html',
              localPath: 'pages/same-page-id.html',
              hasOriginalHtml: true,
              preferOriginalHtml: true,
              edited: false,
              revision: activeOriginalVersion,
            },
          ],
          trash: [],
        },
      })
    }
    if (path === '/api/library/orig-src-b/chapters' && method === 'GET') {
      return route.fulfill({
        json: {
          pages: [
            {
              id: 'same-page-id',
              sourceId: 'orig-src-b',
              snapshotFolder: 'orig-src-b',
              parentId: null,
              title: '交互页B',
              slug: 'index',
              order: 0,
              pageType: 'article',
              originalUrl: 'file:///index.html',
              localPath: 'pages/same-page-id.html',
              hasOriginalHtml: true,
              preferOriginalHtml: true,
              edited: false,
              revision: 1,
            },
          ],
          trash: [],
        },
      })
    }
    if (path === '/api/library/orig-src-a/chapters/same-page-id/original-html' && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlA() })
    }
    if (path === '/api/library/orig-src-b/chapters/same-page-id/original-html' && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlB })
    }
    if (path.endsWith('/state')) {
      return route.fulfill({ json: { state: { note: '', progress: 0, bookmarked: false, review_flag: false, plan: [] } } })
    }
    if (path.endsWith('/states')) {
      return route.fulfill({ json: { states: {} } })
    }
    if (path === '/api/review/summary') {
      return route.fulfill({ json: { dueCount: 0, totalCount: 0 } })
    }
    if (path === '/api/vocabulary') {
      return route.fulfill({ json: { items: [], total: 0 } })
    }
    if (path === '/api/auto-backup/status') {
      return route.fulfill({ json: { enabled: false, dirty: false, snapshots: [] } })
    }
    if (path === '/api/system/lock-status') {
      return route.fulfill({ json: { locked: false, readOnly: false } })
    }
    return route.fulfill({ json: {} })
  })

  await page.route('**/content/**', async route => {
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<p>精简快照</p>' })
  })

  await page.goto('/')
  const iframe = page.locator('iframe.original-html-frame')
  await expect(iframe).toBeVisible()
  // Default zero-script sandbox
  await expect(iframe).toHaveAttribute('sandbox', '')
  const frameA = page.frameLocator('iframe.original-html-frame')
  await expect(frameA.locator('#marker')).toHaveText('SOURCE_A_V1')
  await expect(frameA.locator('#marker')).not.toHaveAttribute('data-script-ran', 'yes')
  // Offline CSP must be injected into real <head> (outside comment) and block the external image probe
  const srcdocA = (await iframe.getAttribute('srcdoc')) || ''
  const srcdocWithoutComments = srcdocA.replace(/<!--[\s\S]*?-->/g, '')
  expect(srcdocWithoutComments).toMatch(/<head[^>]*>\s*<meta http-equiv="Content-Security-Policy"/i)
  expect(blockedLeakRequests).toEqual([])

  // User opts in to inline scripts on Source A
  const toggleBtn = page.locator('[data-sandbox-scripts-toggle]')
  await expect(toggleBtn).toBeVisible()
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
  await toggleBtn.click()
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
  await expect(frameA.locator('#marker')).toHaveAttribute('data-script-ran', 'yes')
  // Even with scripts enabled, CSP still blocks external leak request
  expect(blockedLeakRequests).toEqual([])

  // Switch to Source B which has the EXACT SAME pageId ('same-page-id')!
  await page.getByRole('button', { name: /资料管理/ }).click()
  const dialog = page.locator('dialog.library-dialog[open]')
  await expect(dialog).toBeVisible()
  const cardB = dialog.locator('.source-card', { hasText: '原版HTML源B' })
  await expect(cardB).toBeVisible()
  await cardB.getByRole('button', { name: /阅读|打开|切换/ }).first().click()
  await expect(dialog).not.toBeVisible()

  // Script opt-in MUST have reset to false (zero-script sandbox) on Source B!
  await expect(iframe).toBeVisible()
  await expect(iframe).toHaveAttribute('sandbox', '')
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
  const frameB = page.frameLocator('iframe.original-html-frame')
  await expect(frameB.locator('#marker')).toHaveText('SOURCE_B_SAME_PAGE_ID')
  await expect(frameB.locator('#marker')).not.toHaveAttribute('data-script-ran', 'yes')
})
