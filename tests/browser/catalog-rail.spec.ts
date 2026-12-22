import { expect, test } from '@playwright/test'

for (const width of [1728, 1280, 390]) {
  test(`long source and chapter titles keep the catalog controls usable at ${width}px`, async ({ page }) => {
    const name = 'PixCake-AllQT 客户端架构全景指南 · 长书名布局与底部抽屉宽度测试'
    const title = '5.1 链路一：冷启动与登录鉴权链路及相关客户端模块架构与初始化流程'
    await page.setViewportSize({ width, height: 844 })
    await page.addInitScript(() => localStorage.setItem('learning-library:right-open', 'false'))
    await page.route('**/api/sources', route => route.fulfill({ json: [
      { id: 'd2l-zh', name, kind: 'book', enabled: true },
    ] }))
    await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: {
      pages: [{ id: 'page', sourceId: 'd2l-zh', title, localPath: 'page.html', order: 0 }], trash: [],
    } }))
    await page.goto('/')
    const rail = page.locator('.catalog-rail')
    if (width === 390) await page.getByRole('button', { name: '章节目录', exact: true }).click()
    await expect(rail.locator('.source-trigger-name')).toHaveAttribute('title', name)
    await expect(rail.locator('.tree-title')).toHaveAttribute('title', title)
    await page.evaluate(() => document.fonts.ready)
    expect((await rail.boundingBox())!.width).toBe(width === 390 ? 390 : 272)
    expect((await page.locator('.center-stage').boundingBox())!.x).toBe(width === 390 ? 0 : 272)
    for (const selector of ['.source-trigger-name', '.tree-title']) {
      const text = rail.locator(selector)
      await expect(text).toHaveCSS('text-overflow', 'ellipsis')
      expect(await text.evaluate(el => el.scrollWidth > el.clientWidth && !getComputedStyle(el).display.includes('flex'))).toBe(true)
    }
    const controls = rail.locator('.source-trigger, .rail-search-row button, .rail-filter-pill, .tree-title')
    expect(await controls.evaluateAll(nodes => nodes.every(el => {
      const bounds = el.getBoundingClientRect()
      const parent = el.closest('.catalog-rail')!.getBoundingClientRect()
      return bounds.left >= parent.left && bounds.right <= parent.right
    }))).toBe(true)
    await rail.locator('.source-trigger').click()
    await expect(rail.getByRole('menu')).toBeVisible()
    await rail.locator('.source-trigger').click()
    await rail.getByRole('button', { name: '待复习' }).click()
    await expect(rail.getByRole('button', { name: '待复习' })).toHaveAttribute('aria-pressed', 'true')
    await rail.getByRole('button', { name: '全部' }).click()
    await rail.locator('.rail-search-row button').click()
    await expect(page.getByRole('menu').or(page.getByRole('dialog'))).toBeVisible()
  })
}
