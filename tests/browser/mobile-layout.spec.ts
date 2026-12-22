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
