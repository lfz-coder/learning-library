import { expect, test } from '@playwright/test'

test('home shelf view renders on startup, filters by shelf & kind, enters reader, and persists startup preference', async ({ page, request }) => {
  const suffix = Date.now().toString(36)
  const grpRes = await request.post('/api/source-groups', { data: { name: `研究书架-${suffix}` } })
  expect(grpRes.ok()).toBe(true)
  const grp = (await grpRes.json()) as { id: string }

  const paperRes = await request.post('/api/sources', {
    data: {
      source: {
        id: `home-paper-${suffix}`,
        name: `扩散模型论文-${suffix}`,
        homepage: '',
        description: 'DDPM 推导精读',
        kind: 'paper',
        groupId: grp.id,
        crawlPattern: '',
        enabled: true,
      },
    },
  })
  expect(paperRes.ok()).toBe(true)

  const notesRes = await request.post('/api/sources', {
    data: {
      source: {
        id: `home-notes-${suffix}`,
        name: `日常调试笔记-${suffix}`,
        homepage: '',
        description: '本地排查记录',
        kind: 'notes',
        crawlPattern: '',
        enabled: true,
      },
    },
  })
  expect(notesRes.ok()).toBe(true)

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')

  // 1. Lands on Home Shelf View by default
  const home = page.getByTestId('home-shelf')
  await expect(home).toBeVisible()
  await expect(page.getByTestId('home-continue-card')).toBeVisible()
  const grid = page.getByTestId('home-card-grid')
  await expect(grid.locator('.home-book-card', { hasText: `扩散模型论文-${suffix}` })).toBeVisible()
  await expect(grid.locator('.home-book-card', { hasText: `日常调试笔记-${suffix}` })).toBeVisible()

  // 2. Filter by kind ('论文')
  const kindGroup = home.getByRole('group', { name: '按内容类型筛选' })
  await kindGroup.getByRole('button', { name: /论文/ }).click()
  await expect(grid.locator('.home-book-card', { hasText: `扩散模型论文-${suffix}` })).toBeVisible()
  await expect(grid.locator('.home-book-card', { hasText: `日常调试笔记-${suffix}` })).toHaveCount(0)

  // Reset kind filter & filter by shelf group
  await home.getByRole('button', { name: '全部类型' }).click()
  await home.getByRole('tab', { name: new RegExp(`研究书架-${suffix}`) }).click()
  await expect(grid.locator('.home-book-card', { hasText: `扩散模型论文-${suffix}` })).toBeVisible()
  await expect(grid.locator('.home-book-card', { hasText: `日常调试笔记-${suffix}` })).toHaveCount(0)

  // Switch between Grid and Compact List views
  await home.getByRole('button', { name: '紧凑列表视图' }).click()
  await expect(home.locator('.home-list-table .home-book-row', { hasText: `扩散模型论文-${suffix}` })).toBeVisible()
  await home.getByRole('button', { name: '卡片网格视图' }).click()
  await expect(grid.locator('.home-book-card', { hasText: `扩散模型论文-${suffix}` })).toBeVisible()

  // 3. Click card to enter 3-pane Reader workbench
  await grid.locator('.home-book-card', { hasText: `扩散模型论文-${suffix}` }).click()
  await expect(home).toBeHidden()
  await expect(page.locator('.workbench')).toBeVisible()
  await expect(page.getByRole('button', { name: '返回书房' })).toBeVisible()

  // 4. Return to Home Shelf via TopBar '返回书房' button
  await page.getByRole('button', { name: '返回书房' }).click()
  await expect(home).toBeVisible()

  // 5. Switch startup preference to '上次阅读' in ReadingSettings and verify persistence on reload
  await page.getByRole('button', { name: '阅读设置' }).click()
  await page.getByRole('button', { name: '上次阅读' }).click()
  await page.reload()
  await expect(page.locator('.workbench')).toBeVisible()
  await expect(page.getByTestId('home-shelf')).toHaveCount(0)

  // 6. Verify mobile viewport on Home Shelf has zero horizontal overflow
  await page.getByRole('button', { name: '返回书房' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(home).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)
})
