import { expect, test } from '@playwright/test'

// Keep snapshot fixtures independent of saved edits from earlier browser tests.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: {
    pages: [{ id: 'page', sourceId: 'd2l-zh', title: '选区检查', localPath: 'page.html', order: 0 }], trash: [],
  } }))
})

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

test('reader tables support drag-resizing columns/rows, persistence, double-click reset, and reset button without triggering selection toolbar', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    localStorage.setItem('learning-library:right-open', 'false')
  })
  await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<main>${sample}</main>`,
  }))

  await page.goto('/')
  const shell = page.locator('.snapshot-table-shell').first()
  const frame = shell.locator('.snapshot-table-scroll')
  const table = frame.locator('table')
  await expect(table).toBeVisible()
  await page.evaluate(() => document.fonts.ready)

  const resetBtn = shell.locator('.snapshot-table-reset-btn')
  await expect(resetBtn).toBeHidden()

  const firstTh = table.locator('thead th').nth(0)
  const secondTh = table.locator('thead th').nth(1)
  const firstBodyRow = table.locator('tbody tr').nth(0)

  const initCol0Width = (await firstTh.boundingBox())!.width
  const initCol1Width = (await secondTh.boundingBox())!.width
  const initRow0Height = (await firstBodyRow.boundingBox())!.height

  // Drag first column right border +140px
  const colResizer = firstTh.locator('.table-col-resizer')
  const colBox = (await colResizer.boundingBox())!
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(colBox.x + colBox.width / 2 + 140, colBox.y + colBox.height / 2, { steps: 6 })
  await page.mouse.up()

  // Must not trigger selection toolbar
  await expect(page.getByRole('toolbar', { name: '选区操作' })).toHaveCount(0)
  await expect(table).toHaveClass(/is-col-resized/)
  await expect(resetBtn).toBeVisible()

  const resizedCol0Width = (await firstTh.boundingBox())!.width
  const resizedCol1Width = (await secondTh.boundingBox())!.width
  expect(resizedCol0Width).toBeGreaterThan(initCol0Width + 100)
  // Sibling column should not be squished
  expect(Math.abs(resizedCol1Width - initCol1Width)).toBeLessThan(6)

  // Drag first body row bottom border +60px
  const rowResizer = firstBodyRow.locator('td').first().locator('.table-row-resizer')
  const rowBox = (await rowResizer.boundingBox())!
  await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2 + 60, { steps: 6 })
  await page.mouse.up()

  await expect(page.getByRole('toolbar', { name: '选区操作' })).toHaveCount(0)
  const resizedRow0Height = (await firstBodyRow.boundingBox())!.height
  expect(resizedRow0Height).toBeGreaterThan(initRow0Height + 40)

  // Reload page and verify persistence from localStorage
  await page.reload()
  await expect(table).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  await expect(table).toHaveClass(/is-col-resized/)
  await expect(resetBtn).toBeVisible()
  expect(Math.abs((await firstTh.boundingBox())!.width - resizedCol0Width)).toBeLessThan(3)
  expect(Math.abs((await firstBodyRow.boundingBox())!.height - resizedRow0Height)).toBeLessThan(3)

  // Double-click column right border resets column width
  await firstTh.locator('.table-col-resizer').dblclick()
  await expect(table).not.toHaveClass(/is-col-resized/)
  expect(Math.abs((await firstTh.boundingBox())!.width - initCol0Width)).toBeLessThan(3)
  // Row height is still custom, so reset button remains visible
  await expect(resetBtn).toBeVisible()

  // Double-click row bottom border resets row height
  await firstBodyRow.locator('td').first().locator('.table-row-resizer').dblclick()
  expect(Math.abs((await firstBodyRow.boundingBox())!.height - initRow0Height)).toBeLessThan(3)
  await expect(resetBtn).toBeHidden()

  // Drag again and use the floating reset button to clear everything
  const colBox2 = (await firstTh.locator('.table-col-resizer').boundingBox())!
  await page.mouse.move(colBox2.x + colBox2.width / 2, colBox2.y + colBox2.height / 2)
  await page.mouse.down()
  await page.mouse.move(colBox2.x + colBox2.width / 2 + 100, colBox2.y + colBox2.height / 2, { steps: 4 })
  await page.mouse.up()
  await expect(resetBtn).toBeVisible()

  await resetBtn.click()
  await expect(table).not.toHaveClass(/is-col-resized/)
  await expect(resetBtn).toBeHidden()
  const stored = await page.evaluate(() => localStorage.getItem('learning-library:table-sizes'))
  expect(stored).toBeNull()
})

test('Markdown <br> whitelist renders in tables/paragraphs while keeping code, math, XSS literal and preserving HTML-to-Markdown roundtrip', async ({ page }) => {
  await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
    contentType: 'text/html',
    body: '<main><table><thead><tr><th>列1</th><th>列2</th></tr></thead><tbody><tr><td>甲<br>乙</td><td>丙</td></tr></tbody></table></main>',
  }))
  await page.goto('/')
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  await page.getByRole('group', { name: '写作模式' }).getByRole('button', { name: 'Markdown', exact: true }).click()
  const confirmBtn = page.getByRole('alertdialog').getByRole('button', { name: '切换查看/编辑' })
  if (await confirmBtn.isVisible()) {
    await confirmBtn.click()
  }
  const editor = page.getByLabel('章节正文', { exact: true })
  // First verify HTML -> Markdown table <br> preservation
  await expect(editor).toContainText('| 甲<br>乙 | 丙 |')

  // Now verify Markdown -> HTML <br> whitelist, code/math/XSS safety in live preview
  const source = [
    '段落第一行<br>第二行<br/>第三行<BR />第四行',
    '',
    '| 分类 | 内容 |',
    '| --- | --- |',
    '| 换行 | 第一点<br>第二点<br/>第三点<BR />第四点 |',
    '| 代码 | `<br>` 和 `<br />` |',
    '| 安全 | <br onclick=1> |',
  ].join('\n')
  await editor.fill(source)
  await page.getByRole('button', { name: '实时预览' }).click()
  const preview = page.getByLabel('Markdown 预览')
  await expect(preview.locator('p br')).toHaveCount(3)
  await expect(preview.locator('table tbody tr').nth(0).locator('td').nth(1).locator('br')).toHaveCount(3)
  await expect(preview.locator('table tbody tr').nth(1).locator('td').nth(1).locator('code')).toHaveText(['<br>', '<br />'])
  await expect(preview.locator('table tbody tr').nth(2).locator('td').nth(1)).toHaveText('<br onclick=1>')
  await expect(preview.locator('table tbody tr').nth(2).locator('td').nth(1).locator('br')).toHaveCount(0)
})

test('reset button is never clipped inside overflow:hidden containers, no blue resize line lingers after drag/scroll, and no bottom scrollbar gap appears', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem('learning-library:right-open', 'false'))
  await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<main><div class="panel-tabset"><div class="tab-content"><div class="tab-pane active">${sample}</div></div></div></main>`,
  }))

  await page.goto('/')
  const tabset = page.locator('.panel-tabset').first()
  const shell = tabset.locator('.snapshot-table-shell').first()
  const frame = shell.locator('.snapshot-table-scroll')
  const table = frame.locator('table')
  const resetBtn = shell.locator('.snapshot-table-reset-btn')
  await expect(table).toBeVisible()

  // Drag column 0 very wide so table overflows horizontally
  const firstTh = table.locator('thead th').nth(0)
  const colResizer = firstTh.locator('.table-col-resizer')
  const colBox = (await colResizer.boundingBox())!
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(colBox.x + colBox.width / 2 + 520, colBox.y + colBox.height / 2, { steps: 6 })
  await page.mouse.up()

  // Reset button must be completely inside shell & tabset (top >= shell.top, never clipped)
  await expect(resetBtn).toBeVisible()
  const shellBox = (await shell.boundingBox())!
  const tabBox = (await tabset.boundingBox())!
  const btnBox = (await resetBtn.boundingBox())!
  expect(btnBox.y).toBeGreaterThanOrEqual(shellBox.y - 1)
  expect(btnBox.y).toBeGreaterThanOrEqual(tabBox.y)

  // No lingering is-hover or is-dragging blue resize line after pointerup + horizontal scroll
  await frame.evaluate(el => { el.scrollLeft = 120 })
  await expect(table.locator('.table-col-resizer.is-hover, .table-col-resizer.is-dragging')).toHaveCount(0)

  // Bottom border of scroll frame must hug table tightly (no ~11px transparent scrollbar gap)
  const frameBox = (await frame.boundingBox())!
  const tableBox = (await table.boundingBox())!
  expect(Math.abs((frameBox.y + frameBox.height) - (tableBox.y + tableBox.height))).toBeLessThanOrEqual(3)
})
