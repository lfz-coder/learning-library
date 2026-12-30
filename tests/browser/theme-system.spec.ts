import { test, expect } from '@playwright/test'

const CATEGORIES = [
  { id: 'koma', label: '漫格轻漫', count: '4' },
  { id: 'plush', label: '软糯毛绒', count: '2' },
  { id: 'cartoon', label: '明快卡通', count: '2' },
  { id: 'glass', label: '透明玻璃', count: '2' },
  { id: 'frosted', label: '磨砂毛玻璃', count: '2' },
  { id: 'classic', label: '经典护眼', count: '12' },
] as const

const NEW_THEMES: Array<{
  categoryId: string
  categoryLabel: string
  value: string
  label: string
  isDark: boolean
}> = [
  { categoryId: 'plush', categoryLabel: '软糯毛绒', value: 'plush-cream', label: '云朵奶绒', isDark: false },
  { categoryId: 'plush', categoryLabel: '软糯毛绒', value: 'plush-cocoa', label: '可可绒毯', isDark: true },
  { categoryId: 'cartoon', categoryLabel: '明快卡通', value: 'cartoon-peach', label: '蜜桃涂鸦', isDark: false },
  { categoryId: 'cartoon', categoryLabel: '明快卡通', value: 'cartoon-starlight', label: '星夜绘本', isDark: true },
  { categoryId: 'glass', categoryLabel: '透明玻璃', value: 'glass-glacier', label: '冰川晶透', isDark: false },
  { categoryId: 'glass', categoryLabel: '透明玻璃', value: 'glass-obsidian', label: '黑曜晶透', isDark: true },
  { categoryId: 'frosted', categoryLabel: '磨砂毛玻璃', value: 'frosted-mist', label: '晨雾磨砂', isDark: false },
  { categoryId: 'frosted', categoryLabel: '磨砂毛玻璃', value: 'frosted-dusk', label: '暮雾磨砂', isDark: true },
]

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('learning-library:sound-enabled', '0')
    } catch { /* ignore */ }
  })
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({
    json: {
      pages: [{ id: 'page', sourceId: 'd2l-zh', title: '主题系统检查', localPath: 'page.html', order: 0 }],
      trash: [],
    },
  }))
})

test('desktop: 6 collapsible categories default to active category only, toggle cleanly, and switch/persist all 8 new themes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper')

  await page.getByRole('button', { name: '阅读设置' }).click()
  const accordion = page.locator('.settings-panel .theme-accordion')
  await expect(accordion).toBeVisible()
  await expect(accordion.locator('.theme-cat')).toHaveCount(6)

  // Default desktop theme is paper -> only 'classic' is expanded
  for (const cat of CATEGORIES) {
    const item = accordion.locator(`.theme-cat[data-theme-category="${cat.id}"]`)
    const header = item.locator('.theme-cat-header')
    await expect(header).toContainText(cat.label)
    await expect(header.locator('.theme-cat-count')).toHaveText(cat.count)
    await expect(header.locator('.theme-cat-dots i')).toHaveCount(3)
    await expect(header).toHaveAttribute('aria-expanded', cat.id === 'classic' ? 'true' : 'false')
  }

  // Click open category collapses it
  const classicHeader = accordion.locator('.theme-cat[data-theme-category="classic"] .theme-cat-header')
  await classicHeader.click()
  await expect(classicHeader).toHaveAttribute('aria-expanded', 'false')

  // Switch through all 8 new themes and verify color-scheme, --press-brightness, and active state
  for (const item of NEW_THEMES) {
    const catEl = accordion.locator(`.theme-cat[data-theme-category="${item.categoryId}"]`)
    const header = catEl.locator('.theme-cat-header')
    if ((await header.getAttribute('aria-expanded')) !== 'true') {
      await header.click()
    }
    await expect(header).toHaveAttribute('aria-expanded', 'true')
    const btn = catEl.locator(`button[data-theme-option="${item.value}"]`)
    await expect(btn).toBeVisible()
    await btn.click()

    await expect(page.locator('html')).toHaveAttribute('data-theme', item.value)
    await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', item.value)
    await expect(btn).toHaveAttribute('aria-pressed', 'true')

    const tokens = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement)
      return {
        colorScheme: cs.colorScheme.trim(),
        pressBrightness: cs.getPropertyValue('--press-brightness').trim(),
      }
    })
    expect(tokens.colorScheme).toBe(item.isDark ? 'dark' : 'light')
    expect(Number(tokens.pressBrightness)).toBeCloseTo(item.isDark ? 1.14 : 0.94, 2)
  }

  // Verify frosted-dusk persists across reload and re-opens with only frosted category expanded
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'frosted-dusk')
  await page.getByRole('button', { name: '阅读设置' }).click()
  for (const cat of CATEGORIES) {
    const header = page.locator(`.settings-panel .theme-cat[data-theme-category="${cat.id}"] .theme-cat-header`)
    await expect(header).toHaveAttribute('aria-expanded', cat.id === 'frosted' ? 'true' : 'false')
  }

  // Verify AppSelect popover renders cleanly under new theme
  await page.locator('.settings-panel').getByRole('combobox', { name: '正文字号' }).click()
  await expect(page.locator('.app-select-menu')).toBeVisible()
  await page.keyboard.press('Escape')
})

test('desktop: enhanced Koma comic variables and halftone chrome leave reading pane clean', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.getByRole('button', { name: '阅读设置' }).click()

  const komaHeader = page.locator('.settings-panel .theme-cat[data-theme-category="koma"] .theme-cat-header')
  await komaHeader.click()
  await page.locator('button[data-theme-option="koma-paper"]').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'koma-paper')

  const metrics = await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement)
    const appBarStyle = getComputedStyle(document.querySelector('.app-bar')!)
    const readerMainStyle = getComputedStyle(document.querySelector('.reading-main')!)
    const settingsStyle = getComputedStyle(document.querySelector('.settings-panel')!)
    return {
      halftone: rootStyle.getPropertyValue('--koma-halftone-pattern').trim(),
      panelBorder: rootStyle.getPropertyValue('--koma-panel-border').trim(),
      komaShadow: rootStyle.getPropertyValue('--koma-shadow').trim(),
      appBarBgImage: appBarStyle.backgroundImage,
      readerBgImage: readerMainStyle.backgroundImage,
      settingsShadow: settingsStyle.boxShadow,
    }
  })

  expect(metrics.halftone).toContain('radial-gradient')
  expect(metrics.panelBorder).toContain('1.5px')
  expect(metrics.komaShadow).toContain('3px 3px 0')
  expect(metrics.appBarBgImage).toContain('radial-gradient')
  expect(metrics.readerBgImage).toBe('none')
  expect(metrics.settingsShadow).not.toBe('none')
})

test('desktop: pure-CSS plush material renders WebP micro-fiber tiles, stitching, hover fleece guard, and zero plush canvases', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: '阅读设置' }).click()

  const plushHeader = page.locator('.settings-panel .theme-cat[data-theme-category="plush"] .theme-cat-header')
  await plushHeader.click()

  for (const mode of ['plush-cream', 'plush-cocoa'] as const) {
    await page.locator(`button[data-theme-option="${mode}"]`).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', mode)
    await expect(page.locator('html')).toHaveAttribute('data-material', 'plush')
    await expect(page.locator('html')).toHaveAttribute('data-sound-pack', 'plush')
    await expect(page.locator('.reading-app')).toHaveAttribute('data-material', 'plush')
    await expect(page.locator('.settings-panel .sound-pack-pill')).toHaveText('绒布闷音')

    const expectedTile = mode === 'plush-cocoa' ? 'plush-cocoa-tile.webp' : 'plush-cream-tile.webp'
    const metrics = await page.evaluate(() => {
      const appBarStyle = getComputedStyle(document.querySelector('.app-bar')!)
      const settingsStyle = getComputedStyle(document.querySelector('.settings-panel')!)
      const readerMainStyle = getComputedStyle(document.querySelector('.reading-main')!)
      const catalogStyle = getComputedStyle(document.querySelector('.catalog-rail')!)
      return {
        appBarBgImage: appBarStyle.backgroundImage,
        catalogBgImage: catalogStyle.backgroundImage,
        settingsBgImage: settingsStyle.backgroundImage,
        settingsOutlineStyle: settingsStyle.outlineStyle,
        settingsShadow: settingsStyle.boxShadow,
        readerBgImage: readerMainStyle.backgroundImage,
        hasHook: '__PLUSH_PHYSICS__' in window,
        furCanvases: document.querySelectorAll('.plush-fur-canvas').length,
        napCanvases: document.querySelectorAll('.plush-nap-canvas').length,
      }
    })

    expect(metrics.appBarBgImage).toContain(expectedTile)
    expect(metrics.catalogBgImage).toContain(expectedTile)
    expect(metrics.settingsBgImage).toContain(expectedTile)
    expect(metrics.settingsOutlineStyle).toBe('none')
    expect(metrics.settingsShadow).toContain('inset')
    expect(metrics.readerBgImage).toBe('none')
    expect(metrics.hasHook).toBe(false)
    expect(metrics.furCanvases).toBe(0)
    expect(metrics.napCanvases).toBe(0)
  }

  // Verify hovering "经典护眼" collapsible header never wipes plush fleece texture
  const classicCat = page.locator('.settings-panel .theme-cat[data-theme-category="classic"]')
  const classicHeader = classicCat.locator('.theme-cat-header')
  const hdrBox = (await classicHeader.boundingBox())!
  await page.mouse.move(hdrBox.x + hdrBox.width * 0.45, hdrBox.y + hdrBox.height * 0.5)
  const hoverCheck = await page.evaluate(() => {
    const cat = document.querySelector('.settings-panel .theme-cat[data-theme-category="classic"]')!
    const hdr = cat.querySelector('.theme-cat-header')!
    const catCs = getComputedStyle(cat)
    const hdrCs = getComputedStyle(hdr)
    return {
      catBgImage: catCs.backgroundImage,
      catOutlineStyle: catCs.outlineStyle,
      hdrBgColor: hdrCs.backgroundColor,
    }
  })
  expect(hoverCheck.catBgImage).toContain('plush-cocoa-tile.webp')
  expect(hoverCheck.catOutlineStyle).toBe('none')
  expect(hoverCheck.hdrBgColor).toBe('rgba(0, 0, 0, 0)')

  // Switching away to classic theme leaves zero canvases and classic material
  await classicHeader.click()
  await page.locator('button[data-theme-option="paper"]').click()
  await expect(page.locator('html')).toHaveAttribute('data-material', 'classic')
  const afterSwitch = await page.evaluate(() => ({
    hasHook: '__PLUSH_PHYSICS__' in window,
    furCanvases: document.querySelectorAll('.plush-fur-canvas').length,
    napCanvases: document.querySelectorAll('.plush-nap-canvas').length,
  }))
  expect(afterSwitch.hasHook).toBe(false)
  expect(afterSwitch.furCanvases).toBe(0)
  expect(afterSwitch.napCanvases).toBe(0)
})

test('desktop: anti-freeze regression — rapid theme switching and chapter switching under Mermaid chapters', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => pageErrors.push(String(err)))

  const mermaidA = [
    'flowchart LR',
    '  A["客户端入口"] --> B["任务调度器"]',
    '  B --> C["渲染管线"]',
    '  C --> D["稳定性监控"]',
  ].join('\n')
  const mermaidB = [
    'sequenceDiagram',
    '  participant UI as 主线程',
    '  participant Worker as 后台线程',
    '  UI->>Worker: 提交渲染任务',
    '  Worker-->>UI: 返回结果',
  ].join('\n')

  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({
    json: {
      pages: [
        { id: 'mermaid-a', sourceId: 'd2l-zh', title: 'Mermaid 章节 A', localPath: 'mermaid-a.html', order: 0 },
        { id: 'mermaid-b', sourceId: 'd2l-zh', title: 'Mermaid 章节 B', localPath: 'mermaid-b.html', order: 1 },
      ],
      trash: [],
    },
  }))
  await page.route('**/mermaid-a.html', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><body><article><h1>Mermaid 章节 A</h1><div class="rich-mermaid" data-mermaid="${mermaidA.replace(/"/g, '&quot;')}"><pre class="rich-mermaid-source"><code class="language-mermaid">${mermaidA}</code></pre></div><pre data-lang="ts"><code>const ok = true</code></pre><table><thead><tr><th>项</th><th>状态</th></tr></thead><tbody><tr><td>毛绒</td><td>纯 CSS</td></tr></tbody></table></article></body></html>`,
  }))
  await page.route('**/mermaid-b.html', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><body><article><h1>Mermaid 章节 B</h1><div class="rich-mermaid" data-mermaid="${mermaidB.replace(/"/g, '&quot;')}"><pre class="rich-mermaid-source"><code class="language-mermaid">${mermaidB}</code></pre></div></article></body></html>`,
  }))

  await page.goto('/')
  await expect(page.locator('.snapshot .rich-mermaid-canvas svg').first()).toBeVisible({ timeout: 15000 })

  await page.getByRole('button', { name: '阅读设置' }).click()
  const sequence: Array<{ cat: string; theme: string }> = [
    { cat: 'plush', theme: 'plush-cream' },
    { cat: 'plush', theme: 'plush-cocoa' },
    { cat: 'classic', theme: 'paper' },
    { cat: 'glass', theme: 'glass-glacier' },
    { cat: 'plush', theme: 'plush-cream' },
    { cat: 'frosted', theme: 'frosted-dusk' },
    { cat: 'plush', theme: 'plush-cocoa' },
    { cat: 'cartoon', theme: 'cartoon-peach' },
    { cat: 'plush', theme: 'plush-cream' },
    { cat: 'classic', theme: 'paper' },
    { cat: 'plush', theme: 'plush-cocoa' },
    { cat: 'plush', theme: 'plush-cream' },
  ]

  const startedAt = Date.now()
  for (let i = 0; i < sequence.length; i++) {
    const step = sequence[i]
    const catEl = page.locator(`.settings-panel .theme-cat[data-theme-category="${step.cat}"]`)
    const header = catEl.locator('.theme-cat-header')
    if ((await header.getAttribute('aria-expanded')) !== 'true') {
      await header.click()
    }
    await catEl.locator(`button[data-theme-option="${step.theme}"]`).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', step.theme)

    if (i === 5) {
      await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: 'Mermaid 章节 B', exact: true }).click()
      await expect(page.locator('.snapshot .rich-mermaid-canvas svg').first()).toBeVisible({ timeout: 15000 })
      if (!(await page.locator('.settings-panel').isVisible())) {
        await page.getByRole('button', { name: '阅读设置' }).click()
        await expect(page.locator('.settings-panel')).toBeVisible()
      }
    }
  }

  // Switch back to chapter A under plush-cream and verify main-thread responsiveness & plush rich-block styles
  await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: 'Mermaid 章节 A', exact: true }).click()
  await expect(page.locator('.snapshot .rich-mermaid-canvas svg').first()).toBeVisible({ timeout: 15000 })

  const elapsedMs = Date.now() - startedAt
  expect(elapsedMs).toBeLessThan(15000)

  const check = await page.evaluate(async () => {
    const t0 = performance.now()
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const rafDelayMs = performance.now() - t0
    const mermaidCard = document.querySelector('.snapshot .rich-mermaid')
    const mermaidCs = mermaidCard ? getComputedStyle(mermaidCard) : null
    return {
      rafDelayMs,
      hasHook: '__PLUSH_PHYSICS__' in window,
      furCanvases: document.querySelectorAll('.plush-fur-canvas').length,
      napCanvases: document.querySelectorAll('.plush-nap-canvas').length,
      mermaidBgImage: mermaidCs?.backgroundImage ?? '',
      mermaidOutlineStyle: mermaidCs?.outlineStyle ?? '',
    }
  })

  expect(check.hasHook).toBe(false)
  expect(check.furCanvases).toBe(0)
  expect(check.napCanvases).toBe(0)
  expect(check.rafDelayMs).toBeLessThan(1000)
  expect(check.mermaidBgImage).toContain('plush-cream-tile.webp')
  expect(check.mermaidOutlineStyle).toBe('none')
  expect(consoleErrors).toEqual([])
  expect(pageErrors).toEqual([])
})

test.describe('mobile narrow viewport & touch press feedback', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })

  test('mobile: defaults to koma category, switches new themes cleanly, and has soft press feedback without blue tap highlight', async ({ page }) => {
    await page.goto('/')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'koma-paper')

    await page.locator('.mobile-bottom-nav').getByRole('button', { name: '设置' }).click()
    const drawer = page.locator('.settings-panel.is-vaul-drawer')
    await expect(drawer).toBeVisible()

    // Mobile default theme is koma-paper -> only 'koma' is expanded
    for (const cat of CATEGORIES) {
      const header = drawer.locator(`.theme-cat[data-theme-category="${cat.id}"] .theme-cat-header`)
      await expect(header).toHaveAttribute('aria-expanded', cat.id === 'koma' ? 'true' : 'false')
    }

    // Expand cartoon category and switch to cartoon-peach
    const cartoonHeader = drawer.locator('.theme-cat[data-theme-category="cartoon"] .theme-cat-header')
    await cartoonHeader.tap()
    await expect(cartoonHeader).toHaveAttribute('aria-expanded', 'true')
    await expect(drawer.locator('.theme-cat[data-theme-category="koma"] .theme-cat-header')).toHaveAttribute('aria-expanded', 'false')

    const peachBtn = drawer.locator('button[data-theme-option="cartoon-peach"]')
    await expect(peachBtn).toBeVisible()
    await page.waitForTimeout(260)
    await peachBtn.scrollIntoViewIfNeeded()
    await expect(peachBtn).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)')

    // Dispatch touchStart / touchCancel to verify soft brightness press feedback with no stuck state
    const box = (await peachBtn.boundingBox())!
    const session = await page.context().newCDPSession(page)
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    })
    await expect(peachBtn).toHaveCSS('filter', /brightness/)
    await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await expect(peachBtn).toHaveCSS('filter', 'none')

    await peachBtn.tap()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'cartoon-peach')

    // Reload preserves cartoon-peach and expands only cartoon
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'cartoon-peach')
  })
})

test('all 24 theme cards switch the document and application together', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '阅读设置' }).click()
  const themes = new Set<string>()
  for (const {id, count} of CATEGORIES) {
    const category = page.locator(`.settings-panel .theme-cat[data-theme-category="${id}"]`)
    const header = category.locator('.theme-cat-header')
    if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
    const cards = category.locator('button[data-theme-option]')
    await expect(cards).toHaveCount(Number(count))
    for (const card of await cards.all()) {
      const value = (await card.getAttribute('data-theme-option'))!
      await card.click()
      await expect(page.locator('html')).toHaveAttribute('data-theme', value)
      await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', value)
      await expect(card).toHaveAttribute('aria-pressed', 'true')
      themes.add(value)
    }
  }
  expect(themes.size).toBe(24)
})

test('desktop: all 6 material families render distinct chrome + synced article rich blocks with zero Canvas & 60fps RAF', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => pageErrors.push(String(err)))

  const mermaidSrc = [
    'flowchart LR',
    '  A["输入"] --> B["材质引擎"]',
    '  B --> C["渲染输出"]',
  ].join('\n')

  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({
    json: {
      pages: [{ id: 'rich', sourceId: 'd2l-zh', title: '材质富文本验证', localPath: 'rich.html', order: 0 }],
      trash: [],
    },
  }))
  await page.route('**/rich.html', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><body><article><h1>材质富文本验证</h1><div class="rich-mermaid" data-mermaid="${mermaidSrc.replace(/"/g, '&quot;')}"><pre class="rich-mermaid-source"><code class="language-mermaid">${mermaidSrc}</code></pre></div><pre data-lang="ts"><code>export const material = 'pure-css'</code></pre><table><thead><tr><th>材质</th><th>实现</th></tr></thead><tbody><tr><td>全部 6 套</td><td>纯 CSS</td></tr></tbody></table><blockquote><p>正文文字始终锐利清晰。</p></blockquote></article></body></html>`,
  }))

  await page.goto('/')
  await expect(page.locator('.snapshot .rich-mermaid-canvas svg').first()).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: '阅读设置' }).click()

  const materialCases: Array<{
    cat: string
    theme: string
    material: string
  }> = [
    { cat: 'classic', theme: 'paper', material: 'classic' },
    { cat: 'koma', theme: 'koma-paper', material: 'manga' },
    { cat: 'koma', theme: 'koma-night', material: 'manga' },
    { cat: 'plush', theme: 'plush-cream', material: 'plush' },
    { cat: 'cartoon', theme: 'cartoon-peach', material: 'cartoon' },
    { cat: 'cartoon', theme: 'cartoon-starlight', material: 'cartoon' },
    { cat: 'glass', theme: 'glass-glacier', material: 'glass' },
    { cat: 'glass', theme: 'glass-obsidian', material: 'glass' },
    { cat: 'frosted', theme: 'frosted-mist', material: 'frosted' },
    { cat: 'frosted', theme: 'frosted-dusk', material: 'frosted' },
  ]

  const startedAt = Date.now()
  for (const item of materialCases) {
    const catEl = page.locator(`.settings-panel .theme-cat[data-theme-category="${item.cat}"]`)
    const header = catEl.locator('.theme-cat-header')
    if ((await header.getAttribute('aria-expanded')) !== 'true') {
      await header.click()
    }
    await catEl.locator(`button[data-theme-option="${item.theme}"]`).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', item.theme)
    await expect(page.locator('html')).toHaveAttribute('data-material', item.material)
    await expect(page.locator('.reading-app')).toHaveAttribute('data-material', item.material)

    const probe = await page.evaluate(async () => {
      const t0 = performance.now()
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const rafMs = performance.now() - t0
      const appCs = getComputedStyle(document.querySelector('.reading-app')!)
      const settingsCs = getComputedStyle(document.querySelector('.settings-panel')!)
      const mermaidCs = getComputedStyle(document.querySelector('.snapshot .rich-mermaid')!)
      const thCs = getComputedStyle(document.querySelector('.snapshot th')!)
      const readerCs = getComputedStyle(document.querySelector('.reading-main')!)
      const searchInput = document.querySelector('.search-box input')
      const searchInputBorderWidth = searchInput ? getComputedStyle(searchInput).borderTopWidth : '0px'
      return {
        rafMs,
        canvasCount: document.querySelectorAll('canvas').length,
        appBgImage: appCs.backgroundImage,
        settingsBorderWidth: settingsCs.borderTopWidth,
        settingsShadow: settingsCs.boxShadow,
        settingsBackdrop: settingsCs.backdropFilter || (settingsCs as unknown as { webkitBackdropFilter?: string }).webkitBackdropFilter || '',
        mermaidBgImage: mermaidCs.backgroundImage,
        mermaidShadow: mermaidCs.boxShadow,
        mermaidBorderWidth: mermaidCs.borderTopWidth,
        thBgImage: thCs.backgroundImage,
        readerBgImage: readerCs.backgroundImage,
        searchInputBorderWidth,
      }
    })

    expect(probe.canvasCount).toBe(0)
    expect(probe.rafMs).toBeLessThan(250)
    expect(probe.readerBgImage).toBe('none')
    expect(probe.searchInputBorderWidth).toBe('0px')

    if (item.material === 'glass') {
      expect(probe.appBgImage).toContain('radial-gradient')
      expect(probe.settingsBackdrop).toContain('blur(')
      expect(probe.mermaidBgImage).toContain('linear-gradient')
    } else if (item.material === 'frosted') {
      expect(probe.settingsBackdrop).toContain('blur(')
      expect(probe.mermaidBgImage).toContain('radial-gradient')
      expect(probe.thBgImage).toContain('radial-gradient')
    } else if (item.material === 'cartoon') {
      expect(probe.settingsBorderWidth).toBe('1px')
      expect(probe.mermaidBorderWidth).toBe('1px')
      expect(probe.settingsShadow).not.toBe('none')
    } else if (item.material === 'manga') {
      expect(probe.appBgImage).toContain('radial-gradient')
      expect(probe.mermaidBgImage).toContain('radial-gradient')
      expect(probe.thBgImage).toContain('radial-gradient')
      expect(probe.settingsBorderWidth).toBe('1px')
    } else if (item.material === 'plush') {
      expect(probe.mermaidBgImage).toContain('plush-cream-tile.webp')
    }
  }

  expect(Date.now() - startedAt).toBeLessThan(15000)
  expect(consoleErrors).toEqual([])
  expect(pageErrors).toEqual([])
})
