import { expect, test } from '@playwright/test'

const endpoint = '**/api/chapter-order/d2l-zh'

test('chapter order keeps the reader mounted, respects collapsed siblings and drives paging', async ({ page }) => {
  let descending = false
  await page.route(endpoint, async route => {
    if (route.request().method() === 'PUT') descending = route.request().postDataJSON().descending
    await route.fulfill({ json: { descending } })
  })
  const pages = ['page','a','b','next','d','e'].map((id, order) => ({
    id, title: id, order, sourceId: 'd2l-zh', localPath: 'page.html',
    parentId: ['a','b'].includes(id) ? 'page' : ['d','e'].includes(id) ? 'next' : null,
  }))
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: { pages, trash: [] } }))
  await page.goto('/')
  const button = page.locator('.chapter-order')
  const titles = page.locator('.tree-title')
  await expect(page.locator('.snapshot #first')).toBeVisible()
  const original = await page.locator('.snapshot #first').elementHandle()
  await page.getByRole('button', { name: '折叠next' }).click()
  await button.press('Enter')
  await expect(titles).toHaveText(['next','page','b','a'])
  expect(await original!.evaluate(el => el.isConnected)).toBe(true)
  await expect(page.locator('.chapter-pager .next .pager-title')).toHaveText('b')
  await page.getByRole('button', { name: '展开next' }).click()
  await expect(titles).toHaveText(['next','e','d','page','b','a'])
  await page.locator('.snapshot #first').click()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.tree-row.selected .tree-title')).toHaveText('b')
  await page.reload()
  await expect(button).toContainText('倒序')
  await expect(page.locator('.tree-row.selected .tree-title')).toHaveText('b')
})

test('order write failure rolls back and alerts the reader', async ({ page }) => {
  await page.route(endpoint, route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 500, json: { error: '模拟失败' } })
    : route.fulfill({ json: { descending: false } }))
  await page.goto('/')
  await page.locator('.chapter-order').click()
  await expect(page.getByText(/章节顺序保存失败/)).toBeVisible()
  await expect(page.locator('.chapter-order')).toContainText('正序')
})

test('order read 404 silently falls back to ascending without error toast', async ({ page }) => {
  await page.route(endpoint, route => route.fulfill({ status: 404, json: { error: 'Not found' } }))
  await page.goto('/')
  await expect(page.locator('.snapshot #first')).toBeVisible()
  await expect(page.locator('.chapter-order')).toBeEnabled()
  await expect(page.locator('.chapter-order')).toContainText('正序')
  await page.waitForTimeout(300)
  await expect(page.getByText(/读取章节顺序失败/)).toHaveCount(0)
})

test('order read 500 and network failure still show explicit error toast', async ({ page }) => {
  await page.route(endpoint, route => route.fulfill({ status: 500, json: { error: 'boom' } }))
  await page.goto('/')
  await expect(page.getByText(/读取章节顺序失败/)).toBeVisible()
  await expect(page.locator('.chapter-order')).toContainText('正序')

  await page.unroute(endpoint)
  await page.route(endpoint, route => route.abort('failed'))
  await page.reload()
  await expect(page.getByText(/读取章节顺序失败/)).toBeVisible()
})

test('rapid flips serialize saves and virtualize long catalogs', async ({ page }) => {
  let writes = 0
  let saved = false
  await page.route(endpoint, async route => {
    if (route.request().method() === 'PUT') {
      writes++
      await new Promise(resolve => setTimeout(resolve, 80))
      saved = route.request().postDataJSON().descending
    }
    await route.fulfill({ json: { descending: saved } })
  })
  const pages = Array.from({ length: 10000 }, (_, order) => ({
    id: String(order), sourceId: 'd2l-zh', title: '单元' + order, order, localPath: 'page.html',
  }))
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: { pages, trash: [] } }))
  await page.goto('/')
  await expect(page.locator('.tree-row.selected')).toBeInViewport()
  const button = page.locator('.chapter-order')
  await expect(button).toBeEnabled()
  await button.evaluate(el => { for (let i = 0; i < 100; i++) (el as HTMLButtonElement).click() })
  await expect.poll(() => writes).toBe(2)
  await expect.poll(() => saved).toBe(false)
  await button.press('Space')
  await expect(page.locator('.tree-row.selected')).toBeInViewport()
  await expect(page.locator('.tree-title').last()).toHaveText('单元0')
  expect(await page.locator('.tree-row').count()).toBeLessThan(50)
  await expect.poll(() => saved).toBe(true)
})

test('switching books during a delayed save never applies the wrong order', async ({ page }) => {
  const books = [{ id: 'd2l-zh', name: '资料甲' }, { id: 'other', name: '资料乙' }]
  await page.route('**/api/sources', route => route.fulfill({ json: books.map(b => ({ ...b, enabled: true, kind: 'book' })) }))
  await page.route('**/api/library/other/chapters', route => route.fulfill({ json: { pages: [
    { id: 'page', sourceId: 'other', title: '乙章节', order: 0 },
  ], trash: [] } }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const saved = new Map<string, boolean>()
  await page.route('**/api/chapter-order/*', async route => {
    const id = route.request().url().split('/').pop()!
    if (route.request().method() === 'PUT') {
      if (id === 'd2l-zh') await gate
      saved.set(id, route.request().postDataJSON().descending)
    }
    await route.fulfill({ json: { descending: saved.get(id) ?? false } })
  })
  await page.goto('/')
  const button = page.locator('.chapter-order')
  await button.click()
  await page.locator('.source-trigger').click()
  await page.locator('.source-option').filter({ hasText: '资料乙' }).click()
  await expect(button).toHaveText('↑正序')
  await button.click()
  await expect.poll(() => saved.get('other')).toBe(true)
  await button.click()
  await expect.poll(() => saved.get('other')).toBe(false)
  release()
  await expect.poll(() => saved.get('d2l-zh')).toBe(true)
  await expect(button).toHaveText('↑正序')
})

test('search, bookmarks and review keep the current direction on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route(endpoint, route => route.fulfill({ json: { descending: true } }))
  await page.route("**/api/library/d2l-zh/chapters/page/state", route => route.fulfill({ json: { state: null } }))
  const pages = ['page', 'x', 'y', 'z'].map((id, order) => ({
    id, title: '目录' + id, order, sourceId: 'd2l-zh', localPath: 'page.html',
  }))
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: { pages, trash: [] } }))
  await page.route('**/api/sources/d2l-zh/states', route => route.fulfill({ json: {
    states: ['x', 'y', 'z'].map(pageId => ({
      pageId, progress: 30, note: '', bookmarked: pageId !== 'z', review_flag: pageId !== 'x',
    })),
  } }))
  await page.goto('/')
  await page.getByRole('button', { name: '章节目录', exact: true }).click()
  await page.getByLabel('搜索章节').fill('目录')
  const titles = page.locator('.tree-title')
  await expect(titles).toHaveText(['目录z','目录y','目录x','目录page'])
  await page.locator('.rail-filter-pill').filter({ hasText: '书签' }).click()
  await expect(titles).toHaveText(['目录y','目录x'])
  await page.locator('.rail-filter-pill').filter({ hasText: '待复习' }).click()
  await expect(titles).toHaveText(['目录z','目录y'])
})

test('collapsing a large folder while scrolled deep in a virtualized catalog stays visible', async ({ page }) => {
  const pages = [
    { id: 'folder', sourceId: 'd2l-zh', title: '折叠组', order: 0, localPath: 'page.html', parentId: null },
    ...Array.from({ length: 45 }, (_, i) => ({
      id: `child-${i}`, sourceId: 'd2l-zh', title: `子章${i}`, order: i + 1, localPath: 'page.html', parentId: 'folder',
    })),
    ...Array.from({ length: 55 }, (_, i) => ({
      id: `tail-${i}`, sourceId: 'd2l-zh', title: `尾章${i}`, order: 50 + i, localPath: 'page.html', parentId: null,
    })),
  ]
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: { pages, trash: [] } }))
  await page.goto('/')
  const nav = page.locator('nav.tree.windowed')
  await expect(nav).toBeVisible()
  // Collapse folder at top, then expand and scroll to bottom, then collapse via descending order
  await page.locator('.chapter-order').click()
  // In descending order, 'folder' is near the bottom (after 55 tail items) and its 45 children follow it.
  await nav.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(page.locator('.tree-row').first()).toBeVisible()
  const toggleBtn = page.getByRole('button', { name: '折叠折叠组' })
  // Scroll up slightly to bring the folder toggle into view while still deeply scrolled
  await nav.evaluate(el => { el.scrollTop = 55 * 34 })
  await expect(toggleBtn).toBeVisible()
  await toggleBtn.click()
  // After collapsing 45 children, 56 rows remain (> 48 so still virtualized); rows must stay visible, never blank.
  await expect(page.locator('.tree-row').first()).toBeVisible()
  expect(await page.locator('.tree-row').count()).toBeGreaterThan(0)
})
