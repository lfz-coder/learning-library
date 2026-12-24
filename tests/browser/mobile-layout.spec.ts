import { test, expect } from '@playwright/test'

// Keep snapshot fixtures independent of saved edits from earlier browser tests.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: {
    pages: [{ id: 'page', sourceId: 'd2l-zh', title: '选区检查', localPath: 'page.html', order: 0 }], trash: [],
  } }))
})

test('portrait fullscreen fits the stage, exit button and note sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
    contentType: 'text/html',
    body: '<main><video controls src="/fixture.mp4"></video></main>',
  }))
  await page.goto('/')
  const player = page.locator('.ll-video-player')
  await player.hover()
  await player.getByRole('button', { name: '全屏播放' }).click()
  await expect(player).toHaveClass(/is-fullscreen/)
  const stage = await player.locator('.ll-video-stage').boundingBox()
  expect((await player.locator('video').boundingBox())!.height).toBeCloseTo(stage!.height, 0)
  await expect(player.getByRole('button', { name: '退出全屏' })).toBeInViewport({ ratio: 1 })
  await player.getByRole('button', { name: '记录时间戳笔记' }).click()
  await expect(player.getByRole('dialog', { name: '记录视频时间戳笔记' })).toBeVisible()
})

test('mobile UI polish: switch thumb bounds, single-row editor dock, media insert button, and KaTeX outline', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<main>
      <h1>10.3 注意力评分函数</h1>
      <h2 id="sec-dot">10.3.1 缩放点积注意力 \\(\\sqrt{d_k}\\)</h2>
      <p>正文段落用于测试移动端编辑器和目录提取。</p>
    </main>`,
  }))
  await page.goto('/')
  await expect(page.locator('.snapshot h1')).toBeVisible()

  // 1. KomaSwitch thumb sits strictly inside track bounds in both unchecked and checked states
  await page.locator('.mobile-bottom-nav').getByRole('button', { name: '设置' }).click()
  const sw = page.locator('.koma-switch.settings-switch').first()
  await expect(sw).toBeVisible()
  const checkThumbBounds = async () => {
    const track = await sw.boundingBox()
    const thumb = await sw.locator('.koma-switch-thumb').boundingBox()
    expect(track).not.toBeNull()
    expect(thumb).not.toBeNull()
    const state = await sw.getAttribute('data-state')
    if (state === 'checked') {
      expect(Math.abs((track!.x + track!.width - 2) - (thumb!.x + thumb!.width))).toBeLessThanOrEqual(1.5)
    } else {
      expect(Math.abs((thumb!.x) - (track!.x + 2))).toBeLessThanOrEqual(1.5)
    }
    expect(thumb!.x).toBeGreaterThanOrEqual(track!.x + 1)
    expect(thumb!.x + thumb!.width).toBeLessThanOrEqual(track!.x + track!.width - 1)
  }
  await checkThumbBounds()
  await sw.click()
  await page.waitForTimeout(260)
  await checkThumbBounds()
  await page.keyboard.press('Escape')

  // 2. Companion outline extracts KaTeX heading without duplicating mathml/annotation
  await page.locator('.app-bar').getByRole('button', { name: '学习伴侣栏' }).click()
  await page.locator('#companion-panel').getByRole('tab', { name: '大纲' }).click()
  const tocText = await page.locator('#companion-panel .toc-item-text').first().textContent()
  expect(tocText).toBeTruthy()
  expect(tocText).not.toContain('\\sqrt')
  expect(tocText).not.toMatch(/d\s*k.*d\s*k/i)
  await page.locator('.drawer-backdrop.active').click({ position: { x: 10, y: 10 } })

  // 3. Mobile chapter editor: unified top bar, single-row scrollable toolbar dock, no body overlap
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  await expect(page.locator('.chapter-editor')).toBeVisible()
  await expect(page.locator('.app-bar')).toBeHidden()
  const headerBox = await page.locator('.editor-header').boundingBox()
  const toolbarBox = await page.locator('.tiptap-toolbar').boundingBox()
  const bodyHeadingBox = await page.locator('.editable-body h1').boundingBox()
  expect(headerBox).not.toBeNull()
  expect(toolbarBox).not.toBeNull()
  expect(bodyHeadingBox).not.toBeNull()
  // Single-row compact toolbar (not wrapped into 2-3 tall rows)
  expect(toolbarBox!.height).toBeLessThanOrEqual(48)
  // Toolbar sits below header and body heading sits below toolbar
  expect(toolbarBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 1)
  expect(bodyHeadingBox!.y).toBeGreaterThanOrEqual(toolbarBox!.y + toolbarBox!.height - 1)
  // Horizontally scrollable dock
  const isScrollable = await page.locator('.tiptap-toolbar').evaluate(el => el.scrollWidth > el.clientWidth)
  expect(isScrollable).toBe(true)

  // 4. MediaInsertPopover URL submit button does not wrap onto two lines
  await page.locator('.tiptap-toolbar').getByRole('button', { name: '插入媒体' }).click()
  const insertBtn = page.locator('.media-insert-popover .media-url-submit')
  await expect(insertBtn).toBeVisible()
  const insertBtnBox = await insertBtn.boundingBox()
  expect(insertBtnBox!.height).toBeLessThanOrEqual(36)
  expect(insertBtnBox!.width).toBeGreaterThanOrEqual(48)
})

test('mobile library manager: soft card borders/shadows and no duplicate continue strip when active is first', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/sources', route => route.fulfill({
    json: [
      { id: 'd2l-zh', name: '深度学习笔记', description: '从本地 Markdown 文件导入', kind: 'file', enabled: true, imported: true },
    ],
  }))
  await page.route('**/api/import', route => route.fulfill({ json: [] }))
  await page.goto('/')
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'koma-paper')
  })

  await page.locator('.mobile-bottom-nav').getByRole('button', { name: '资料' }).click()
  const activeCard = page.locator('.source-card.active').first()
  await expect(activeCard).toBeVisible()

  // Single source (or active source already first): no duplicate "继续" hero strip
  await expect(page.locator('.koma-shelf-hero')).toHaveCount(0)

  // Soft 1px border & blurred soft shadow (no thick 1.5px dark border or hard 0px-blur offset shadow)
  const cardStyle = await activeCard.evaluate(el => {
    const cs = getComputedStyle(el)
    return { borderWidth: cs.borderTopWidth, boxShadow: cs.boxShadow }
  })
  expect(parseFloat(cardStyle.borderWidth)).toBeLessThanOrEqual(1.1)
  expect(cardStyle.boxShadow).not.toMatch(/\b[23]px\s+[23]px\s+0px/)

  const pillStyle = await page.locator('.shelf-sidebar .shelf-item.active').first().evaluate(el => {
    const cs = getComputedStyle(el)
    return { borderWidth: cs.borderTopWidth, boxShadow: cs.boxShadow }
  })
  expect(parseFloat(pillStyle.borderWidth)).toBeLessThanOrEqual(1.1)
  expect(pillStyle.boxShadow).not.toMatch(/\b1\.5px\s+1\.5px\s+0px/)
})

test('mobile library manager: shows continue strip when active source is not the first card', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/sources', route => route.fulfill({
    json: [
      { id: 'pinned-book', name: '置顶资料', description: '置顶项', kind: 'book', enabled: true, imported: true, pinned: true, pinnedAt: '2026-12-23T00:00:00Z' },
      { id: 'd2l-zh', name: '深度学习笔记', description: '当前阅读', kind: 'file', enabled: true, imported: true },
    ],
  }))
  await page.route('**/api/import', route => route.fulfill({ json: [] }))
  await page.goto('/')
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'koma-paper')
  })

  await page.locator('.mobile-bottom-nav').getByRole('button', { name: '资料' }).click()
  const hero = page.locator('.koma-shelf-hero')
  await expect(hero).toBeVisible()
  await expect(hero).toContainText('深度学习笔记')
})
