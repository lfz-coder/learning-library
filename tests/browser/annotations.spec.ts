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

  // Enable formula object annotation in Reading Settings before hovering formula
  await page.getByRole('button', { name: '阅读设置' }).click()
  await page.getByRole('group', { name: '对象批注类型' }).getByRole('button', { name: '公式', exact: true }).click()
  await page.getByRole('button', { name: '阅读设置' }).click()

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
  await page.getByRole('tab', { name: /标注/ }).click()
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
  await page.getByRole('tab', { name: /标注/ }).click()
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

test('page note expands as draggable floating sheet with maximize toggle, autosave, z-index coexistence and mobile bottom sheet', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Reader pane is visible; expand "我的学习笔记" from right companion panel
  await expect(page.locator('#first')).toBeVisible()
  await page.getByRole('button', { name: '展开编辑学习笔记' }).click()

  const noteSheet = page.getByRole('region', { name: '展开编辑学习笔记' })
  await expect(noteSheet).toBeVisible()
  await expect(page.locator('#companion-panel .note-label, #companion-panel .note-preview-box')).toHaveCount(0)
  // Reader content remains mounted & visible behind the floating sheet
  await expect(page.locator('#first')).toBeVisible()

  // Initial position is centered and respects top safe boundary (>= 64px)
  const initialBox = (await noteSheet.boundingBox())!
  expect(initialBox.y).toBeGreaterThanOrEqual(64)
  expect(initialBox.width).toBeGreaterThanOrEqual(700)
  expect(Math.abs((initialBox.x + initialBox.width / 2) - 640)).toBeLessThan(28)

  // Drag header above top bar -> clamped >= 64px
  const header = noteSheet.locator('.page-note-sheet-header')
  const hBox = (await header.boundingBox())!
  await page.mouse.move(hBox.x + 120, hBox.y + hBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(hBox.x + 120, -160, { steps: 6 })
  await page.mouse.up()
  const clampedTopBox = (await noteSheet.boundingBox())!
  expect(clampedTopBox.y).toBeGreaterThanOrEqual(64)

  // Drag header far left -> keeps >= 120px visible
  const hBoxLeft = (await header.boundingBox())!
  await page.mouse.move(hBoxLeft.x + 160, hBoxLeft.y + hBoxLeft.height / 2)
  await page.mouse.down()
  await page.mouse.move(-900, hBoxLeft.y + 40, { steps: 6 })
  await page.mouse.up()
  const clampedLeftBox = (await noteSheet.boundingBox())!
  expect(clampedLeftBox.x + clampedLeftBox.width).toBeGreaterThanOrEqual(118)

  // Drag back into view and double-click header -> resets smoothly back to center
  const hBoxBack = (await header.boundingBox())!
  await page.mouse.move(hBoxBack.x + hBoxBack.width - 10, hBoxBack.y + hBoxBack.height / 2)
  await page.mouse.down()
  await page.mouse.move(640, hBoxBack.y + 40, { steps: 6 })
  await page.mouse.up()
  const hBoxReset = (await header.boundingBox())!
  await page.mouse.dblclick(hBoxReset.x + 160, hBoxReset.y + hBoxReset.height / 2)
  await page.waitForTimeout(300)
  const resetBox = (await noteSheet.boundingBox())!
  expect(Math.abs((resetBox.x + resetBox.width / 2) - 640)).toBeLessThan(28)

  // Toggle Maximize -> expands to spacious workspace, then Restore -> returns to floating sheet
  await noteSheet.getByRole('button', { name: '最大化' }).click()
  await expect(noteSheet).toHaveClass(/is-maximized/)
  const maxBox = (await noteSheet.boundingBox())!
  expect(maxBox.width).toBeGreaterThan(1200)
  expect(maxBox.height).toBeGreaterThan(680)

  await noteSheet.getByRole('button', { name: '恢复浮窗' }).click()
  await expect(noteSheet).not.toHaveClass(/is-maximized/)
  const restoredBox = (await noteSheet.boundingBox())!
  expect(Math.abs(restoredBox.width - initialBox.width)).toBeLessThan(10)

  // Type into CodeMirror editor -> live preview, word count, and autosave status update
  const cmContent = noteSheet.locator('.cm-content')
  await cmContent.click()
  await page.keyboard.type('## 章节总结\n线性回归核心公式 $y = Wx + b$ 非常清晰。')
  await expect(noteSheet.getByTestId('page-note-word-count')).not.toHaveText('0 字')
  await expect(noteSheet.getByTestId('page-note-save-status')).toHaveText('已自动保存', { timeout: 5000 })
  const preview = noteSheet.getByLabel('笔记实时预览')
  await expect(preview.locator('h2')).toHaveText('章节总结')
  await expect(preview.locator('.katex')).toBeVisible()

  // Drag note sheet slightly right so we can select text and open StickyNoteSheet alongside it
  const hBoxAside = (await header.boundingBox())!
  await page.mouse.move(hBoxAside.x + 120, hBoxAside.y + hBoxAside.height / 2)
  await page.mouse.down()
  await page.mouse.move(hBoxAside.x + 480, hBoxAside.y + 40, { steps: 6 })
  await page.mouse.up()

  // Coexistence with StickyNoteSheet: open sticky note while page note is still open
  await selectAndAnnotate(page, '#first', 0, 4)
  const stickySheet = page.getByRole('region', { name: '原文便利贴' })
  await expect(stickySheet).toBeVisible()
  await expect(noteSheet).toBeVisible()

  // Newly opened stickySheet should be on top of noteSheet
  const zSticky1 = await stickySheet.evaluate(el => Number(getComputedStyle(el).zIndex))
  const zNote1 = await noteSheet.evaluate(el => Number(getComputedStyle(el).zIndex))
  expect(zSticky1).toBeGreaterThan(zNote1)

  // Click noteSheet header -> brings noteSheet to front
  await noteSheet.locator('.page-note-sheet-title').click()
  const zSticky2 = await stickySheet.evaluate(el => Number(getComputedStyle(el).zIndex))
  const zNote2 = await noteSheet.evaluate(el => Number(getComputedStyle(el).zIndex))
  expect(zNote2).toBeGreaterThan(zSticky2)

  // Press Esc -> closes only the topmost sheet (noteSheet), stickySheet stays open
  await page.keyboard.press('Escape')
  await expect(noteSheet).toHaveCount(0)
  await expect(stickySheet).toBeVisible()
  await stickySheet.getByLabel('关闭便利贴').click()
  await expect(stickySheet).toHaveCount(0)

  // Mobile 390px viewport: reload verifies persisted note and bottom sheet fits without horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await page.getByRole('button', { name: '学习伴侣栏' }).click()
  await page.getByRole('button', { name: '展开编辑学习笔记' }).click()
  await expect(noteSheet).toBeVisible()
  await expect(noteSheet).toHaveClass(/is-mobile/)
  await expect(noteSheet.getByLabel('笔记实时预览')).toContainText('章节总结')
  const mobileBox = (await noteSheet.boundingBox())!
  expect(mobileBox.x).toBeGreaterThanOrEqual(0)
  expect(mobileBox.x + mobileBox.width).toBeLessThanOrEqual(390)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('page note supports edit, split and full preview modes with smart defaults and double-click to edit', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Navigate to a fresh chapter with an empty note
  await page.getByRole('button', { name: '下一节', exact: true }).click()
  await expect(page.locator('.snapshot #chapter')).toHaveText('目标正文')

  await page.getByRole('button', { name: '展开编辑学习笔记' }).click()
  const noteSheet = page.getByRole('region', { name: '展开编辑学习笔记' })
  await expect(noteSheet).toBeVisible()

  const viewSwitch = noteSheet.getByRole('group', { name: '笔记视图模式' })
  const editBtn = viewSwitch.getByRole('button', { name: '编辑', exact: true })
  const splitBtn = viewSwitch.getByRole('button', { name: '分栏', exact: true })
  const previewBtn = viewSwitch.getByRole('button', { name: '预览', exact: true })
  const formatToolbar = noteSheet.getByRole('toolbar', { name: '笔记快捷格式' })
  const editorPane = noteSheet.locator('.page-note-editor-pane')
  const previewPane = noteSheet.getByLabel('笔记实时预览')

  async function expectSingleActiveMode(expected: 'edit' | 'split' | 'preview') {
    await expect(viewSwitch).toHaveClass(/segmented/)
    await expect(viewSwitch.locator('.page-note-view-thumb')).toHaveCount(1)
    await expect(viewSwitch.locator('button[aria-pressed="true"]')).toHaveCount(1)
    await expect(viewSwitch.locator('button.active')).toHaveCount(1)
    const activeBtn = expected === 'edit' ? editBtn : expected === 'split' ? splitBtn : previewBtn
    await expect(activeBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(activeBtn).toHaveClass(/active/)
  }

  // 1. Empty note defaults to split mode with format toolbar, editor, preview, and footer visible
  await expectSingleActiveMode('split')
  await expect(formatToolbar).toBeVisible()
  await expect(editorPane).toBeVisible()
  await expect(previewPane).toBeVisible()
  await expect(noteSheet.getByTestId('page-note-word-count')).toBeVisible()
  await expect(noteSheet.getByTestId('page-note-save-status')).toBeVisible()

  const splitSwitchBox = (await viewSwitch.boundingBox())!

  // 2. Switch to edit mode: full-width editor, preview hidden, switch position stable
  await editBtn.click()
  await expectSingleActiveMode('edit')
  await expect(formatToolbar).toBeVisible()
  await expect(editorPane).toBeVisible()
  await expect(previewPane).toHaveCount(0)
  const editSwitchBox = (await viewSwitch.boundingBox())!
  expect(Math.abs(editSwitchBox.x - splitSwitchBox.x)).toBeLessThan(2)
  expect(Math.abs(editSwitchBox.y - splitSwitchBox.y)).toBeLessThan(2)

  // Typing content while in edit mode does NOT reset the user's selected mode
  const cmContent = noteSheet.locator('.cm-content')
  await cmContent.click()
  await page.keyboard.type('## 梯度下降推导\n核心更新公式 $\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$。\n\n```python\nloss.backward()\n```')
  await expect(noteSheet.getByTestId('page-note-word-count')).not.toHaveText('0 字')
  await expect(noteSheet.getByTestId('page-note-save-status')).toHaveText('已自动保存', { timeout: 5000 })
  await expectSingleActiveMode('edit')
  await expect(previewPane).toHaveCount(0)

  // 3. Switch to full preview mode: editor & format toolbar hidden, full preview rendered, footer kept, switch stable
  await previewBtn.click()
  await expectSingleActiveMode('preview')
  await expect(formatToolbar).toHaveCount(0)
  await expect(editorPane).toHaveCount(0)
  await expect(previewPane).toBeVisible()
  await expect(previewPane).toHaveClass(/is-full-preview/)
  await expect(previewPane.locator('h2')).toHaveText('梯度下降推导')
  await expect(previewPane.locator('.katex')).toBeVisible()
  await expect(previewPane.locator('pre code')).toContainText('loss.backward()')
  await expect(noteSheet.getByTestId('page-note-word-count')).not.toHaveText('0 字')
  await expect(noteSheet.getByTestId('page-note-save-status')).toBeVisible()
  const previewSwitchBox = (await viewSwitch.boundingBox())!
  expect(Math.abs(previewSwitchBox.x - splitSwitchBox.x)).toBeLessThan(2)
  expect(Math.abs(previewSwitchBox.y - splitSwitchBox.y)).toBeLessThan(2)

  // Full preview also works when maximized
  await noteSheet.getByRole('button', { name: '最大化' }).click()
  await expect(noteSheet).toHaveClass(/is-maximized/)
  await expect(previewPane).toHaveClass(/is-full-preview/)
  await noteSheet.getByRole('button', { name: '恢复浮窗' }).click()
  await expect(noteSheet).not.toHaveClass(/is-maximized/)

  // 4. Double-click preview pane switches back to edit mode
  await previewPane.locator('h2').dblclick()
  await expectSingleActiveMode('edit')
  await expect(formatToolbar).toBeVisible()
  await expect(editorPane).toBeVisible()
  await expect(previewPane).toHaveCount(0)

  // 5. Close and reopen: non-empty note defaults to full preview with format toolbar hidden
  await noteSheet.getByRole('button', { name: '收起学习笔记' }).click()
  await expect(noteSheet).toHaveCount(0)
  await page.getByRole('button', { name: '展开编辑学习笔记' }).click()
  await expect(noteSheet).toBeVisible()
  await expectSingleActiveMode('preview')
  await expect(formatToolbar).toHaveCount(0)
  await expect(editorPane).toHaveCount(0)
  await expect(previewPane).toBeVisible()
  await expect(previewPane.locator('h2')).toHaveText('梯度下降推导')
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

test('trailing newline on list item annotation still renders sticky-note marker and new capture trims trailing newline', async ({ page, request }) => {
  const title = '列表项尾随换行便利贴脚标回归'
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title,
      parentId: null,
      body: [
        '<ul>',
        '<li><strong>中途杀掉清缓存进程会影响新进程吗？</strong> 不会。清缓存属于幂等的维护任务，等下次退出时再继续清即可。</li>',
        '<li>第二条列表项用于验证跨边界划选自动裁剪尾随换行符。</li>',
        '</ul>',
      ].join('\n'),
    },
  })
  expect(created.ok()).toBeTruthy()
  const createdData = await created.json()
  const pageId = createdData.page?.id ?? createdData.id
  expect(pageId).toBeTruthy()

  const legacyNoteId = `legacy-trailing-nl-${Date.now()}`
  const legacyQuote = '中途杀掉清缓存进程会影响新进程吗？ 不会。清缓存属于幂等的维护任务，等下次退出时再继续清即可。\n'
  const now = new Date().toISOString()

  try {
    // Seed a historical annotation whose quote/anchor.exact ends with '\n' and has sticky-note content
    const seedResp = await request.post('/api/notes', {
      data: {
        note: {
          id: legacyNoteId,
          source_id: 'd2l-zh',
          page_id: pageId,
          page_title: title,
          quote: legacyQuote,
          content: '历史批注：即使锚点末尾带有换行符，也必须渲染便利贴脚标。',
          anchor: {
            start: 0,
            exact: legacyQuote,
            prefix: '',
            suffix: '第二条列表项用于验证跨边界划选自动裁剪尾随换行符。',
          },
          color: 'amber',
          style: 'highlight',
          tags: ['重点'],
          cloze: false,
          created_at: now,
          updated_at: now,
        },
      },
    })
    expect(seedResp.ok()).toBeTruthy()

    await page.goto('/')
    await page.getByRole('button', { name: title, exact: true }).click()

    const markers = page.locator('.passage-marker')
    await expect(page.locator('.highlight-rect')).not.toHaveCount(0)
    await expect(markers).toHaveCount(1)
    await expect(markers.first()).toBeVisible()

    // Clicking the restored sticky-note marker opens the historical note in reading view
    await markers.first().click()
    const editor = page.getByRole('region', { name: '原文便利贴' })
    await expect(editor).toBeVisible()
    await expect(editor).toContainText('历史批注：即使锚点末尾带有换行符，也必须渲染便利贴脚标。')
    await editor.getByLabel('关闭便利贴').click()

    // Select the second <li> across its trailing newline node and create a new sticky note
    await page.locator('.snapshot ul').evaluate(ul => {
      const items = ul.querySelectorAll('li')
      const secondLi = items[1]
      const range = document.createRange()
      range.setStart(secondLi.firstChild!, 0)
      if (secondLi.nextSibling && secondLi.nextSibling.nodeType === Node.TEXT_NODE) {
        range.setEnd(secondLi.nextSibling, secondLi.nextSibling.textContent?.length ?? 0)
      } else {
        range.setEndAfter(secondLi)
      }
      const sel = getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      ul.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    })
    await page.getByRole('toolbar', { name: '选区操作' }).getByRole('button', { name: '写便利贴' }).click()
    await editor.getByRole('textbox', { name: '便利贴内容' }).fill('新划选列表项便利贴')
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor).toHaveCount(0)
    await expect(markers).toHaveCount(2)

    // Verify newly persisted note has no trailing whitespace/newline in quote or anchor.exact
    const listResp = await request.get(`/api/notes?sourceId=d2l-zh&pageId=${encodeURIComponent(pageId)}`)
    expect(listResp.ok()).toBeTruthy()
    const listData = await listResp.json()
    const notes = Array.isArray(listData) ? listData : (listData.notes ?? [])
    const newlyCreated = notes.find((n: { id: string }) => n.id !== legacyNoteId)
    expect(newlyCreated).toBeTruthy()
    expect(newlyCreated.quote).toBe('第二条列表项用于验证跨边界划选自动裁剪尾随换行符。')
    expect(newlyCreated.anchor?.exact).toBe('第二条列表项用于验证跨边界划选自动裁剪尾随换行符。')
    expect(/\s$/.test(newlyCreated.quote)).toBe(false)
    expect(/\s$/.test(newlyCreated.anchor?.exact ?? '')).toBe(false)
  } finally {
    const listResp = await request.get(`/api/notes?sourceId=d2l-zh&pageId=${encodeURIComponent(pageId)}`).catch(() => null)
    if (listResp?.ok()) {
      const listData = await listResp.json()
      const notes = Array.isArray(listData) ? listData : (listData.notes ?? [])
      for (const n of notes) {
        await request.delete(`/api/notes/${encodeURIComponent(n.id)}`).catch(() => null)
      }
    }
    await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(pageId)}`, { data: {} }).catch(() => null)
    await request.delete(`/api/trash/chapters/d2l-zh/${encodeURIComponent(pageId)}`).catch(() => null)
  }
})

test('highlights render above opaque table & code block backgrounds, stay clipped on horizontal scroll, and keep markers on top', async ({ page, request }) => {
  const title = '表格与代码块高亮层叠及横向滚动裁剪回归'
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title,
      parentId: null,
      body: [
        '<p>普通段落批注回归验证文字，确保正文高亮与便利贴脚标保持正常。</p>',
        '<table>',
        '<thead><tr><th>演进轨道</th><th>实现位置</th><th>适用场景</th><th>核心机制</th></tr></thead>',
        '<tbody><tr>',
        '<td>轨道一：ORM 自动按需补列</td>',
        '<td><code>DBMapper&lt;T&gt;::alterTable()</code></td>',
        '<td>占日常 90% 的向后兼容变更</td>',
        '<td>用 <code>PRAGMA table_info</code> 比对旧表与 C++ 字段绑定，缺列自动拼 <code>ALTER TABLE ... ADD COLUMN</code> 补齐，无需手写升级脚本</td>',
        '</tr></tbody>',
        '</table>',
        '<pre data-lang="python"><code>def migrate_schema(conn):\n    cols = conn.execute("PRAGMA table_info(notes)").fetchall()\n    return [c[1] for c in cols]\n</code></pre>',
      ].join('\n'),
    },
  })
  expect(created.ok()).toBeTruthy()
  const createdData = await created.json()
  const pageId = createdData.page?.id ?? createdData.id
  expect(pageId).toBeTruthy()

  const now = new Date().toISOString()
  const ts = Date.now()
  const seededNotes = [
    {
      id: `tbl-cell-note-${ts}`,
      quote: '用 PRAGMA table_info 比对旧表与 C++ 字段绑定，缺列自动拼 ALTER TABLE ... ADD COLUMN 补齐',
      content: '表格单元格批注：必须显示绿色高亮底色与脚标。',
      color: 'sage',
      style: 'highlight',
      cloze: true,
    },
    {
      id: `pre-code-note-${ts}`,
      quote: 'cols = conn.execute("PRAGMA table_info(notes)").fetchall()',
      content: '代码块批注：必须在代码块背景之上可见。',
      color: 'amber',
      style: 'highlight',
      cloze: false,
    },
    {
      id: `para-note-${ts}`,
      quote: '普通段落批注回归验证文字，确保正文高亮与便利贴脚标保持正常。\n演进轨道',
      content: '正文段落批注回归。',
      color: 'sky',
      style: 'highlight',
      cloze: false,
    },
  ]

  try {
    for (const item of seededNotes) {
      const resp = await request.post('/api/notes', {
        data: {
          note: {
            id: item.id,
            source_id: 'd2l-zh',
            page_id: pageId,
            page_title: title,
            quote: item.quote,
            content: item.content,
            anchor: null,
            color: item.color,
            style: item.style,
            tags: [],
            cloze: item.cloze,
            created_at: now,
            updated_at: now,
          },
        },
      })
      expect(resp.ok()).toBeTruthy()
    }

    await page.goto('/')
    await page.getByRole('button', { name: title, exact: true }).click()
    await expect(page.locator('.snapshot .snapshot-table-scroll')).toBeVisible()
    await expect(page.locator('.passage-marker')).toHaveCount(3)

    // 1. Verify stacking order: .snapshot < .highlight-layer < .passage-marker, and pointer-events: none
    const layerStats = await page.evaluate(() => {
      const snap = document.querySelector('.snapshot') as HTMLElement
      const hl = document.querySelector('.highlight-layer') as HTMLElement
      const marker = document.querySelector('.passage-marker') as HTMLElement
      const snapStyle = getComputedStyle(snap)
      const hlStyle = getComputedStyle(hl)
      const markerStyle = getComputedStyle(marker)
      return {
        snapZ: Number(snapStyle.zIndex),
        hlZ: Number(hlStyle.zIndex),
        markerZ: Number(markerStyle.zIndex),
        hlPointerEvents: hlStyle.pointerEvents,
        hlBlendLight: hlStyle.mixBlendMode,
      }
    })
    expect(layerStats.hlZ).toBeGreaterThan(layerStats.snapZ)
    expect(layerStats.markerZ).toBeGreaterThan(layerStats.hlZ)
    expect(layerStats.hlPointerEvents).toBe('none')
    expect(layerStats.hlBlendLight).toBe('multiply')

    // Verify dark theme blend mode switches to screen
    const darkBlend = await page.evaluate(() => {
      const prev = document.documentElement.getAttribute('data-theme')
      document.documentElement.setAttribute('data-theme', 'koma-night')
      const mode = getComputedStyle(document.querySelector('.highlight-layer')!).mixBlendMode
      if (prev) document.documentElement.setAttribute('data-theme', prev)
      else document.documentElement.removeAttribute('data-theme')
      return mode
    })
    expect(darkBlend).toBe('screen')

    // 2. Verify highlights exist with visible non-zero boxes for table cell (sage), code block (amber), and paragraph (sky)
    for (const color of ['sage', 'amber', 'sky']) {
      const rects = page.locator(`.highlight-rect[data-color="${color}"]`)
      const count = await rects.count()
      expect(count).toBeGreaterThan(0)
      const box = await rects.first().boundingBox()
      expect(box).toBeTruthy()
      expect(box!.width).toBeGreaterThan(10)
      expect(box!.height).toBeGreaterThan(8)
    }

    // 3. Horizontally scroll a wide table and verify table highlights follow text and never overflow .snapshot-table-scroll
    const scrollCheck = await page.evaluate(async () => {
      const scroller = document.querySelector('.snapshot-table-scroll') as HTMLElement
      const table = scroller.querySelector('table') as HTMLTableElement
      table.style.minWidth = '1120px'
      scroller.style.maxWidth = '520px'
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))

      const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
      // Scroll halfway so the 4th column partially enters the right edge
      scroller.scrollLeft = Math.round(maxScroll * 0.65)
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))

      const sRect = scroller.getBoundingClientRect()
      const sageRects = Array.from(document.querySelectorAll('.highlight-rect[data-color="sage"]')).map(el => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, width: r.width, height: r.height }
      })
      const leftBefore = sageRects[0]?.left ?? null

      // Scroll further right to the end
      scroller.scrollLeft = maxScroll
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))

      // The sky selection starts outside the table and ends in its first header.
      // Once that cell scrolls away only the ordinary paragraph should remain.
      const tableTop = table.getBoundingClientRect().top
      const leaked = [...document.querySelectorAll('.highlight-rect[data-color="sky"]')]
        .some(el => el.getBoundingClientRect().top >= tableTop - 1 && el.getBoundingClientRect().left < sRect.left - 2)
      const sageRectsAfter = Array.from(document.querySelectorAll('.highlight-rect[data-color="sage"]')).map(el => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, width: r.width, height: r.height }
      })
      return {
        leaked,
        maxScroll,
        scrollerLeft: sRect.left,
        scrollerRight: sRect.right,
        sageRects,
        sageRectsAfter,
        leftBefore,
        leftAfter: sageRectsAfter[0]?.left ?? null,
      }
    })
    await expect(page.locator('.passage-marker[data-color="sky"]')).toHaveCount(0)
    await page.locator('.snapshot-table-scroll').first().evaluate(el => { el.scrollLeft = 0 })
    await expect(page.locator('.passage-marker[data-color="sky"]')).toHaveCount(1)
    expect(scrollCheck.leaked).toBe(false)
    expect(scrollCheck.maxScroll).toBeGreaterThan(50)
    expect(scrollCheck.sageRects.length).toBeGreaterThan(0)
    for (const r of scrollCheck.sageRects) {
      expect(r.left).toBeGreaterThanOrEqual(scrollCheck.scrollerLeft - 1.5)
      expect(r.right).toBeLessThanOrEqual(scrollCheck.scrollerRight + 1.5)
    }
    expect(scrollCheck.sageRectsAfter.length).toBeGreaterThan(0)
    for (const r of scrollCheck.sageRectsAfter) {
      expect(r.left).toBeGreaterThanOrEqual(scrollCheck.scrollerLeft - 1.5)
      expect(r.right).toBeLessThanOrEqual(scrollCheck.scrollerRight + 1.5)
    }
    if (scrollCheck.leftBefore !== null && scrollCheck.leftAfter !== null) {
      expect(scrollCheck.leftAfter).toBeLessThan(scrollCheck.leftBefore)
    }
  } finally {
    const listResp = await request.get(`/api/notes?sourceId=d2l-zh&pageId=${encodeURIComponent(pageId)}`).catch(() => null)
    if (listResp?.ok()) {
      const listData = await listResp.json()
      const notes = Array.isArray(listData) ? listData : (listData.notes ?? [])
      for (const n of notes) {
        await request.delete(`/api/notes/${encodeURIComponent(n.id)}`).catch(() => null)
      }
    }
    await request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(pageId)}`, { data: {} }).catch(() => null)
    await request.delete(`/api/trash/chapters/d2l-zh/${encodeURIComponent(pageId)}`).catch(() => null)
  }
})
