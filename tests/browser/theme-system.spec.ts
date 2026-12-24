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
  expect(metrics.settingsShadow).toContain('3px 3px 0px')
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
