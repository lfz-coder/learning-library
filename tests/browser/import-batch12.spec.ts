import { test, expect, type Page } from '@playwright/test'

const SOURCE = {
  id: 'rich-src',
  name: 'PixCake云协同与影楼生态图',
  homepage: '',
  description: '上传文件导入',
  kind: 'file',
  crawlPattern: '',
  enabled: true,
  imported: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}

const RICH_ORIGINAL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0;url=https://evil.example/leak" />
  <style>
    body { margin: 0; padding: 20px; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
    .banner { padding: 12px 16px; border-radius: 10px; background: linear-gradient(135deg, #1d4ed8, #0f766e); margin-bottom: 16px; }
    #app { font-weight: 600; margin-top: 8px; color: #fde68a; }
    svg { width: 100%; max-width: 560px; height: auto; display: block; border-radius: 10px; background: #1e293b; }
  </style>
</head>
<body>
  <div class="banner">
    <strong>PixCake 云协同生态架构（原版沙箱）</strong>
    <div id="app"></div>
  </div>
  <svg viewBox="0 0 420 120" xmlns="http://www.w3.org/2000/svg">
    <rect x="12" y="16" width="160" height="84" rx="12" fill="#2563eb" />
    <foreignObject x="20" y="26" width="144" height="64">
      <div xmlns="http://www.w3.org/1999/xhtml" style="color:#fff;font-size:14px;line-height:1.4;">
        摄影师端 · 实时联机修图
      </div>
    </foreignObject>
    <rect x="240" y="16" width="164" height="84" rx="12" fill="#0d9488" />
    <foreignObject x="248" y="26" width="148" height="64">
      <div xmlns="http://www.w3.org/1999/xhtml" style="color:#fff;font-size:14px;line-height:1.4;">
        影楼云协同 · 客户选片交付
      </div>
    </foreignObject>
    <line x1="172" y1="58" x2="240" y2="58" stroke="#93c5fd" stroke-width="3" />
  </svg>
  <script>
    const el = document.getElementById('app');
    let parentBlocked = false;
    try {
      void window.parent.document.title;
    } catch {
      parentBlocked = true;
    }
    el.textContent = parentBlocked ? '交互脚本正常 · 沙箱隔离已生效' : 'ERROR_NOT_ISOLATED';
  </script>
</body>
</html>`

const SANITIZED_RICH_SNAPSHOT = `<div id="app"></div>
<p>PixCake 云协同精简批注正文，支持划词高亮与笔记记录。</p>
<div class="mermaid">graph LR
  A[摄影师端] --> B[云端协同]
  B --> C[影楼交付]</div>`

const STRICT_CSP =
  "default-src 'none'; style-src 'unsafe-inline' 'self' data:; img-src 'self' data: blob:; " +
  "font-src 'self' data:; media-src 'self' data: blob:; script-src 'unsafe-inline'; " +
  "connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'"

interface StubState {
  richEdited: boolean
  richBody: string
  richRevision: number
  richHistoryCount: number
  brokenShouldRecover: boolean
  brokenFetches: number
}

function createInitialPages(state: StubState) {
  return [
    {
      id: 'p-rich',
      sourceId: 'rich-src',
      parentId: null,
      title: 'PixCake云协同与影楼生态图',
      slug: 'pixcake',
      order: 0,
      pageType: 'article',
      originalUrl: 'file:///PixCake.html',
      localPath: 'pages/p-rich.html',
      hasOriginalHtml: true,
      preferOriginalHtml: !state.richEdited,
      edited: state.richEdited,
      revision: state.richRevision,
      historyCount: state.richHistoryCount,
    },
    {
      id: 'p-broken',
      sourceId: 'rich-src',
      parentId: null,
      title: '快照缺失章节',
      slug: 'broken',
      order: 1,
      pageType: 'article',
      originalUrl: 'file:///broken.html',
      localPath: 'pages/p-broken.html',
    },
    {
      id: 'p-healthy',
      sourceId: 'rich-src',
      parentId: null,
      title: '正常可切换章节',
      slug: 'healthy',
      order: 2,
      pageType: 'article',
      originalUrl: 'file:///healthy.html',
      localPath: 'pages/p-healthy.html',
    },
  ]
}

async function mountStubs(page: Page, state: StubState) {
  await page.route('**/api/**', async route => {
    const req = route.request()
    const method = req.method()
    const url = new URL(req.url())
    const p = url.pathname
    if (p.startsWith('/api/chapter-order/')) return route.fulfill({ json: { descending: false } })
    if (p === '/api/sources') return route.fulfill({ json: [SOURCE] })
    if (p === '/api/sources/trash') return route.fulfill({ json: [] })
    if (p === '/api/source-groups') return route.fulfill({ json: [] })
    if (p === '/api/import') return route.fulfill({ json: [] })
    if (p === '/api/metrics') return route.fulfill({ json: { requests: 0, pages: 3, assets: 0, errors: 0, workers: 0, queueDepth: 0, tasks: 0 } })
    if (p === '/api/diagnostics') return route.fulfill({ json: [] })
    if (p === '/api/review/summary') return route.fulfill({ json: { dueTotal: 0, dueCloze: 0, dueChapter: 0, dueVocab: 0, totalCloze: 0, totalChapter: 0, totalVocab: 0 } })
    if (p === '/api/notes') return route.fulfill({ json: [] })
    if (p === '/api/sources/rich-src/states') return route.fulfill({ json: { states: [] } })
    if (p === '/api/sources/rich-src/frameworks') return route.fulfill({ json: { frameworks: [] } })
    if (p === '/api/search') {
      const q = url.searchParams.get('q') || ''
      return route.fulfill({
        json: {
          query: q,
          indexing: false,
          counts: { all: 1, chapter: 1, note: 0, page_note: 0 },
          items: [
            {
              docType: 'chapter',
              sourceId: 'rich-src',
              pageId: 'p-rich',
              itemId: 'p-rich',
              title: 'PixCake云协同与影楼生态图',
              sourceName: SOURCE.name,
              snippet: 'PixCake 云协同精简批注正文',
              score: 1,
            },
          ],
        },
      })
    }
    if (p === '/api/convert/formats') {
      const ext = url.searchParams.get('ext')
      if (!ext) {
        return route.fulfill({
          json: {
            enabled: true,
            sources: ['docx', 'pdf', 'epub', 'md', 'markdown', 'html', 'htm', 'drawio'],
            ingestTargets: ['html', 'md'],
            downloadTargets: ['pdf', 'docx', 'epub', 'txt', 'html', 'md'],
          },
        })
      }
      const supported = ['docx', 'pdf', 'epub', 'md', 'markdown', 'html', 'htm', 'drawio'].includes(ext)
      return route.fulfill({
        json: {
          ext,
          format: ext,
          name: ext.toUpperCase(),
          enabled: true,
          source: 'builtin',
          targets: supported
            ? [
                { id: 'html', label: 'HTML', mode: 'ingest' },
                { id: 'md', label: 'MD', mode: 'ingest' },
                { id: 'pdf', label: 'PDF', mode: 'download' },
              ]
            : [],
        },
      })
    }
    if (p === '/api/library/rich-src/chapters') {
      return route.fulfill({ json: { pages: createInitialPages(state), trash: [] } })
    }
    if (p === '/api/library/rich-src/chapters/p-rich' && method === 'GET') {
      return route.fulfill({ json: { body: state.richBody, revision: state.richRevision } })
    }
    if (p === '/api/library/rich-src/chapters/p-rich' && method === 'PUT') {
      const data = JSON.parse(req.postData() || '{}')
      state.richEdited = true
      state.richBody = data.body || '<p>已保存的新正文</p>'
      state.richRevision += 1
      state.richHistoryCount += 1
      return route.fulfill({ json: { id: 'p-rich', revision: state.richRevision } })
    }
    if (p === '/api/library/rich-src/chapters/p-rich/history' && method === 'GET') {
      return route.fulfill({
        json: {
          items: [
            {
              id: 101,
              revision: 1,
              origin: 'manual_edit',
              title: 'PixCake云协同与影楼生态图',
              createdAt: new Date(Date.now() - 60_000).toISOString(),
              charCount: 30,
            },
          ],
        },
      })
    }
    if (p === '/api/library/rich-src/chapters/p-rich/history/101' && method === 'GET') {
      return route.fulfill({
        json: {
          id: 101,
          revision: 1,
          origin: 'manual_edit',
          title: 'PixCake云协同与影楼生态图',
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          charCount: 30,
          body: '<p>历史恢复后的正文内容</p>',
        },
      })
    }
    if (p === '/api/library/rich-src/chapters/p-rich/history/101/restore' && method === 'POST') {
      state.richEdited = true
      state.richBody = '<p>历史恢复后的正文内容</p>'
      state.richRevision += 1
      return route.fulfill({
        json: {
          id: 'p-rich',
          pageId: 'p-rich',
          title: 'PixCake云协同与影楼生态图',
          revision: state.richRevision,
        },
      })
    }
    if (p === '/api/library/rich-src/chapters/p-rich/original-html') {
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': STRICT_CSP,
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
        body: RICH_ORIGINAL_HTML,
      })
    }
    if (p.endsWith('/state')) return route.fulfill({ json: { state: null } })
    return route.fulfill({ status: 404, json: { error: 'Not stubbed: ' + p } })
  })

  await page.route('**/content/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/pages/p-rich.html')) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: SANITIZED_RICH_SNAPSHOT })
    }
    if (url.pathname.endsWith('/pages/p-broken.html')) {
      state.brokenFetches += 1
      if (state.brokenShouldRecover) {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<article><p>重试后快照已恢复成功。</p></article>' })
      }
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found"}' })
    }
    if (url.pathname.endsWith('/pages/p-healthy.html')) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<article><p>正常章节正文内容已加载。</p></article>' })
    }
    return route.fulfill({ status: 404, body: '' })
  })
}

test('H-1 zero-script default srcdoc sandbox + opt-in scripts, H-8 edit/search switch, retry-snapshot, and M-6 error retry button', async ({ page }) => {
  const state: StubState = {
    richEdited: false,
    richBody: SANITIZED_RICH_SNAPSHOT,
    richRevision: 1,
    richHistoryCount: 1,
    brokenShouldRecover: false,
    brokenFetches: 0,
  }
  await mountStubs(page, state)
  await page.goto('/')
  await expect(page.locator('.reading-app')).toBeVisible()

  // 1. H-1: Rich HTML opens in Original Sandbox View by default using srcdoc (no src/token!) and zero-script sandbox=""
  const iframe = page.locator('iframe.original-html-frame')
  await expect(iframe).toBeVisible()
  await expect(iframe).toHaveAttribute('sandbox', '')
  const srcAttr = await iframe.getAttribute('src')
  expect(srcAttr).toBeNull()
  const srcdocAttr = (await iframe.getAttribute('srcdoc')) || ''
  expect(srcdocAttr).toContain("script-src 'none'")
  expect(srcdocAttr).not.toMatch(/http-equiv\s*=\s*["']?refresh/i)
  expect(srcdocAttr).not.toContain('token=')

  const frameLoc = page.frameLocator('iframe.original-html-frame')
  await expect(frameLoc.locator('svg foreignObject')).toContainText(['摄影师端 · 实时联机修图', '影楼云协同 · 客户选片交付'])
  // Scripts must NOT have run while sandbox=""
  await expect(frameLoc.locator('#app')).toHaveText('')

  // User explicitly clicks "启用内嵌脚本" -> upgrades to sandbox="allow-scripts" (never allow-same-origin)
  const scriptToggle = page.locator('[data-sandbox-scripts-toggle]')
  await expect(scriptToggle).toBeVisible()
  await expect(scriptToggle).toContainText('启用内嵌脚本')
  await scriptToggle.click()
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
  await expect(frameLoc.locator('#app')).toContainText('交互脚本正常 · 沙箱隔离已生效')

  // Clicking toggle again returns to zero-script sandbox=""
  await scriptToggle.click()
  await expect(iframe).toHaveAttribute('sandbox', '')
  await expect(frameLoc.locator('#app')).toHaveText('')

  // 2. H-8: Global search jump while on Original View automatically switches to Annotated View and highlights hit
  await page.keyboard.press('ControlOrMeta+k')
  const paletteInput = page.locator('.cmdk-input')
  await expect(paletteInput).toBeVisible()
  await paletteInput.fill('精简批注')
  const firstHit = page.locator('.cmdk-item', { hasText: 'PixCake云协同与影楼生态图' }).first()
  await expect(firstHit).toBeVisible()
  await firstHit.click()
  await expect(iframe).toBeHidden()
  await expect(page.locator('.reader .snapshot')).toContainText('PixCake 云协同精简批注正文')
  await expect(page.locator('.reader .snapshot .rich-mermaid.is-rendered svg')).toBeVisible({ timeout: 15_000 })

  // 3. H-8: Switch back to Original View, then restore history -> stays in Annotated View showing restored content
  await page.locator('[data-html-view="original"]').click()
  await expect(iframe).toBeVisible()
  await page.locator('.chapter-pill-btn.is-history').click()
  const historyDialog = page.getByRole('dialog', { name: '章节历史版本' })
  await expect(historyDialog).toBeVisible()
  const restoreBtn = historyDialog.locator('[data-testid="history-restore-btn"]')
  await expect(restoreBtn).toBeEnabled()
  await restoreBtn.click()
  const confirmBtn = page.getByRole('button', { name: '确认恢复' })
  await expect(confirmBtn).toBeVisible()
  await confirmBtn.click()
  await expect(iframe).toBeHidden()
  await expect(page.locator('.reader .snapshot')).toContainText('历史恢复后的正文内容')

  // 4. Snapshot error isolation + retry-snapshot button recovers cleanly
  await page.locator('.tree-row', { hasText: '快照缺失章节' }).click()
  await expect(page.locator('.snapshot-error-card')).toBeVisible()
  await expect(page.locator('.tree-error')).toHaveCount(0)
  await expect(page.locator('.tree-row', { hasText: '正常可切换章节' })).toBeVisible()
  const editBtn = page.getByRole('button', { name: '编辑章节' })
  await expect(editBtn).toBeEnabled()

  // Click retry-snapshot button after recovering stub -> snapshot renders
  state.brokenShouldRecover = true
  await page.locator('.snapshot-error-card').getByRole('button', { name: '重新加载' }).click()
  await expect(page.locator('.snapshot-error-card')).toBeHidden()
  await expect(page.locator('.reader .snapshot')).toContainText('重试后快照已恢复成功。')

  // Can switch cleanly to healthy chapter
  await page.locator('.tree-row', { hasText: '正常可切换章节' }).click()
  await expect(page.locator('.reader .snapshot')).toContainText('正常章节正文内容已加载。')

  // 5. M-6: Validation failure on file drop enters error state WITHOUT rendering a dead retry button
  await page.evaluate(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['unsupported binary'], 'archive.exe', { type: '' }))
    ;(window as unknown as { __dtBad: DataTransfer }).__dtBad = transfer
    document.body.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, clientX: 500, clientY: 300, dataTransfer: transfer }))
    document.body.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: 500, clientY: 300, dataTransfer: transfer }))
  })
  const card = page.locator('.file-drop-card')
  await expect(card).toBeVisible()
  await expect(card.locator('[data-drop-format="hwpx"]')).toHaveCount(0)

  const htmlBox = await card.locator('[data-drop-format="html"]').boundingBox()
  expect(htmlBox).not.toBeNull()
  await page.evaluate(({ x, y }) => {
    const transfer = (window as unknown as { __dtBad: DataTransfer }).__dtBad
    document.body.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer }))
    document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer }))
  }, { x: htmlBox!.x + htmlBox!.width / 2, y: htmlBox!.y + htmlBox!.height / 2 })

  await expect(card).toHaveAttribute('data-phase', 'error')
  await expect(card.locator('.export-error-text')).toContainText('EXE')
  await expect(card.locator('.export-error-retry')).toHaveCount(0)
})

test('H-8 editing and saving a rich HTML chapter stays in Annotated view instead of bouncing back to Original iframe', async ({ page }) => {
  const state: StubState = {
    richEdited: false,
    richBody: SANITIZED_RICH_SNAPSHOT,
    richRevision: 1,
    richHistoryCount: 0,
    brokenShouldRecover: false,
    brokenFetches: 0,
  }
  await mountStubs(page, state)
  await page.goto('/')
  await expect(page.locator('iframe.original-html-frame')).toBeVisible()

  // Open chapter editor while viewing rich HTML in Original View
  await page.getByRole('button', { name: '编辑章节' }).click()
  const saveBtn = page.getByRole('button', { name: /保存修改|保存/ }).first()
  await expect(saveBtn).toBeVisible()

  // Type an edit into the editor and save
  const editable = page.locator('.editable-body, .ProseMirror, .cm-content').first()
  await expect(editable).toBeVisible()
  await editable.click()
  await page.keyboard.type(' 用户已保存的新修订内容')
  await saveBtn.click()

  // After save, ReaderPane MUST show Annotated View with saved content (NOT bounce back to Original iframe)
  await expect(page.locator('iframe.original-html-frame')).toBeHidden()
  await expect(page.locator('.reader .snapshot')).toBeVisible()
  await expect(page.locator('.reader .snapshot')).toContainText('用户已保存的新修订内容')

  // User can still manually switch to Original View side-by-side if desired
  await page.locator('[data-html-view="original"]').click()
  await expect(page.locator('iframe.original-html-frame')).toBeVisible()
})
