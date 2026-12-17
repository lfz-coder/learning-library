import { expect, test, type Page } from '@playwright/test'

async function selectAndAnnotate(page: Page, id: string, start: number, end: number, elements = false) {
  await page.locator(id).evaluate(
    (el, args) => {
      const node = args.elements ? el : el.firstChild!
      const range = document.createRange()
      range.setStart(node, args.start)
      range.setEnd(node, args.end)
      const sel = getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    },
    { start, end, elements },
  )
  await page.getByRole('toolbar', { name: '选区操作' }).getByRole('button', { name: '写便利贴' }).click()
}

async function hoverAndAnnotate(page: Page, selector: string) {
  await page.locator(selector).hover()
  await page.getByRole('button', { name: '批注此对象' }).click()
}

test('anchors preserve boundaries, highlights, object identity, non-accidental click, edits and attachments after reload', async ({ page }) => {
  await page.goto('/')
  const marker = page.getByRole('button', { name: '展开原文便利贴' })
  const editor = page.getByRole('region', { name: '原文便利贴' })
  const field = page.getByRole('textbox', { name: '便利贴内容' })

  async function save(text: string, count: number) {
    await field.fill(text)
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor).toHaveCount(0)
    await expect(marker).toHaveCount(count)
  }

  // Casual click on image or formula must NOT open annotation editor
  await page.locator('#mixed img').click()
  await expect(editor).toHaveCount(0)
  await page.locator('#mixed .math').click()
  await expect(editor).toHaveCount(0)

  // Text selection -> floating toolbar -> right-panel editor + non-destructive highlight overlay
  await selectAndAnnotate(page, '#first', 0, 4)
  await save('原笔记', 1)
  await expect(page.locator('.highlight-rect')).toHaveCount(1)

  const endpoint = await page.locator('#first').evaluate(el => {
    const range = document.createRange()
    range.setStart(el.firstChild!, 3)
    range.setEnd(el.firstChild!, 4)
    const rect = range.getBoundingClientRect()
    return { x: rect.right, y: rect.bottom }
  })
  const bounds = await marker.boundingBox()
  expect(Math.abs(bounds!.x - endpoint.x)).toBeLessThan(4)
  expect(Math.abs(bounds!.y - endpoint.y)).toBeLessThan(8)

  await selectAndAnnotate(page, '#first', 0, 4)
  await expect(field).toHaveValue('原笔记')
  await save('改写', 1)

  await selectAndAnnotate(page, '#first', 0, 3)
  await save('少一个字', 2)

  await selectAndAnnotate(page, '#second', 0, 4)
  await save('同文异处', 3)

  // Hover object -> click explicit annotate button
  await hoverAndAnnotate(page, '#mixed img')
  await save('单图', 4)

  await hoverAndAnnotate(page, '#mixed .math')
  await save('单公式', 5)

  await selectAndAnnotate(page, '#mixed', 0, 3, true)
  await save('含公式、图片', 6)
  await selectAndAnnotate(page, '#mixed', 0, 2, true)
  await save('仅文字和图片', 7)
  await selectAndAnnotate(page, '#mixed', 1, 3, true)
  await save('仅图和公式', 8)

  await selectAndAnnotate(page, '#second', 1, 4)
  await field.fill('公式 $x^2$')
  await editor.locator('input[type=file]').setInputFiles({
    name: '记录.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('附件内容'),
  })
  await expect(field).toHaveValue(/记录.txt/)
  await field.evaluate(el => {
    const clipboard = new DataTransfer()
    const png = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WrPM9sAAAAASUVORK5CYII=')
    clipboard.items.add(new File([Uint8Array.from(png, c => c.charCodeAt(0))], '粘贴.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }))
  })
  await expect(field).toHaveValue(/!\[粘贴.png\]/)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(marker).toHaveCount(9)

  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await expect(marker).toHaveCount(9)

  // Open right companion annotations tab and click card
  await page.getByRole('tab', { name: /便利贴/ }).click()
  await page.locator('.annotation-card').filter({ has: page.locator('.annotation-quote', { hasText: /^段选文$/ }) }).click()
  await expect(editor.locator('.katex')).toBeVisible()
  const link = editor.getByRole('link', { name: '记录.txt' })
  expect(await (await page.request.get((await link.getAttribute('href'))!)).text()).toBe('附件内容')
  await expect(editor.locator('img.note-image')).toBeVisible()
  await editor.getByLabel('关闭便利贴').click()

  await marker.first().click()
  await expect(editor).toBeVisible()
  await editor.getByRole('button', { name: '删除', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(marker).toHaveCount(8)

  await page.reload()
  await expect(marker).toHaveCount(8)
})

test('source controls, drawers and reader fit a phone viewport without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()
  await expect(page.getByRole('button', { name: '资料管理' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

  await selectAndAnnotate(page, '#first', 0, 3)
  const editor = page.getByRole('region', { name: '原文便利贴' })
  await expect(editor).toBeVisible()
  const box = await editor.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(390)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('floating paper sheet supports rendered right-panel math, safe drag clamping, prev/next preserving position, reset and edit', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  const sheet = page.getByRole('region', { name: '原文便利贴' })
  const field = page.getByRole('textbox', { name: '便利贴内容' })

  // Create two notes with LaTeX formulas (\( ... \) and $ ... $)
  await selectAndAnnotate(page, '#first', 0, 4)
  await expect(field).toBeVisible()
  await field.fill('浮窗测试 第一条公式：\\(\\hat{y} = \\mathrm{softmax}(\\mathbf{o})\\) 说明概率分布。')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  await selectAndAnnotate(page, '#second', 0, 4)
  await expect(field).toBeVisible()
  await field.fill('浮窗测试 第二条公式：$E = mc^2$ 能量关系。')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  // Right-panel light preview cards render KaTeX and do NOT expose raw \(...\) delimiters
  await page.getByRole('tab', { name: /便利贴/ }).click()
  await page.getByRole('searchbox', { name: '搜索本页便利贴' }).fill('浮窗测试')
  const cards = page.locator('.annotation-card')
  await expect(cards).toHaveCount(2)
  const formulaCard = cards.filter({ hasText: '说明概率分布' })
  const firstSnippet = formulaCard.locator('.annotation-snippet')
  await expect(firstSnippet.locator('.katex')).toBeVisible()
  await expect(firstSnippet).not.toContainText('\\(')
  await expect(firstSnippet).not.toContainText('\\)')

  // Clicking a card opens the centered floating paper sheet in reading mode
  await cards.nth(0).click()
  await expect(cards.nth(0)).toHaveClass(/active/)
  await expect(sheet).toBeVisible()
  await expect(field).toHaveCount(0)
  await expect(sheet.locator('.katex')).toBeVisible()
  await expect(sheet.locator('.sticky-sheet-counter')).toHaveText('1 / 2')

  const initialBox = (await sheet.boundingBox())!
  expect(initialBox.y).toBeGreaterThanOrEqual(64)
  expect(Math.abs((initialBox.x + initialBox.width / 2) - 640)).toBeLessThan(24)

  // Drag header far above top bar -> clamped at top >= 64px
  const header = sheet.locator('.sticky-sheet-header')
  const hBox = (await header.boundingBox())!
  await page.mouse.move(hBox.x + 80, hBox.y + hBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(hBox.x + 80, -180, { steps: 6 })
  await page.mouse.up()
  const clampedTopBox = (await sheet.boundingBox())!
  expect(clampedTopBox.y).toBeGreaterThanOrEqual(64)

  // Drag to a convenient side position, then flip Next/Prev -> position must be preserved
  const hBox2 = (await header.boundingBox())!
  await page.mouse.move(hBox2.x + 120, hBox2.y + hBox2.height / 2)
  await page.mouse.down()
  await page.mouse.move(hBox2.x - 80, hBox2.y + 70, { steps: 6 })
  await page.mouse.up()
  const draggedBox = (await sheet.boundingBox())!
  expect(draggedBox.x).toBeLessThan(initialBox.x - 100)

  await sheet.getByRole('button', { name: '下一条便利贴' }).click()
  await expect(sheet.locator('.sticky-sheet-counter')).toHaveText('2 / 2')
  await expect(sheet).toContainText('说明概率分布')
  const afterNextBox = (await sheet.boundingBox())!
  expect(Math.abs(afterNextBox.x - draggedBox.x)).toBeLessThan(2)
  expect(Math.abs(afterNextBox.y - draggedBox.y)).toBeLessThan(2)

  // Double-click header -> resets smoothly back to center
  const hBox3 = (await header.boundingBox())!
  await page.mouse.dblclick(hBox3.x + 120, hBox3.y + hBox3.height / 2)
  await page.waitForTimeout(300)
  const resetBox = (await sheet.boundingBox())!
  expect(Math.abs((resetBox.x + resetBox.width / 2) - 640)).toBeLessThan(24)

  // Drag header far left -> at least 120px remains visible inside viewport
  const hBox4 = (await header.boundingBox())!
  await page.mouse.move(hBox4.x + 120, hBox4.y + hBox4.height / 2)
  await page.mouse.down()
  await page.mouse.move(-900, hBox4.y + 20, { steps: 6 })
  await page.mouse.up()
  const clampedLeftBox = (await sheet.boundingBox())!
  expect(clampedLeftBox.x + clampedLeftBox.width).toBeGreaterThanOrEqual(118)

  // Switch to edit mode, update content, save
  await sheet.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(field).toBeVisible()
  await field.fill('浮窗测试 已更新：\\(\\hat{y} = \\mathrm{softmax}(\\mathbf{o})\\) 验证通过。')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)
  await expect(cards.first().locator('.annotation-snippet')).toContainText('验证通过')
})

test('chapter references, TOC jump and prev/next navigation work smoothly', async ({ page }) => {
  await page.goto('/')
  // Prev/Next navigation
  await page.locator('.pager-card.next').click()
  await expect(page.getByRole('button', { name: '下一节', exact: true })).toHaveAttribute('aria-current', 'page')
  // TOC extraction
  await page.getByRole('tab', { name: '大纲' }).click()
  await expect(page.locator('.toc-item').filter({ hasText: '目标正文' })).toBeVisible()
  // Go back via prev card and test hover preview + fragment link
  await page.locator('.pager-card.prev').click()
  await page.getByRole('link', { name: '转到下一节' }).hover()
  await expect(page.getByRole('tooltip', { name: '引用预览' })).toContainText('目标正文')
  await page.getByRole('link', { name: '转到下一节' }).click()
  await expect(page.locator('.snapshot #chapter')).toBeInViewport()
  await expect(page.getByRole('button', { name: '下一节', exact: true })).toHaveAttribute('aria-current', 'page')
  expect(new URL(page.url()).hostname).toBe('127.0.0.1')
})

test('an open reader tracks a recovered import until it completes', async ({ page }) => {
  let complete = false
  await page.route('**/api/import', route =>
    route.fulfill({
      json: [
        {
          id: 'already-running',
          sourceId: 'd2l-zh',
          attempt: 1,
          status: complete ? 'succeeded' : 'running',
          progress: complete ? 100 : 50,
          message: complete ? '导入完成' : '已导入 1/2 个页面',
        },
      ],
    }),
  )
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  await expect(page.getByRole('dialog', { name: '资料管理' }).getByRole('button', { name: '取消导入' })).toBeVisible()
  await page.getByRole('button', { name: '返回阅读' }).click()
  await page.getByRole('button', { name: '下一节', exact: true }).click()
  complete = true
  await page.getByRole('button', { name: '资料管理' }).click()
  await expect(page.getByText('本地副本')).toBeVisible()
  await expect(page.getByRole('button', { name: '开始在线导入' })).toHaveCount(0)
  await page.getByRole('tab', { name: /导入任务/ }).click()
  await expect(page.locator('.task-list')).toContainText('100%')
  await page.getByRole('button', { name: '返回阅读' }).click()
  await expect(page.locator('.snapshot #chapter')).toHaveText('目标正文')
})
