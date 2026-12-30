import { test, expect } from '@playwright/test'

const TWO_PAGE_XML = `<mxfile host="koma" version="1.1.0">
  <diagram id="pg-1" name="总览架构">
    <mxGraphModel dx="800" dy="500" grid="1" gridSize="10" page="1" pageScale="1" pageWidth="827" pageHeight="1169">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <object id="2" label="核心网关" link="data:page/id,pg-2">
          <mxCell style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
            <mxGeometry x="60" y="60" width="140" height="60" as="geometry"/>
          </mxCell>
        </object>
      </root>
    </mxGraphModel>
  </diagram>
  <diagram id="pg-2" name="存储引擎">
    <mxGraphModel dx="800" dy="500" grid="1" gridSize="10" page="1" pageScale="1" pageWidth="827" pageHeight="1169">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="3" value="SQLite WAL" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
          <mxGeometry x="80" y="80" width="140" height="60" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`

const PAGE1_SVG = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 200" width="400" height="200">
  <rect x="4" y="4" width="392" height="192" rx="10" fill="#ffffff" stroke="#334155" stroke-width="2"/>
  <a xlink:href="data:page/id,pg-2" data-test-drill="page2">
    <rect x="24" y="30" width="160" height="60" rx="8" fill="#dbeafe" stroke="#2563eb"/>
    <foreignObject x="24" y="30" width="160" height="60">
      <div xmlns="http://www.w3.org/1999/xhtml" style="display:flex;align-items:center;justify-content:center;height:100%;font-size:14px;color:#0f172a;">
        <span>下钻到存储引擎</span>
      </div>
    </foreignObject>
  </a>
  <a href="#target-anchor" data-test-drill="anchor">
    <rect x="210" y="30" width="160" height="60" rx="8" fill="#dcfce7" stroke="#16a34a"/>
    <text x="290" y="65" text-anchor="middle" font-size="14" fill="#0f172a">跳到页内锚点</text>
  </a>
</svg>`

const PAGE2_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180" width="360" height="180">
  <rect x="4" y="4" width="352" height="172" rx="10" fill="#f8fafc" stroke="#0f766e" stroke-width="2"/>
  <foreignObject x="20" y="50" width="320" height="80">
    <div xmlns="http://www.w3.org/1999/xhtml" style="text-align:center;font-size:16px;color:#0f172a;">
      <span>第二页：SQLite WAL 存储引擎</span>
    </div>
  </foreignObject>
</svg>`

async function checkExportedPages(fig: import('@playwright/test').Locator, request: import('@playwright/test').APIRequestContext) {
  const urls = (await fig.getAttribute('data-drawio-page-svgs'))!.split(',')
  expect(urls).toHaveLength(2)
  const first = await (await request.get(urls[0])).text()
  expect(first).toContain('核心网关')
  expect(first).toContain('data:page/id,pg-2')
  expect(await (await request.get(urls[1])).text()).toContain('SQLite WAL')
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('learning-library:sound-enabled', '0')
    } catch { /* ignore */ }
  })
})

test('reading mode: 300% true vector redraw without scale blur, zero iframes, multi-page switch, link drill-down, lightbox, and themes', async ({ page, request }) => {
  // 1. Seed a real dual-file 2-page diagram via backend API
  const saveResp = await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      pageSvgs: [PAGE1_SVG, PAGE2_SVG],
      title: 'Koma 离线架构图',
      diagramId: 'fig-koma-arch',
    },
  })
  expect(saveResp.status()).toBe(201)
  const saved = await saveResp.json()
  expect(saved.pages).toBe(2)
  expect(saved.pageSvgs).toHaveLength(2)

  // 2. Create a chapter containing this rich-drawio figure + target anchor
  const figHtml = `
    <main>
      <h1>离线架构章节</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-title="Koma 离线架构图"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="2"
              data-drawio-page-svgs="${saved.pageSvgs.join(',')}"
              data-drawio-page-names="总览架构|存储引擎"
              data-drawio-page-ids="pg-1|pg-2">
        <div class="rich-drawio-canvas">
          <img src="${saved.svgUrl}" alt="Koma 离线架构图" loading="lazy" />
        </div>
        <figcaption class="rich-drawio-caption">Koma 离线架构图</figcaption>
      </figure>
      <div style="height: 900px"></div>
      <h2 id="target-anchor">目标锚点章节</h2>
    </main>
  `
  const chResp = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: 'DrawIO 阅读态测试', body: figHtml },
  })
  expect(chResp.ok()).toBeTruthy()
  const created = await chResp.json()

  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto('/')
  await page.getByRole('button', { name: 'DrawIO 阅读态测试' }).click()

  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toBeVisible()

  // Reading mode MUST NOT preload any iframe
  await expect(page.locator('iframe')).toHaveCount(0)

  // Wait for IntersectionObserver lazy hydration to mount inline <svg> with CJK <foreignObject>
  await expect(fig).toHaveAttribute('data-drawio-hydrated', '1')
  const inlineSvg = fig.locator('svg.rich-drawio-svg')
  await expect(inlineSvg).toBeVisible()
  await expect(inlineSvg).toContainText('下钻到存储引擎')
  await expect(inlineSvg.locator('foreignObject div span')).toHaveText('下钻到存储引擎')

  // Zoom to 300% (8 clicks of +25% from 100%) and verify Stage-2 true vector redraw (1200x600, NO scale() transform!)
  const zoomInBtn = fig.locator('button[data-drawio-action="zoom-in"]')
  for (let i = 0; i < 8; i++) {
    await zoomInBtn.click()
  }
  await expect(fig).toHaveAttribute('data-drawio-committed-zoom', '300')

  const vectorCheck = await fig.evaluate(el => {
    const svg = el.querySelector('svg.rich-drawio-svg') as SVGSVGElement | null
    const layer = el.querySelector('.rich-drawio-vector-layer') as HTMLElement | null
    return {
      svgWidth: svg?.getAttribute('width'),
      svgHeight: svg?.getAttribute('height'),
      layerTransform: layer?.style.transform || '',
      layerWillChange: layer?.style.willChange || '',
    }
  })
  expect(vectorCheck.svgWidth).toBe('1200')
  expect(vectorCheck.svgHeight).toBe('600')
  expect(vectorCheck.layerTransform).not.toContain('scale(')
  expect(vectorCheck.layerWillChange).toBe('')

  // Reset zoom to 100%
  await fig.locator('button[data-drawio-action="zoom-reset"]').click()
  await expect(fig).toHaveAttribute('data-drawio-committed-zoom', '100')

  // Multi-page zero-iframe switch via internal link drill-down (data:page/id,pg-2)
  await inlineSvg.locator('a[data-test-drill="page2"]').click()
  await expect(fig).toHaveAttribute('data-drawio-active-page', '1')
  await expect(fig.locator('svg.rich-drawio-svg')).toContainText('第二页：SQLite WAL 存储引擎')
  await expect(page.locator('iframe')).toHaveCount(0)

  // Switch back to page 0 via tab bar
  await fig.locator('button.rich-drawio-tab[data-drawio-page-index="0"]').click()
  await expect(fig).toHaveAttribute('data-drawio-active-page', '0')

  // Open fullscreen lightbox, zoom inside lightbox, and close via Escape (verifying clean unmount)
  await fig.locator('button[data-drawio-action="fullscreen"]').click()
  const lightbox = page.locator('[data-drawio-lightbox="1"]')
  await expect(lightbox).toBeVisible()
  await lightbox.locator('button[data-drawio-action="lb-zoom-in"]').click()
  await expect(lightbox).toHaveAttribute('data-drawio-committed-zoom', '125')
  await page.keyboard.press('Escape')
  await expect(lightbox).toHaveCount(0)

  // Verify dark theme auto-invert & 24-theme switching compatibility
  await page.getByRole('button', { name: '阅读设置' }).click()
  const komaCat = page.locator('.settings-panel .theme-cat[data-theme-category="koma"] .theme-cat-header')
  if ((await komaCat.getAttribute('aria-expanded')) !== 'true') {
    await komaCat.click()
  }
  await page.locator('button[data-theme-option="koma-night"]').click()
  await expect(fig).toHaveClass(/is-dark-invert/)
  // Toggle per-diagram dark invert off
  await fig.locator('button[data-drawio-action="toggle-invert"]').click()
  await expect(fig).not.toHaveClass(/is-dark-invert/)

  // Clean up test chapter
  await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
})

test('fullscreen offline draw.io editor: loads same-origin offline webapp, saves dual files, hot-updates chapter, and unmounts iframe on close', async ({ page, request }) => {
  // Block any accidental external network requests to guarantee 100% offline draw.io operation
  const externalRequests: string[] = []
  await page.route('**/*', route => {
    const url = route.request().url()
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) {
      externalRequests.push(url)
      return route.abort()
    }
    return route.continue()
  })

  // Seed a diagram + chapter
  const saveResp = await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      pageSvgs: [PAGE1_SVG, PAGE2_SVG],
      title: '可编辑离线图',
      diagramId: 'fig-edit-e2e',
    },
  })
  expect(saveResp.status()).toBe(201)
  const saved = await saveResp.json()

  const figHtml = `
    <main>
      <h1>编辑闭环测试</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-title="可编辑离线图"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="2"
              data-drawio-page-svgs="${saved.pageSvgs.join(',')}"
              data-drawio-page-names="总览架构|存储引擎"
              data-drawio-page-ids="pg-1|pg-2">
        <div class="rich-drawio-canvas"><img src="${saved.svgUrl}" alt="可编辑离线图" /></div>
        <figcaption class="rich-drawio-caption">可编辑离线图</figcaption>
      </figure>
    </main>
  `
  const chResp = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: 'DrawIO 离线编辑闭环', body: figHtml },
  })
  expect(chResp.ok()).toBeTruthy()
  const created = await chResp.json()

  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto('/')
  await page.getByRole('button', { name: 'DrawIO 离线编辑闭环' }).click()

  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toBeVisible()

  await page.route('**/vendor/drawio/index.html*', route =>
    route.fulfill({ status: 503, contentType: 'text/plain', body: 'offline' }), { times: 1 })
  // Click "编辑图表" in reading mode
  await fig.locator('button[data-drawio-action="edit"]').click()

  const modal = page.locator('[data-drawio-editor-modal="1"]')
  await expect(modal).toBeVisible()
  const alert = modal.getByRole('alert')
  await expect(alert).toContainText('加载失败')
  await expect(alert).not.toContainText(/npm|prepare:drawio|python/i)
  await modal.getByRole('button', { name: '重试' }).click()
  const iframe = modal.locator('iframe.drawio-editor-iframe')
  await expect(iframe).toBeVisible()
  const srcAttr = await iframe.getAttribute('src')
  expect(srcAttr).toContain('/vendor/drawio/index.html')
  expect(srcAttr).toContain('offline=1')
  expect(srcAttr).toContain('stealth=1')

  // Wait for offline draw.io engine to complete configure -> init -> load handshake
  const saveBtn = modal.locator('button[data-drawio-modal-save="1"]')
  await expect(saveBtn).toBeEnabled({ timeout: 25_000 })

  // Update title and save via draw.io export -> POST /api/sources/d2l-zh/diagrams -> chapter PUT
  const titleInput = modal.locator('.drawio-editor-title-input')
  await titleInput.fill('离线编辑后新标题')
  await saveBtn.click()

  // Modal closes and iframe is completely unmounted from DOM
  await expect(modal).toHaveCount(0, { timeout: 20_000 })
  await expect(page.locator('iframe')).toHaveCount(0)

  // Hot-updated reading view reflects the new title
  await expect(page.locator('figure.rich-drawio .rich-drawio-title').first()).toHaveText('离线编辑后新标题')
  await checkExportedPages(page.locator('figure.rich-drawio').first(), request)
  expect(externalRequests).toEqual([])

  await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
})

test('silent background HD SVG render: MCP placeholder diagram auto-renders via hidden offline iframe, persists to backend, hot-updates chapter, and unmounts hidden iframe', async ({ page, request }) => {
  // 1. Seed a diagram WITHOUT SVG (simulating MCP save_diagram Scheme 1 -> placeholder SVG + needsClientRender=true)
  const saveResp = await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      title: 'MCP 静默补全架构图',
      diagramId: 'fig-mcp-silent',
    },
  })
  expect(saveResp.status()).toBe(201)
  const placeholder = await saveResp.json()
  expect(placeholder.needsClientRender).toBe(true)

  const figHtml = `
    <main>
      <h1>MCP 静默渲染测试</h1>
      <figure class="rich-drawio"
              data-drawio-id="${placeholder.diagramId}"
              data-drawio-title="MCP 静默补全架构图"
              data-drawio-src="${placeholder.drawioUrl}"
              data-drawio-svg="${placeholder.svgUrl}"
              data-drawio-pages="2"
              data-drawio-page-svgs="${placeholder.pageSvgs.join(',')}"
              data-drawio-page-names="总览架构|存储引擎"
              data-drawio-page-ids="pg-1|pg-2"
              data-drawio-needs-render="1">
        <div class="rich-drawio-canvas"><img src="${placeholder.svgUrl}" alt="MCP 静默补全架构图" /></div>
        <figcaption class="rich-drawio-caption">MCP 静默补全架构图</figcaption>
      </figure>
    </main>
  `
  const chResp = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: 'MCP 静默补全测试章', body: figHtml },
  })
  expect(chResp.ok()).toBeTruthy()
  const created = await chResp.json()

  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto('/')
  await page.getByRole('button', { name: 'MCP 静默补全测试章' }).click()

  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toBeVisible()

  // Wait for silent background render to finish, persist real SVG, and hot-update chapter (removing data-drawio-needs-render)
  await expect(fig).not.toHaveAttribute('data-drawio-needs-render', '1', { timeout: 30_000 })

  // Verify the hidden iframe has been completely unmounted from the DOM to release memory
  await expect(page.locator('iframe[data-drawio-silent-iframe="1"]')).toHaveCount(0)
  await expect(page.locator('iframe')).toHaveCount(0)

  // Verify the persisted chapter body on backend now has real rendered SVGs and no needs-render flag
  const updatedCh = await request.get(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
  expect(updatedCh.ok()).toBeTruthy()
  const updatedJson = await updatedCh.json()
  expect(String(updatedJson.body || '')).not.toContain('data-drawio-needs-render="1"')
  expect(String(updatedJson.body || '')).not.toContain(placeholder.svgUrl)
  await checkExportedPages(fig, request)

  await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
})

test('mobile touch gestures: pan-y unzoomed, Pointer Events pinch to 300% + single-finger pan + 120ms true SVG redraw, lightbox back-key close, touch targets & zero tap-highlight', async ({ page, request }) => {
  const saveResp = await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      pageSvgs: [PAGE1_SVG, PAGE2_SVG],
      title: '移动端触控矢量图',
      diagramId: 'fig-mobile-touch',
    },
  })
  expect(saveResp.status()).toBe(201)
  const saved = await saveResp.json()

  const figHtml = `
    <main>
      <h1>移动端触控测试</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-title="移动端触控矢量图"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="2"
              data-drawio-page-svgs="${saved.pageSvgs.join(',')}"
              data-drawio-page-names="总览架构|存储引擎"
              data-drawio-page-ids="pg-1|pg-2">
        <div class="rich-drawio-canvas"><img src="${saved.svgUrl}" alt="移动端触控矢量图" /></div>
        <figcaption class="rich-drawio-caption">移动端触控矢量图</figcaption>
      </figure>
    </main>
  `
  const chResp = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: 'DrawIO 移动端触控测试', body: figHtml },
  })
  expect(chResp.ok()).toBeTruthy()
  const created = await chResp.json()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  // On mobile viewport, open TOC drawer via bottom nav "目录" then click chapter
  const mobileTocBtn = page.locator('.mobile-bottom-nav button', { hasText: '目录' })
  if (await mobileTocBtn.isVisible()) {
    await mobileTocBtn.click()
  }
  await page.getByRole('button', { name: 'DrawIO 移动端触控测试' }).click()

  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toBeVisible()
  await expect(fig).toHaveAttribute('data-drawio-hydrated', '1')

  const viewport = fig.locator('.rich-drawio-viewport')
  // 1. Unzoomed state MUST keep touch-action: pan-y so vertical page scrolling is never blocked
  await expect(viewport).toHaveAttribute('data-drawio-touch-action', 'pan-y')

  // 2. Touch targets >= 36px & zero tap-highlight blue flash on buttons/tabs
  const mobileUiMetrics = await fig.evaluate(el => {
    const editBtn = el.querySelector('button[data-drawio-action="edit"]') as HTMLElement | null
    const tabBtn = el.querySelector('button.rich-drawio-tab') as HTMLElement | null
    const editRect = editBtn?.getBoundingClientRect()
    const tabRect = tabBtn?.getBoundingClientRect()
    return {
      editHeight: editRect?.height ?? 0,
      tabHeight: tabRect?.height ?? 0,
      editTapHighlight: editBtn ? getComputedStyle(editBtn).getPropertyValue('-webkit-tap-highlight-color') : '',
      tabTapHighlight: tabBtn ? getComputedStyle(tabBtn).getPropertyValue('-webkit-tap-highlight-color') : '',
    }
  })
  expect(mobileUiMetrics.editHeight).toBeGreaterThanOrEqual(36)
  expect(mobileUiMetrics.tabHeight).toBeGreaterThanOrEqual(36)
  expect(mobileUiMetrics.editTapHighlight).toBe('rgba(0, 0, 0, 0)')
  expect(mobileUiMetrics.tabTapHighlight).toBe('rgba(0, 0, 0, 0)')

  // On narrow screens the initial fit is smaller than native size.
  await fig.locator('[data-drawio-action="actual"]').click()
  await expect(fig).toHaveAttribute('data-drawio-committed-zoom', '100')
  // 3. Simulate two-finger Pointer Events pinch-to-zoom from 100% -> 300% (distance 60 -> 180)
  await viewport.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const fire = (type: string, pointerId: number, x: number, y: number) => {
      el.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: 'touch',
        isPrimary: pointerId === 101,
        clientX: x,
        clientY: y,
      }))
    }
    fire('pointerdown', 101, cx - 30, cy)
    fire('pointerdown', 102, cx + 30, cy)
    fire('pointermove', 101, cx - 90, cy)
    fire('pointermove', 102, cx + 90, cy)
    fire('pointerup', 101, cx - 90, cy)
    fire('pointerup', 102, cx + 90, cy)
  })

  // Zoomed > 100% switches to touch-action: none and commits 300% true vector redraw after 120ms
  await expect(viewport).toHaveAttribute('data-drawio-touch-action', 'none')
  await expect(fig).toHaveAttribute('data-drawio-committed-zoom', '300')

  const afterPinch = await fig.evaluate(el => {
    const svg = el.querySelector('svg.rich-drawio-svg') as SVGSVGElement | null
    const layer = el.querySelector('.rich-drawio-vector-layer') as HTMLElement | null
    return {
      svgWidth: svg?.getAttribute('width'),
      svgHeight: svg?.getAttribute('height'),
      layerTransform: layer?.style.transform || '',
    }
  })
  expect(afterPinch.svgWidth).toBe('1200')
  expect(afterPinch.svgHeight).toBe('600')
  expect(afterPinch.layerTransform).not.toContain('scale(')

  // 4. Simulate single-finger pan while zoomed > 100%
  await viewport.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const fire = (type: string, x: number, y: number) => {
      el.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 201,
        pointerType: 'touch',
        isPrimary: true,
        clientX: x,
        clientY: y,
      }))
    }
    fire('pointerdown', cx, cy)
    fire('pointermove', cx + 45, cy - 30)
    fire('pointerup', cx + 45, cy - 30)
  })

  await expect(fig.locator('.rich-drawio-vector-layer')).toHaveAttribute('data-drawio-pan','45,-30')
  const panState = await fig.locator('.rich-drawio-vector-layer').evaluate(el => ({
    panAttr: (el as HTMLElement).dataset.drawioPan || '',
    transform: (el as HTMLElement).style.transform || '',
  }))
  expect(panState.panAttr).toBe('45,-30')
  expect(panState.transform).toMatch(/translate3d\(45(?:\.0)?px,\s*-30(?:\.0)?px,\s*0(?:px)?\)/)

  // 5. Open fullscreen lightbox, pinch-zoom to 200%, and close via Android hardware back event
  await fig.locator('button[data-drawio-action="fullscreen"]').click()
  const lightbox = page.locator('[data-drawio-lightbox="1"]')
  await expect(lightbox).toBeVisible()
  await lightbox.locator('[data-drawio-action=lb-actual]').click()
  await lightbox.locator('.rich-drawio-lightbox-viewport').evaluate(el => {
    const rect = el.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const fire = (type: string, pointerId: number, x: number, y: number) => {
      el.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: 'touch',
        isPrimary: pointerId === 301,
        clientX: x,
        clientY: y,
      }))
    }
    fire('pointerdown', 301, cx - 40, cy)
    fire('pointerdown', 302, cx + 40, cy)
    fire('pointermove', 301, cx - 80, cy)
    fire('pointermove', 302, cx + 80, cy)
    fire('pointerup', 301, cx - 80, cy)
    fire('pointerup', 302, cx + 80, cy)
  })
  await expect(lightbox).toHaveAttribute('data-drawio-committed-zoom', '200')

  const backConsumed = await page.evaluate(() => {
    const ev = new CustomEvent('ll:close-mobile-overlay', { cancelable: true })
    return !window.dispatchEvent(ev)
  })
  expect(backConsumed).toBe(true)
  await expect(lightbox).toHaveCount(0)

  await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
})

test('mobile ui=min editor: auto switches to ui=min, zero tap-highlight, Android back-button dirty confirm guard', async ({ page, request }) => {
  const saveResp = await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      pageSvgs: [PAGE1_SVG, PAGE2_SVG],
      title: '移动端 ui=min 图表',
      diagramId: 'fig-mobile-uimin',
    },
  })
  expect(saveResp.status()).toBe(201)
  const saved = await saveResp.json()

  const figHtml = `
    <main>
      <h1>移动端编辑适配</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-title="移动端 ui=min 图表"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="1"
              data-drawio-page-svgs="${saved.svgUrl}">
        <div class="rich-drawio-canvas"><img src="${saved.svgUrl}" alt="移动端 ui=min 图表" /></div>
      </figure>
    </main>
  `
  const chResp = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: 'DrawIO 移动端 ui=min 测试', body: figHtml },
  })
  expect(chResp.ok()).toBeTruthy()
  const created = await chResp.json()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const mobileTocBtn = page.locator('.mobile-bottom-nav button', { hasText: '目录' })
  if (await mobileTocBtn.isVisible()) {
    await mobileTocBtn.click()
  }
  await page.getByRole('button', { name: 'DrawIO 移动端 ui=min 测试' }).click()

  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toBeVisible()
  await fig.locator('button[data-drawio-action="edit"]').click()

  const modal = page.locator('[data-drawio-editor-modal="1"]')
  await expect(modal).toBeVisible()
  await expect(modal).toHaveAttribute('data-drawio-ui', 'min')
  await expect(modal).toHaveAttribute('data-drawio-compact', '1')

  const iframe = modal.locator('iframe.drawio-editor-iframe')
  const srcAttr = await iframe.getAttribute('src')
  expect(srcAttr).toContain('ui=min')
  expect(srcAttr).toContain('offline=1')
  expect(srcAttr).toContain('stealth=1')

  // Verify zero tap-highlight on outer editor modal & action buttons
  const tapCheck = await modal.evaluate(el => {
    const saveBtn = el.querySelector('button[data-drawio-modal-save="1"]') as HTMLElement | null
    const closeBtn = el.querySelector('button[data-drawio-modal-close="1"]') as HTMLElement | null
    return {
      modalTap: getComputedStyle(el).getPropertyValue('-webkit-tap-highlight-color'),
      saveTap: saveBtn ? getComputedStyle(saveBtn).getPropertyValue('-webkit-tap-highlight-color') : '',
      closeTap: closeBtn ? getComputedStyle(closeBtn).getPropertyValue('-webkit-tap-highlight-color') : '',
      saveHeight: saveBtn?.getBoundingClientRect().height ?? 0,
    }
  })
  expect(tapCheck.modalTap).toBe('rgba(0, 0, 0, 0)')
  expect(tapCheck.saveTap).toBe('rgba(0, 0, 0, 0)')
  expect(tapCheck.closeTap).toBe('rgba(0, 0, 0, 0)')
  expect(tapCheck.saveHeight).toBeGreaterThanOrEqual(36)

  // Wait for offline engine ready, modify title to mark dirty, then trigger Android back-button event
  await expect(modal.locator('button[data-drawio-modal-save="1"]')).toBeEnabled({ timeout: 25_000 })
  await modal.locator('.drawio-editor-title-input').fill('未保存修改标题')

  const backConsumed = await page.evaluate(() => {
    const ev = new CustomEvent('ll:close-mobile-overlay', { cancelable: true })
    return !window.dispatchEvent(ev)
  })
  expect(backConsumed).toBe(true)

  // ConfirmDialog should appear; clicking "继续编辑" keeps editor open
  const confirmDialog = page.locator('dialog[open]')
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '继续编辑' }).click()
  await expect(modal).toBeVisible()

  // Trigger back again and confirm discard -> closes cleanly & unmounts iframe
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('ll:close-mobile-overlay', { cancelable: true }))
  })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '放弃并关闭' }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.locator('iframe')).toHaveCount(0)

  await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
})

test('memory stress test: 10 consecutive open/close cycles of draw.io editor leave 0 iframes, 0 leaked listeners, and stable heap', async ({ page, request }) => {
  test.setTimeout(180_000)

  // Track window addEventListener / removeEventListener net balance for editor-managed events
  await page.addInitScript(() => {
    const tracked = new Set(['message', 'popstate', 'll:close-mobile-overlay', 'keydown', 'resize'])
    const counts: Record<string, number> = {}
    const origAdd = window.addEventListener.bind(window)
    const origRemove = window.removeEventListener.bind(window)
    ;(window as unknown as Record<string, unknown>).__llTrackedListenerCounts = counts
    window.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (tracked.has(type)) counts[type] = (counts[type] || 0) + 1
      return origAdd(type, listener, options)
    } as typeof window.addEventListener
    window.removeEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      if (tracked.has(type)) counts[type] = (counts[type] || 0) - 1
      return origRemove(type, listener, options)
    } as typeof window.removeEventListener
  })

  const saveResp = await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      pageSvgs: [PAGE1_SVG],
      title: '内存压测架构图',
      diagramId: 'fig-mem-stress',
    },
  })
  expect(saveResp.status()).toBe(201)
  const saved = await saveResp.json()

  const figHtml = `
    <main>
      <h1>内存压测章节</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-title="内存压测架构图"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="1"
              data-drawio-page-svgs="${saved.svgUrl}">
        <div class="rich-drawio-canvas"><img src="${saved.svgUrl}" alt="内存压测架构图" /></div>
      </figure>
    </main>
  `
  const chResp = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: 'DrawIO 内存压测', body: figHtml },
  })
  expect(chResp.ok()).toBeTruthy()
  const created = await chResp.json()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const mobileTocBtn = page.locator('.mobile-bottom-nav button', { hasText: '目录' })
  if (await mobileTocBtn.isVisible()) {
    await mobileTocBtn.click()
  }
  await page.getByRole('button', { name: 'DrawIO 内存压测' }).click()

  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toBeVisible()

  const baselineListeners = await page.evaluate(() => ({
    ...((window as unknown as Record<string, Record<string, number>>).__llTrackedListenerCounts || {}),
  }))

  const heapSamplesMB: number[] = []
  const CYCLES = 10

  for (let i = 1; i <= CYCLES; i++) {
    await fig.locator('button[data-drawio-action="edit"]').click()
    const modal = page.locator('[data-drawio-editor-modal="1"]')
    await expect(modal).toBeVisible()
    await expect(modal.locator('button[data-drawio-modal-save="1"]')).toBeEnabled({ timeout: 25_000 })
    await modal.locator('button[data-drawio-modal-close="1"]').click()
    await expect(modal).toHaveCount(0)
    await expect(page.locator('iframe')).toHaveCount(0)

    const heapMB = await page.evaluate(() => {
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
      return mem ? Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 100) / 100 : -1
    })
    if (heapMB >= 0) heapSamplesMB.push(heapMB)
  }

  const finalListeners = await page.evaluate(() => ({
    ...((window as unknown as Record<string, Record<string, number>>).__llTrackedListenerCounts || {}),
  }))

  // Assert zero iframes remain
  await expect(page.locator('iframe')).toHaveCount(0)

  // Assert zero leaked window listeners across 10 open/close cycles
  for (const key of ['message', 'popstate', 'll:close-mobile-overlay', 'keydown', 'resize']) {
    expect(finalListeners[key] || 0).toBe(baselineListeners[key] || 0)
  }

  // Assert stable JS heap (if performance.memory exposed by Chromium)
  if (heapSamplesMB.length >= 2) {
    const warmBaseline = heapSamplesMB[1] ?? heapSamplesMB[0]
    const finalHeap = heapSamplesMB[heapSamplesMB.length - 1]
    const deltaMB = Math.round((finalHeap - warmBaseline) * 100) / 100
    console.log(`[drawio-memory-stress] 10 cycles heap(MB): samples=${JSON.stringify(heapSamplesMB)}, warmBaseline=${warmBaseline}MB, final=${finalHeap}MB, delta=${deltaMB}MB`)
    expect(deltaMB).toBeLessThan(80)
  }

  await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(created.id)}`)
})

test('late silent export cannot restore a deleted diagram or replace its neighbor', async ({page, request}) => {
  const saved = await (await request.post('/api/sources/d2l-zh/diagrams', {
    data: { xml: TWO_PAGE_XML, title: '旧图', diagramId: 'late' },
  })).json()
  const title = '静默导出并发删除'
  const body = `<figure class="rich-drawio" data-drawio-id="late" data-drawio-src="${saved.drawioUrl}" data-drawio-svg="${saved.svgUrl}" data-drawio-needs-render="1"><div class="rich-drawio-canvas"><img src="${saved.svgUrl}"></div></figure>`
  const {id} = await (await request.post('/api/library/d2l-zh/chapters', {data:{title, body}})).json()
  const url = '/api/library/d2l-zh/chapters/' + encodeURIComponent(id)
  const replacement = '<p>手工更新</p>'
  let replaced = false
  await page.route('**/api/sources/d2l-zh/diagrams', async route => {
    const response = await route.fetch()
    expect((await request.put(url, {data:{title,body:replacement}})).ok()).toBeTruthy()
    replaced = true
    await route.fulfill({response})
  })
  await page.goto('/')
  const read = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'GET' && replaced)
  await page.getByRole('button',{name:title}).click()
  await read
  await page.waitForTimeout(400)
  expect((await (await request.get(url)).json()).body).toBe(replacement)
  await request.delete(url)
})

test('large vector zoom samples animation frames and commits 400% without bitmap scaling', async ({page,request}) => {
  const cells = Array.from({length: 2000}, (_,i) =>
    `<g transform="translate(${(i%50)*100} ${Math.floor(i/50)*60})"><rect width="96" height="54" fill="#edf2fa"/><text x="5" y="28">节点${i}</text></g>`).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="2400" viewBox="0 0 5000 2400">${cells}</svg>`
  const saved = await (await request.post('/api/sources/d2l-zh/diagrams', {
    data: { xml:'<mxGraphModel><root/></mxGraphModel>', svg, title:'大图' },
  })).json()
  const title = '大图缩放采样'
  const body = `<figure class="rich-drawio" data-drawio-src="${saved.drawioUrl}" data-drawio-svg="${saved.svgUrl}"><div class="rich-drawio-canvas"><img src="${saved.svgUrl}"/></div></figure>`
  const {id} = await (await request.post('/api/library/d2l-zh/chapters',{data:{title,body}})).json()
  await page.goto('/')
  await page.getByRole('button',{name:title}).click()
  const fig = page.locator('figure.rich-drawio').first()
  await expect(fig).toHaveAttribute('data-drawio-hydrated','1')
  const stats = await fig.locator('.rich-drawio-viewport').evaluate(async el => {
    const times:number[] = []
    for (let i=0; i<=120; i++) {
      times.push(await new Promise<number>(resolve => requestAnimationFrame(resolve)))
      el.dispatchEvent(new WheelEvent('wheel',{ctrlKey:true,deltaY:i%24<12 ? -1 : 1,cancelable:true}))
    }
    const gaps = times.slice(1).map((t,i)=>t-times[i]).sort((a,b)=>a-b)
    const rect = el.getBoundingClientRect()
    for (let i=0;i<18;i++) el.dispatchEvent(new WheelEvent('wheel',{
      ctrlKey:true,deltaY:-120,cancelable:true,
      clientX:rect.left+el.clientWidth/2,clientY:rect.top+el.clientHeight/2,
    }))
    return {frames:gaps.length, fps:120000/(times[120]-times[0]), p95ms:gaps[113], maxMs:gaps[119]}
  })
  console.log('[drawio-zoom-rAF]',JSON.stringify(stats))
  await expect(fig).toHaveAttribute('data-drawio-committed-zoom','400')
  const inline = fig.locator('svg.rich-drawio-svg')
  await expect(inline.locator('text')).toHaveCount(2000)
  await expect(inline).toHaveAttribute('width','20000')
  await expect(inline).toHaveAttribute('height','9600')
  expect(await inline.evaluate(el=>el.getBoundingClientRect().width)).toBe(20000)
  expect(await fig.locator('.rich-drawio-vector-layer').evaluate(el=>el.style.transform)).not.toContain('scale(')
  await request.delete('/api/library/d2l-zh/chapters/' + encodeURIComponent(id))
})

test('silent export of an imported snapshot uses revision zero and preserves a concurrent edit', async ({ page, request }) => {
  const saved = await (await request.post('/api/sources/d2l-zh/diagrams', {
    data: {xml:TWO_PAGE_XML, title:'导入快照', diagramId:'snapshot'},
  })).json()
  const body = `<figure class="rich-drawio" data-drawio-id="snapshot" data-drawio-src="${saved.drawioUrl}" data-drawio-svg="${saved.svgUrl}" data-drawio-needs-render="1"><div class="rich-drawio-canvas"><img src="${saved.svgUrl}"></div></figure>`
  const list = '/api/library/d2l-zh/chapters'
  const url = list + '/snapshot'
  await page.route('**' + list, route => route.fulfill({json:{pages:[
    {id:'snapshot',sourceId:'d2l-zh',title:'导入快照',localPath:'snapshot.html',order:0},
  ],trash:[]}}))
  await page.route('**/content/d2l-zh/snapshot.html', route => route.fulfill({contentType:'text/html',body}))
  await page.route('**' + url, route => route.fulfill({status:409,json:{error:'并发编辑'}}))
  const write = page.waitForRequest(r=>r.url().endsWith(url) && r.method()==='PUT')
  await page.goto('/')
  const payload = (await write).postDataJSON()
  expect(payload.revision).toBe(0)
  expect(payload.body).not.toContain('data-drawio-needs-render')
  expect(payload.body).toContain('data-drawio-id="snapshot"')
  expect(payload).not.toHaveProperty('title')
  expect(payload).not.toHaveProperty('parentId')
  await expect(page.locator('iframe')).toHaveCount(0)
})

test('Markdown media insertion saves an editable diagram directive and renders the figure', async ({page,request}) => {
  const title = 'Markdown 图表插入'
  const {id} = await (await request.post('/api/library/d2l-zh/chapters',{data:{title,body:'<p>正文</p>'}})).json()
  const url = '/api/library/d2l-zh/chapters/' + encodeURIComponent(id)
  try {
    await page.goto('/')
    await page.getByRole('button',{name:title,exact:true}).click()
    await page.locator('.app-bar').getByRole('button',{name:'编辑章节'}).click()
    await page.getByRole('button',{name:'Markdown',exact:true}).click()
    await page.locator('.markdown-editor-wrap [aria-label="插入媒体"]').click()
    await page.locator('[data-insert-drawio-btn]').click()
    const modal = page.locator('[data-drawio-editor-modal]')
    await modal.locator('[data-drawio-modal-save]').click({timeout:15000})
    await expect(modal).toHaveCount(0,{timeout:15000})
    await page.getByRole('button',{name:'保存章节'}).click()
    await expect(page.locator('.snapshot figure.rich-drawio')).toHaveCount(1)
    const saved = (await (await request.get(url)).json()).body
    expect(saved).toContain(':::drawio{')
    expect(saved).toContain('.drawio')
  } finally {
    await request.delete(url)
  }
})

test('full-canvas HTML labels respect node bounds, drag threshold, anchored zoom and history', async ({page, request}) => {
  const svg = PAGE1_SVG.replace('x="24" y="30" width="160" height="60">',
    'x="0" y="0" width="100%" height="100%" style="pointer-events:all">')
    .replace('fill="#dbeafe" stroke="#2563eb"', 'fill="none" stroke="none"')
  const saved = await (await request.post('/api/sources/d2l-zh/diagrams', {
    data: {xml:TWO_PAGE_XML, pageSvgs:[svg, PAGE2_SVG], title:'透明链接'},
  })).json()
  const title = '图表命中测试'
  const body = `<figure class="rich-drawio" data-drawio-src="${saved.drawioUrl}"
    data-drawio-page-svgs="${saved.pageSvgs.join(',')}" data-drawio-page-ids="pg-1|pg-2">
    <div class="rich-drawio-canvas"><img src="${saved.svgUrl}"></div></figure>`
  const {id} = await (await request.post('/api/library/d2l-zh/chapters', {data:{title,body}})).json()
  await page.goto('/')
  await page.getByRole('button',{name:title}).click()
  const fig = page.locator('figure.rich-drawio').first()
  const viewport = fig.locator('.rich-drawio-viewport')
  const layer = fig.locator('.rich-drawio-vector-layer')
  const drawing = layer.locator('svg.rich-drawio-svg')
  await drawing.waitFor()
  const r = (await drawing.boundingBox())!
  await page.mouse.click(r.x + 300, r.y + 150)
  await page.mouse.move(r.x + 80, r.y + 50)
  await page.mouse.down()
  await page.mouse.move(r.x + 95, r.y + 60, {steps:3})
  await page.mouse.up()
  await expect(layer).toHaveAttribute('data-drawio-pan',/^1[456],(9|10|11)$/)
  const priorPan = (await layer.getAttribute('data-drawio-pan'))!
  await expect(fig).toHaveAttribute('data-drawio-active-page','0')
  await page.mouse.click(r.x + 90, r.y + 60)
  await expect(fig).toHaveAttribute('data-drawio-active-page','1')
  await expect(layer).toHaveAttribute('data-drawio-pan','0,0')
  await fig.locator('[data-drawio-action="back"]').click()
  await expect(layer).toHaveAttribute('data-drawio-pan',priorPan)
  const result = await viewport.evaluate(async el => {
    const svg = el.querySelector('svg')!
    const before = svg.getBoundingClientRect()
    const clientX = Math.round(before.x+100), clientY = Math.round(before.y+55)
    const scroll = el.dispatchEvent(new WheelEvent('wheel',{deltaY:100,cancelable:true}))
    el.dispatchEvent(new WheelEvent('wheel',{ctrlKey:true,clientX,clientY,deltaY:-100,cancelable:true}))
    await new Promise(r=>requestAnimationFrame(r))
    const mid = svg.getBoundingClientRect()
    await new Promise(r=>setTimeout(r,250))
    const after = svg.getBoundingClientRect()
    return {scroll, drift: Math.hypot(after.x-mid.x,after.y-mid.y),
      anchor: Math.hypot(after.x+(clientX-before.x)*after.width/before.width-clientX,
        after.y+(clientY-before.y)*after.height/before.height-clientY)}
  })
  expect(result.scroll).toBe(true)
  expect(result.anchor).toBeLessThan(0.1)
  expect(result.drift).toBeLessThan(0.1)
  await fig.locator('[data-drawio-action="fullscreen"]').click()
  const full = page.locator('.rich-drawio-lightbox')
  const surface = full.locator('.rich-drawio-lightbox-viewport')
  await surface.dispatchEvent('wheel',{deltaX:30,deltaY:0})
  await expect(full).toHaveAttribute('data-drawio-zoom','100')
  await expect(full.locator('.rich-drawio-vector-layer')).toHaveAttribute('data-drawio-pan','-30,0')
  await surface.dblclick({position:{x:8,y:8}})
  await expect(full.locator('.rich-drawio-vector-layer')).toHaveAttribute('data-drawio-pan','0,0')
  await page.keyboard.press('Escape')
  await request.delete('/api/library/d2l-zh/chapters/' + encodeURIComponent(id))
})

test('lazy release restores fallback far offscreen and mobile double-tap toggles zoom with soft bounds', async ({ page, request }) => {
  const saved = await (await request.post('/api/sources/d2l-zh/diagrams', {
    data: { xml: TWO_PAGE_XML, pageSvgs: [PAGE1_SVG, PAGE2_SVG], title: '按需释放与边界测试' },
  })).json()
  const title = 'DrawIO 按需释放与移动双击'
  const body = `
    <main>
      <h1>按需释放测试</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="2"
              data-drawio-page-svgs="${saved.pageSvgs.join(',')}"
              data-drawio-page-ids="pg-1|pg-2">
        <div class="rich-drawio-canvas"><img src="${saved.svgUrl}" alt="按需释放与边界测试" /></div>
      </figure>
      <div style="height: 3600px"></div>
      <p id="far-bottom">底部段落</p>
    </main>
  `
  const { id } = await (await request.post('/api/library/d2l-zh/chapters', { data: { title, body } })).json()
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    const mobileTocBtn = page.locator('.mobile-bottom-nav button', { hasText: '目录' })
    if (await mobileTocBtn.isVisible()) await mobileTocBtn.click()
    await page.getByRole('button', { name: title }).click()

    const fig = page.locator('figure.rich-drawio').first()
    await expect(fig).toHaveAttribute('data-drawio-hydrated', '1')
    const viewport = fig.locator('.rich-drawio-viewport')
    const layer = fig.locator('.rich-drawio-vector-layer')

    // Mobile double-tap blank zooms in 2x fit, extreme pan obeys soft boundary, double-tap resets
    const mobileCheck = await viewport.evaluate(async el => {
      const f = el.closest('figure')!
      const rect = el.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const fire = (type: string, pointerId: number, x: number, y: number) =>
        el.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y,
        }))
      const initZoom = Number(f.getAttribute('data-drawio-committed-zoom'))
      fire('pointerdown', 1, cx, cy); fire('pointerup', 1, cx, cy)
      await new Promise(r => setTimeout(r, 60))
      fire('pointerdown', 1, cx, cy); fire('pointerup', 1, cx, cy)
      await new Promise(r => setTimeout(r, 200))
      const zoomed = Number(f.getAttribute('data-drawio-committed-zoom'))
      const touchActionZoomed = el.getAttribute('data-drawio-touch-action')
      // Pan far right and check soft boundary keeps drawing overlapping viewport
      fire('pointerdown', 2, cx, cy)
      fire('pointermove', 2, cx + 2000, cy)
      fire('pointerup', 2, cx + 2000, cy)
      await new Promise(r => setTimeout(r, 180))
      const svgRect = el.querySelector('svg')!.getBoundingClientRect()
      const vpRect = el.getBoundingClientRect()
      const visibleOverlapX = Math.min(svgRect.right, vpRect.right) - Math.max(svgRect.left, vpRect.left)
      // Double-tap again resets to fit & 0,0
      fire('pointerdown', 3, cx, cy); fire('pointerup', 3, cx, cy)
      await new Promise(r => setTimeout(r, 60))
      fire('pointerdown', 3, cx, cy); fire('pointerup', 3, cx, cy)
      await new Promise(r => setTimeout(r, 200))
      return {
        initZoom,
        zoomed,
        touchActionZoomed,
        visibleOverlapX,
        resetZoom: Number(f.getAttribute('data-drawio-committed-zoom')),
        resetPan: el.querySelector('.rich-drawio-vector-layer')!.getAttribute('data-drawio-pan'),
        touchActionReset: el.getAttribute('data-drawio-touch-action'),
      }
    })
    expect(mobileCheck.zoomed).toBeGreaterThan(mobileCheck.initZoom)
    expect(mobileCheck.touchActionZoomed).toBe('none')
    expect(mobileCheck.visibleOverlapX).toBeGreaterThanOrEqual(40)
    expect(mobileCheck.resetZoom).toBe(mobileCheck.initZoom)
    expect(mobileCheck.resetPan).toBe('0,0')
    expect(mobileCheck.touchActionReset).toBe('pan-y')

    // Scroll far below (>1600px) -> inline SVG released, fallback img restored
    await page.locator('#far-bottom').scrollIntoViewIfNeeded()
    await expect(fig).not.toHaveAttribute('data-drawio-hydrated', '1', { timeout: 5000 })
    await expect(layer.locator('svg.rich-drawio-svg')).toHaveCount(0)
    await expect(layer.locator('img')).toHaveCount(1)

    // Scroll back -> re-hydrates inline SVG
    await fig.scrollIntoViewIfNeeded()
    await expect(fig).toHaveAttribute('data-drawio-hydrated', '1', { timeout: 5000 })
    await expect(layer.locator('svg.rich-drawio-svg')).toHaveCount(1)
  } finally {
    await request.delete('/api/library/d2l-zh/chapters/' + encodeURIComponent(id))
  }
})

test('portrait/short-window full viewport width, native light-dark() theme handling, and scrollable tab bar cues', async ({ page, request }) => {
  const PORTRAIT_ADAPTIVE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1363 1998" width="1363" height="1998" style="background: transparent; color-scheme: light dark;">
    <rect x="0" y="0" width="1363" height="120" style="fill: light-dark(rgb(240, 244, 248), rgb(24, 30, 42)); stroke: light-dark(rgb(15, 23, 42), rgb(226, 232, 240));"/>
    <foreignObject x="40" y="20" width="1280" height="80">
      <div xmlns="http://www.w3.org/1999/xhtml" style="color: light-dark(rgb(15, 23, 42), rgb(241, 245, 249)); font-size: 28px;">竖图自适应深浅色标题</div>
    </foreignObject>
  </svg>`
  const LANDSCAPE_LEGACY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1100" width="1600" height="1100">
    <rect x="8" y="8" width="1584" height="1084" fill="#ffffff" stroke="#334155" stroke-width="2"/>
    <text x="800" y="550" text-anchor="middle" font-size="36" fill="#0f172a">普通横图（无 light-dark）</text>
  </svg>`
  const pageNames = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 页 · 架构视图与模块明细`)
  const pageIds = Array.from({ length: 12 }, (_, i) => `p-${i + 1}`)
  const pageSvgs = Array.from({ length: 12 }, (_, i) => (i === 0 ? PORTRAIT_ADAPTIVE_SVG : LANDSCAPE_LEGACY_SVG))
  const saved = await (await request.post('/api/sources/d2l-zh/diagrams', {
    data: {
      xml: TWO_PAGE_XML,
      pageSvgs,
      pageNames,
      pageIds,
      title: '竖图全宽与自适应配色回归测试',
      diagramId: 'fig-viewport-adaptive-tabs',
    },
  })).json()
  const title = 'DrawIO 视口全宽与自适应深色回归'
  const body = `
    <main>
      <h1>${title}</h1>
      <figure class="rich-drawio"
              data-drawio-id="${saved.diagramId}"
              data-drawio-title="竖图全宽与自适应配色回归测试"
              data-drawio-src="${saved.drawioUrl}"
              data-drawio-svg="${saved.svgUrl}"
              data-drawio-pages="12"
              data-drawio-page-svgs="${saved.pageSvgs.join(',')}"
              data-drawio-page-names="${pageNames.join('|')}"
              data-drawio-page-ids="${pageIds.join('|')}">
        <div class="rich-drawio-canvas"><img src="${saved.svgUrl}" alt="竖图全宽与自适应配色回归测试" /></div>
      </figure>
    </main>
  `
  const { id } = await (await request.post('/api/library/d2l-zh/chapters', { data: { title, body } })).json()
  try {
    await page.setViewportSize({ width: 1440, height: 877 })
    await page.goto('/')
    await page.getByRole('button', { name: title }).click()

    const fig = page.locator('figure.rich-drawio').first()
    await expect(fig).toHaveAttribute('data-drawio-hydrated', '1')

    // 1. Both normal (1440x877) and short (1440x650) windows keep viewport width == canvas width across portrait & landscape pages and zoom modes
    for (const vp of [{ width: 1440, height: 877 }, { width: 1440, height: 650 }]) {
      await page.setViewportSize(vp)
      for (const pageIdx of [0, 1]) {
        await fig.locator(`button.rich-drawio-tab[data-drawio-page-index="${pageIdx}"]`).click()
        await expect(fig).toHaveAttribute('data-drawio-active-page', String(pageIdx))
        for (const action of ['zoom-fit', 'actual', 'zoom-in', 'zoom-fit'] as const) {
          await fig.locator(`button[data-drawio-action="${action}"]`).click()
          const metrics = await fig.evaluate(el => {
            const c = el.querySelector('.rich-drawio-canvas')!.getBoundingClientRect()
            const v = el.querySelector('.rich-drawio-viewport')!.getBoundingClientRect()
            const s = el.querySelector('svg.rich-drawio-svg')!.getBoundingClientRect()
            return {
              widthDiff: Math.abs(c.width - v.width),
              rightOverflow: s.right - v.right,
              leftOverflow: v.left - s.left,
            }
          })
          expect(metrics.widthDiff).toBeLessThanOrEqual(1)
          if (action === 'zoom-fit') {
            expect(metrics.rightOverflow).toBeLessThanOrEqual(1)
            expect(metrics.leftOverflow).toBeLessThanOrEqual(1)
          }
        }
      }
    }

    // 2. Adaptive light-dark() page 0 vs legacy page 1 under dark & light themes
    await page.setViewportSize({ width: 1440, height: 877 })
    await fig.locator('button.rich-drawio-tab[data-drawio-page-index="0"]').click()
    await expect(fig).toHaveAttribute('data-drawio-active-page', '0')
    await expect(fig).toHaveAttribute('data-drawio-adaptive', '1')

    await page.getByRole('button', { name: '阅读设置' }).click()
    const komaCat = page.locator('.settings-panel .theme-cat[data-theme-category="koma"] .theme-cat-header')
    if ((await komaCat.getAttribute('aria-expanded')) !== 'true') await komaCat.click()

    // Light theme -> color-scheme: light, no dark-invert
    await page.locator('button[data-theme-option="koma-paper"]').click()
    await expect(fig).not.toHaveClass(/is-dark-invert/)
    await expect(fig.locator('.rich-drawio-viewport')).toHaveAttribute('data-drawio-color-scheme', 'light')

    // Dark theme on adaptive page 0 -> color-scheme: dark, NO default is-dark-invert, filter: none
    await page.locator('button[data-theme-option="koma-night"]').click()
    await expect(fig).not.toHaveClass(/is-dark-invert/)
    await expect(fig.locator('.rich-drawio-viewport')).toHaveAttribute('data-drawio-color-scheme', 'dark')
    const darkAdaptiveCheck = await fig.evaluate(el => ({
      filter: getComputedStyle(el.querySelector('.rich-drawio-vector-layer')!).filter,
      svgHasColorScheme: /color-scheme/i.test(el.querySelector('svg.rich-drawio-svg')?.getAttribute('style') || ''),
    }))
    expect(darkAdaptiveCheck.filter).toBe('none')
    expect(darkAdaptiveCheck.svgHasColorScheme).toBe(false)

    // Close settings panel, manual toggle-invert still works on adaptive SVG
    await page.keyboard.press('Escape')
    await fig.locator('button[data-drawio-action="toggle-invert"]').click()
    await expect(fig).toHaveClass(/is-dark-invert/)
    await fig.locator('button[data-drawio-action="toggle-invert"]').click()
    await expect(fig).not.toHaveClass(/is-dark-invert/)

    // Switch to legacy page 1 (without light-dark) in dark theme -> color-scheme: light
    await fig.locator('button.rich-drawio-tab[data-drawio-page-index="1"]').click()
    await expect(fig).toHaveAttribute('data-drawio-active-page', '1')
    await expect(fig).toHaveAttribute('data-drawio-adaptive', '0')
    await expect(fig.locator('.rich-drawio-viewport')).toHaveAttribute('data-drawio-color-scheme', 'light')

    // 3. Scrollable 12-page tab bar edge fades + desktop wheel horizontal scrolling
    const tabsCheck = await fig.evaluate(async el => {
      const tabs = el.querySelector('.rich-drawio-tabs') as HTMLElement
      const wrap = el.querySelector('.rich-drawio-tabs-wrap') as HTMLElement
      tabs.scrollLeft = 0
      tabs.dispatchEvent(new Event('scroll'))
      await new Promise(r => setTimeout(r, 60))
      const atStart = {
        canLeft: wrap.classList.contains('can-scroll-left'),
        canRight: wrap.classList.contains('can-scroll-right'),
      }
      tabs.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, cancelable: true, bubbles: true }))
      await new Promise(r => setTimeout(r, 60))
      const afterWheel = {
        scrollLeft: tabs.scrollLeft,
        canLeft: wrap.classList.contains('can-scroll-left'),
        canRight: wrap.classList.contains('can-scroll-right'),
      }
      tabs.scrollLeft = tabs.scrollWidth
      tabs.dispatchEvent(new Event('scroll'))
      await new Promise(r => setTimeout(r, 60))
      const atEnd = {
        canLeft: wrap.classList.contains('can-scroll-left'),
        canRight: wrap.classList.contains('can-scroll-right'),
      }
      return { atStart, afterWheel, atEnd }
    })
    expect(tabsCheck.atStart).toEqual({ canLeft: false, canRight: true })
    expect(tabsCheck.afterWheel.scrollLeft).toBeGreaterThan(0)
    expect(tabsCheck.afterWheel.canLeft).toBe(true)
    expect(tabsCheck.atEnd).toEqual({ canLeft: true, canRight: false })
  } finally {
    await request.delete('/api/library/d2l-zh/chapters/' + encodeURIComponent(id))
  }
})
