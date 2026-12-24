import { expect, test, type Page } from '@playwright/test'

const MOCK_SOURCES = [
  { id: 'd2l-zh', name: '深度学习笔记', homepage: 'https://example.com/a', enabled: true, kind: 'book', imported: true },
  { id: 'book-gl', name: '图形学手册', homepage: 'https://example.com/b', enabled: true, kind: 'book', imported: true },
]

const MOCK_SUMMARY = {
  dueTotal: 2,
  dueCloze: 0,
  dueChapter: 2,
  dueVocab: 2,
  totalCloze: 0,
  totalChapter: 2,
  totalVocab: 2,
}

async function mockReviewApis(page: Page) {
  await page.route('**/api/sources', route => route.fulfill({ json: MOCK_SOURCES }))
  await page.route('**/api/chapter-order/*', route => route.fulfill({ json: { descending: false } }))
  await page.route('**/api/review/summary', route => route.fulfill({ json: MOCK_SUMMARY }))
  await page.route('**/api/review/queue*', route => route.fulfill({
    json: {
      summary: MOCK_SUMMARY,
      items: [
        {
          itemType: 'chapter',
          itemId: 'd2l-zh:p1',
          sourceId: 'd2l-zh',
          sourceName: '深度学习笔记',
          pageId: 'p1',
          pageTitle: '反向传播精读',
          notePreview: '链式法则推导',
          isDue: true,
          dueAt: '2026-12-20T00:00:00Z',
          canJump: true,
          schedule: { reps: 1, intervalDays: 1, ease: 2.5, dueAt: '2026-12-20T00:00:00Z', lastReviewedAt: null },
        },
        {
          itemType: 'chapter',
          itemId: 'book-gl:p2',
          sourceId: 'book-gl',
          sourceName: '图形学手册',
          pageId: 'p2',
          pageTitle: '着色器管线',
          notePreview: '顶点与片元阶段',
          isDue: true,
          dueAt: '2026-12-20T00:00:00Z',
          canJump: true,
          schedule: { reps: 1, intervalDays: 1, ease: 2.5, dueAt: '2026-12-20T00:00:00Z', lastReviewedAt: null },
        },
      ],
    },
  }))
  await page.route('**/api/vocabulary*', route => route.fulfill({
    json: {
      items: [
        {
          id: 'v1',
          word: 'gradient',
          phonetic: '/ˈɡreɪdiənt/',
          meanings: [{ pos: 'n.', text: '梯度' }],
          contextSnippet: 'Compute the gradient.',
          note: '',
          sourceId: 'd2l-zh',
          sourceName: '深度学习笔记',
          pageId: 'p1',
          pageTitle: '反向传播精读',
          mastered: false,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-20T00:00:00Z',
        },
        {
          id: 'v2',
          word: 'shader',
          phonetic: '/ˈʃeɪdər/',
          meanings: [{ pos: 'n.', text: '着色器' }],
          contextSnippet: 'Write a fragment shader.',
          note: '',
          sourceId: 'book-gl',
          sourceName: '图形学手册',
          pageId: 'p2',
          pageTitle: '着色器管线',
          mastered: false,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-20T00:00:00Z',
        },
      ],
      total: 2,
      masteredCount: 0,
      learningCount: 2,
    },
  }))
}

test('ReviewCenterDialog custom AppSelect: selection, keyboard nav, and zero native select', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockReviewApis(page)
  await page.goto('/')
  await expect(page.locator('.snapshot #first')).toBeVisible()

  await page.locator('.rail-footer-btn', { hasText: '复习中心' }).click()
  const dialog = page.locator('dialog.review-dialog')
  await expect(dialog).toBeVisible()

  // Tab 2: Overview source filter
  await dialog.getByRole('tab', { name: /待复习总览/ }).click()
  expect(await dialog.locator('select').count()).toBe(0)

  const overviewCombo = dialog.getByRole('combobox', { name: '按资料源筛选' })
  await expect(overviewCombo).toContainText('全部资料源')
  await overviewCombo.click()
  await dialog.getByRole('option', { name: '图形学手册' }).click()
  await expect(overviewCombo).toContainText('图形学手册')
  await expect(dialog.locator('.review-row-card', { hasText: '着色器管线' })).toBeVisible()
  await expect(dialog.locator('.review-row-card', { hasText: '反向传播精读' })).toHaveCount(0)

  // Tab 3: Vocabulary source filter
  await dialog.getByRole('tab', { name: /生词本/ }).click()
  expect(await dialog.locator('select').count()).toBe(0)

  const vocabCombo = dialog.getByRole('combobox', { name: '按来源资料源筛选' })
  await expect(vocabCombo).toContainText('全部资料源')
  await expect(dialog.locator('.vocab-row-word', { hasText: 'gradient' })).toBeVisible()
  await expect(dialog.locator('.vocab-row-word', { hasText: 'shader' })).toBeVisible()

  // Click to select source
  await vocabCombo.click()
  await dialog.getByRole('option', { name: '图形学手册' }).click()
  await expect(vocabCombo).toContainText('图形学手册')
  await expect(dialog.locator('.vocab-row-word', { hasText: 'shader' })).toBeVisible()
  await expect(dialog.locator('.vocab-row-word', { hasText: 'gradient' })).toHaveCount(0)

  // Keyboard navigation: ArrowDown to open, Home -> Enter selects "全部资料源"
  await vocabCombo.focus()
  await page.keyboard.press('ArrowDown')
  await expect(dialog.getByRole('listbox', { name: '按来源资料源筛选' })).toBeVisible()
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(vocabCombo).toContainText('全部资料源')
  await expect(dialog.locator('.vocab-row-word', { hasText: 'gradient' })).toBeVisible()

  // End -> Enter selects last option ("图形学手册")
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect(vocabCombo).toContainText('图形学手册')

  // Escape closes the dropdown WITHOUT closing the parent review dialog
  await page.keyboard.press('ArrowDown')
  await expect(dialog.getByRole('listbox', { name: '按来源资料源筛选' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('listbox', { name: '按来源资料源筛选' })).toHaveCount(0)
  await expect(dialog).toBeVisible()
})

test('ReviewCenterDialog custom AppSelect on mobile narrow viewport uses bottom sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockReviewApis(page)
  await page.goto('/')
  await expect(page.locator('.snapshot #first')).toBeVisible()

  await page.getByRole('button', { name: '复习中心' }).click()
  const dialog = page.locator('dialog.review-dialog')
  await expect(dialog).toBeVisible()

  await dialog.getByRole('tab', { name: /生词本/ }).click()
  const vocabCombo = dialog.getByRole('combobox', { name: '按来源资料源筛选' })
  await expect(vocabCombo).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)')

  await vocabCombo.click()
  const sheet = dialog.getByTestId('app-select-sheet')
  await expect(sheet).toBeVisible()
  const optA = sheet.getByRole('option', { name: '深度学习笔记' })
  await expect(optA).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)')
  await optA.click()

  await expect(sheet).toHaveCount(0)
  await expect(vocabCombo).toContainText('深度学习笔记')
  await expect(dialog.locator('.vocab-row-word', { hasText: 'gradient' })).toBeVisible()
  await expect(dialog.locator('.vocab-row-word', { hasText: 'shader' })).toHaveCount(0)

  // Reopen and click backdrop to dismiss smoothly without closing parent dialog
  await vocabCombo.click()
  await expect(sheet).toBeVisible()
  await dialog.getByTestId('app-select-sheet-backdrop').click({ position: { x: 20, y: 20 } })
  await expect(sheet).toHaveCount(0)
  await expect(dialog).toBeVisible()
})

test('LanTransferCard custom AppSelect works on desktop and mobile narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.route('**/api/sources', route => route.fulfill({ json: MOCK_SOURCES }))
  await page.route('**/api/chapter-order/*', route => route.fulfill({ json: { descending: false } }))
  await page.route('http://192.168.1.9:8787/lan/ping', route => route.fulfill({
    json: {
      ok: true,
      host: 'MacBook-Test',
      sourceCount: 1,
      hasDictionary: false,
      dictionaryBytes: 0,
      latestApk: { available: false },
    },
  }))
  await page.route('http://192.168.1.9:8787/lan/sources', route => route.fulfill({
    json: {
      sources: [
        {
          id: 'desktop-1',
          name: '电脑端教材',
          description: '',
          kind: 'book',
          pageCount: 3,
          estimatedBytes: 4096,
          imported: true,
        },
      ],
    },
  }))

  await page.goto('/')
  await expect(page.locator('.snapshot #first')).toBeVisible()

  // Temporarily enable localMode so StoragePathsCard mounts LanTransferCard, then restore web fetch for route mocking
  await page.evaluate(() => {
    (window as unknown as { androidBridge?: Record<string, unknown> }).androidBridge = {}
  })

  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: /回收站|更多/ }).click()

  const lanCard = dialog.getByTestId('mobile-lan-transfer-card')
  await expect(lanCard).toBeVisible()

  await page.evaluate(() => {
    delete (window as unknown as { androidBridge?: Record<string, unknown> }).androidBridge
  })

  await lanCard.getByTestId('lan-url-input').fill('http://192.168.1.9:8787')
  await lanCard.getByTestId('lan-code-input').fill('123456')
  await lanCard.getByTestId('lan-connect-btn').click()

  const pushSelect = lanCard.getByTestId('lan-push-select')
  await expect(pushSelect).toBeVisible()
  expect(await lanCard.locator('select').count()).toBe(0)

  const combo = pushSelect.getByRole('combobox', { name: '选择要上传到电脑的手机资料' })
  await expect(combo).toContainText('深度学习笔记')

  // Desktop click & keyboard selection
  await combo.click()
  await dialog.getByRole('option', { name: '图形学手册' }).click()
  await expect(combo).toContainText('图形学手册')

  await combo.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(combo).toContainText('深度学习笔记')

  // Escape closes dropdown without closing parent dialog
  await page.keyboard.press('ArrowDown')
  await expect(dialog.getByRole('listbox', { name: '选择要上传到电脑的手机资料' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('listbox', { name: '选择要上传到电脑的手机资料' })).toHaveCount(0)
  await expect(dialog).toBeVisible()

  // Switch to mobile narrow viewport and verify bottom sheet
  await page.setViewportSize({ width: 390, height: 844 })
  await combo.click()
  const sheet = dialog.getByTestId('app-select-sheet')
  await expect(sheet).toBeVisible()
  await sheet.getByRole('option', { name: '图形学手册' }).click()
  await expect(sheet).toHaveCount(0)
  await expect(combo).toContainText('图形学手册')
})
