import { expect, test } from '@playwright/test'

const sample = `<table>
  <thead><tr><th>项目</th><th>参数名称</th><th>需要检查的条件</th></tr></thead>
  <tbody>
    <tr><td>设置开关</td><td>isEnabled</td><td>缺省值和手动关闭</td></tr>
    <tr><td>任务状态</td><td>statusCode</td><td>任务完成后的返回结果</td></tr>
  </tbody>
</table>`

for (const width of [1440, 390]) {
  test(`reader tables fill the article and contain overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript(() => localStorage.setItem('learning-library:right-open', 'false'))
    const wide = '<td>configurationValue</td>'.repeat(16)
    await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
      contentType: 'text/html',
      body: `<main>${sample}<table><tr><td>${'longValue'.repeat(60)}</td></tr></table>
        <table><tr>${wide}</tr></table></main>`,
    }))
    await page.goto('/')
    const tables = page.locator('.snapshot table')
    await expect(tables).toHaveCount(3)
    await page.evaluate(() => document.fonts.ready)
    const frames = page.locator('.snapshot-table-scroll')
    await expect(frames).toHaveCount(3)
    const normal = frames.first()
    await expect(normal).toHaveCSS('border-radius', '9px')
    const innerWidth = await normal.evaluate(el => el.clientWidth)
    const article = page.locator('.snapshot:has(.snapshot-table-scroll)')
    expect(innerWidth).toBeGreaterThanOrEqual(await article.evaluate(el => el.clientWidth) - 2)
    for (const row of await normal.locator('tr').all()) {
      expect(Math.abs((await row.boundingBox())!.width - innerWidth)).toBeLessThan(1)
    }
    const headers = normal.locator('th')
    expect((await headers.last().boundingBox())!.width).toBeGreaterThan((await headers.first().boundingBox())!.width)

    for (const frame of [frames.nth(1), frames.nth(2)]) {
      expect(await frame.evaluate(el => {
        el.scrollLeft = el.scrollWidth
        return el.scrollLeft
      })).toBeGreaterThan(0)
    }
    for (const container of [article, page.locator('.center-stage'), page.locator('html')]) {
      expect(await container.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }

    await normal.locator('td').first().evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const selection = getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    })
    await expect(page.getByRole('toolbar', { name: '选区操作' })).toBeVisible()
  })
}
