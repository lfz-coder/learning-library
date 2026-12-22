import { expect, test } from '@playwright/test'

// Minimal valid 1x1 PNG
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('Tiptap rich editor supports undo/redo, visual table editing (add/remove rows & cols), and preserves clean HTML', async ({ page, request }) => {
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title: 'Tiptap 表格与撤销测试',
      parentId: null,
      body: '<main class="content"><h2 id="sec-tiptap">起始小节</h2><p>原始正文段落</p></main>',
    },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.goto('/')
    await page.getByRole('button', { name: 'Tiptap 表格与撤销测试', exact: true }).click()
    await expect(page.locator('.snapshot')).toContainText('原始正文段落')

    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()

    // 1. Type text, undo, then redo
    const para = field.locator('p').first()
    await para.click()
    await page.keyboard.type('新增文字')
    await expect(field).toContainText('新增文字')

    const undoBtn = page.locator('.tiptap-toolbar').getByRole('button', { name: '撤销', exact: true })
    const redoBtn = page.locator('.tiptap-toolbar').getByRole('button', { name: '重做', exact: true })
    await expect(undoBtn).toBeEnabled()
    await undoBtn.click()
    await expect(field).not.toContainText('新增文字')
    await expect(redoBtn).toBeEnabled()
    await redoBtn.click()
    await expect(field).toContainText('新增文字')

    // 2. Insert a 3x3 table via toolbar table picker
    await page.locator('.tiptap-toolbar').getByRole('button', { name: '表格', exact: true }).click()
    const tablePopover = page.getByRole('dialog', { name: '插入表格' })
    await expect(tablePopover).toBeVisible()
    await tablePopover.getByRole('button', { name: '快捷 3×3' }).click()

    const table = field.locator('table').first()
    await expect(table).toBeVisible()
    await expect(table.locator('tr')).toHaveCount(3)
    await expect(table.locator('tr').first().locator('th, td')).toHaveCount(3)

    // Contextual table bar appears when cursor is inside table
    const tableBar = page.getByRole('toolbar', { name: '表格编辑操作' })
    await expect(tableBar).toBeVisible()

    // Add row below (3 -> 4 rows) and column right (3 -> 4 cols)
    await tableBar.getByRole('button', { name: '下方插行' }).click()
    await expect(table.locator('tr')).toHaveCount(4)

    await tableBar.getByRole('button', { name: '右侧插列' }).click()
    await expect(table.locator('tr').first().locator('th, td')).toHaveCount(4)

    // Delete row (4 -> 3) and delete column (4 -> 3)
    await tableBar.getByRole('button', { name: '删除行' }).click()
    await expect(table.locator('tr')).toHaveCount(3)

    await tableBar.getByRole('button', { name: '删除列' }).click()
    await expect(table.locator('tr').first().locator('th, td')).toHaveCount(3)

    // Type into first header cell and save
    const firstCell = table.locator('th, td').first()
    await firstCell.click()
    await page.keyboard.type('列标题A')

    await page.getByRole('button', { name: '保存章节' }).click()
    await expect(page.locator('.snapshot table')).toBeVisible()
    await expect(page.locator('.snapshot table')).toContainText('列标题A')
    await expect(page.locator('.snapshot h2#sec-tiptap')).toBeVisible()
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})

test('Tiptap rich editor uploads local image and inserts video/audio nodes that render in reading mode', async ({ page, request }) => {
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title: 'Tiptap 富媒体上传测试',
      parentId: null,
      body: '<main class="content"><h2>媒体测试</h2><p>正文段落</p></main>',
    },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.goto('/')
    await page.getByRole('button', { name: 'Tiptap 富媒体上传测试', exact: true }).click()
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()

    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()
    await field.locator('p').first().click()

    // 1. Upload PNG image via hidden image file input
    const imageInput = page.locator('input[aria-label="选择图片文件"]')
    await imageInput.setInputFiles({
      name: 'sample-figure.png',
      mimeType: 'image/png',
      buffer: Buffer.from(SAMPLE_PNG_BASE64, 'base64'),
    })

    const uploadedImg = field.locator('img').first()
    await expect(uploadedImg).toBeVisible()
    const imgSrc = await uploadedImg.getAttribute('src')
    expect(imgSrc).toMatch(/^\/content\/d2l-zh\/assets\/[0-9a-f]{64}\.png$/)

    // Click image to select it and adjust width + caption via contextual image bar
    await uploadedImg.click()
    const imageBar = page.getByRole('toolbar', { name: '图片设置' })
    await expect(imageBar).toBeVisible()
    await imageBar.getByRole('button', { name: '75%' }).click()
    await expect(uploadedImg).toHaveAttribute('data-width', '75%')

    const captionInput = imageBar.getByLabel('图片图注')
    await captionInput.fill('测试架构示意图')
    await captionInput.press('Enter')
    await expect(uploadedImg).toHaveAttribute('data-caption', '测试架构示意图')

    // 2. Upload local MP4 video via hidden video file input
    const videoInput = page.locator('input[aria-label="选择视频文件"]')
    await videoInput.setInputFiles({
      name: 'clip.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.from('\x00\x00\x00\x18ftypmp42video-payload'),
    })

    const editorVideo = field.locator('video').first()
    await expect(editorVideo).toBeVisible()
    const videoSrc = await editorVideo.getAttribute('src')
    expect(videoSrc).toMatch(/^\/content\/d2l-zh\/assets\/[0-9a-f]{64}\.mp4$/)

    // 3. Insert external audio via unified auto-detect media popover (external-link mode)
    await page.locator('.tiptap-toolbar').getByRole('button', { name: '插入媒体', exact: true }).click()
    const mediaPopover = page.getByRole('dialog', { name: '插入媒体' })
    await expect(mediaPopover).toBeVisible()
    await mediaPopover.locator('input[type="checkbox"]').uncheck()
    await mediaPopover.locator('input[type="url"]').fill('https://example.org/demo-audio.mp3')
    await expect(mediaPopover.locator('.media-detect-pill')).toHaveText('音频')
    await mediaPopover.getByRole('button', { name: '插入', exact: true }).click()

    const editorAudio = field.locator('audio').first()
    await expect(editorAudio).toBeVisible()
    await expect(editorAudio).toHaveAttribute('src', 'https://example.org/demo-audio.mp3')

    // 4. Save chapter and verify reading mode (after DOMPurify) preserves img, video.ll-video-el, audio[controls]
    await page.getByRole('button', { name: '保存章节' }).click()
    await expect(page.locator(`.snapshot img[src="${imgSrc}"]`)).toBeVisible()
    await expect(page.locator(`.snapshot video.ll-video-el:has(source[src="${videoSrc}"])`)).toBeVisible()
    await expect(page.locator('.snapshot audio[controls][src="https://example.org/demo-audio.mp3"]')).toBeVisible()
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})

test('Tiptap Phase 2: slash menu inserts callout/details/mermaid, bubble bar formats selection, and reading mode renders SVG', async ({ page, request }) => {
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title: 'Tiptap 结构块与Mermaid测试',
      parentId: null,
      body: '<main class="content"><h2>学习结构块验证</h2><p>这是一段用于划选加粗和高亮测试的正文内容。</p><p></p></main>',
    },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.goto('/')
    await page.getByRole('button', { name: 'Tiptap 结构块与Mermaid测试', exact: true }).click()
    await expect(page.locator('.snapshot')).toContainText('这是一段用于划选加粗和高亮测试的正文内容')

    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()

    // 1. Select text in first paragraph and use floating bubble bar for Bold + Highlight
    const firstP = field.locator('p').first()
    await firstP.click()
    await page.evaluate(() => {
      const p = document.querySelector('.tiptap-body p')
      if (!p || !p.firstChild) return
      const range = document.createRange()
      range.setStart(p.firstChild, 4)
      range.setEnd(p.firstChild, 10)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    })
    // Trigger selection sync
    await firstP.dispatchEvent('mouseup')

    const bubbleBar = page.getByRole('toolbar', { name: '选区快捷格式栏' })
    await expect(bubbleBar).toBeVisible()
    await bubbleBar.getByRole('button', { name: '加粗', exact: true }).click()
    await bubbleBar.getByRole('button', { name: '高亮', exact: true }).click()
    await expect(firstP.locator('strong')).toBeVisible()
    await expect(firstP.locator('mark')).toBeVisible()

    // 2. Use "/" slash command menu to insert Theorem callout, then cycle its badge type
    const lastP = field.locator('p').last()
    await lastP.click()
    await page.keyboard.type('/dingli')
    const slashMenu = page.getByRole('listbox', { name: '斜杠命令菜单' })
    await expect(slashMenu).toBeVisible()
    await expect(slashMenu).toContainText('定理框')
    await page.keyboard.press('Enter')
    await expect(slashMenu).toBeHidden()

    const callout = field.locator('.rich-callout').first()
    await expect(callout).toBeVisible()
    await expect(callout).toHaveAttribute('data-callout', 'theorem')
    await page.keyboard.type('梯度下降在凸函数上收敛到全局最优。')

    // Click top-left callout badge to cycle theorem -> proof -> tip
    const badgeBtn = callout.locator('[data-callout-badge="true"]')
    await badgeBtn.click()
    await expect(callout).toHaveAttribute('data-callout', 'proof')
    await badgeBtn.click()
    await expect(callout).toHaveAttribute('data-callout', 'tip')

    // 3. Insert Collapsible Details block via "/" slash command menu
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    // Move to end of editor document to insert next block cleanly
    await page.evaluate(() => {
      const body = document.querySelector('.tiptap-body')
      if (!body) return
      const range = document.createRange()
      range.selectNodeContents(body)
      range.collapse(false)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    })
    await page.keyboard.press('Enter')
    await page.keyboard.type('/zhedie')
    await expect(slashMenu).toBeVisible()
    await expect(slashMenu).toContainText('折叠块')
    await page.keyboard.press('Enter')
    await expect(field.locator('.rich-details')).toBeVisible()

    // 4. Insert Mermaid diagram via "/" slash command menu and verify live SVG renders
    await page.evaluate(() => {
      const body = document.querySelector('.tiptap-body')
      if (!body) return
      const range = document.createRange()
      range.selectNodeContents(body)
      range.collapse(false)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    })
    await page.keyboard.press('Enter')
    await page.keyboard.type('/mermaid')
    await expect(slashMenu).toBeVisible()
    await expect(slashMenu).toContainText('Mermaid 图表')
    await page.keyboard.press('Enter')

    const editorMermaid = field.locator('.rich-mermaid-editor').first()
    await expect(editorMermaid).toBeVisible()
    await expect(editorMermaid.locator('.rich-mermaid-canvas svg')).toBeVisible({ timeout: 15000 })

    // 5. Save chapter and verify reading mode preserves callout, details, and renders Mermaid SVG
    await page.getByRole('button', { name: '保存章节' }).click()
    await expect(page.locator('.snapshot .rich-callout[data-callout="tip"]')).toBeVisible()
    await expect(page.locator('.snapshot .rich-callout[data-callout="tip"]')).toContainText('梯度下降在凸函数上收敛到全局最优')
    await expect(page.locator('.snapshot details.rich-details > summary')).toBeVisible()
    await expect(page.locator('.snapshot .rich-mermaid .rich-mermaid-canvas svg')).toBeVisible({ timeout: 15000 })
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})

test('Tiptap Callout and Details forbid nesting and replace Callout type in-place from toolbar and slash menu', async ({ page, request }) => {
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title: 'Tiptap 防嵌套与就地切换测试',
      parentId: null,
      body: '<main class="content"><h2>防嵌套验证</h2><p></p></main>',
    },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.goto('/')
    await page.getByRole('button', { name: 'Tiptap 防嵌套与就地切换测试', exact: true }).click()
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()

    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()
    await field.locator('p').last().click()

    const insertTrigger = page.locator('.tiptap-toolbar').getByRole('button', { name: '插入结构块', exact: true })
    const insertPopover = page.getByRole('dialog', { name: '插入学习结构块' })

    // 1. Insert Warning callout via toolbar and type content inside it
    await insertTrigger.click()
    await expect(insertPopover).toBeVisible()
    await insertPopover.getByRole('button', { name: /警告/ }).click()

    const callouts = field.locator('.rich-callout')
    await expect(callouts).toHaveCount(1)
    await expect(callouts.first()).toHaveAttribute('data-callout', 'warning')
    await page.keyboard.type('原始警告说明内容')
    await expect(callouts.first()).toContainText('原始警告说明内容')

    // 2. Clicking the same type (warning) inside callout keeps it unchanged without duplicating
    await insertTrigger.click()
    await expect(insertPopover).toBeVisible()
    await insertPopover.getByRole('button', { name: /警告/ }).click()
    await expect(callouts).toHaveCount(1)
    await expect(field.locator('.rich-callout .rich-callout')).toHaveCount(0)
    await expect(callouts.first()).toHaveAttribute('data-callout', 'warning')
    await expect(callouts.first()).toContainText('原始警告说明内容')

    // 3. Selecting Theorem via toolbar while cursor is inside Warning replaces type in-place
    await insertTrigger.click()
    await expect(insertPopover).toBeVisible()
    await insertPopover.getByRole('button', { name: /定理/ }).click()
    await expect(callouts).toHaveCount(1)
    await expect(field.locator('.rich-callout .rich-callout')).toHaveCount(0)
    await expect(callouts.first()).toHaveAttribute('data-callout', 'theorem')
    await expect(callouts.first()).toContainText('原始警告说明内容')

    // 4. Selecting Note via "/" slash menu while cursor is inside Theorem replaces type in-place
    await page.keyboard.type(' /zhuyi')
    const slashMenu = page.getByRole('listbox', { name: '斜杠命令菜单' })
    await expect(slashMenu).toBeVisible()
    await expect(slashMenu).toContainText('注意框')
    await page.keyboard.press('Enter')
    await expect(slashMenu).toBeHidden()

    await expect(callouts).toHaveCount(1)
    await expect(field.locator('.rich-callout .rich-callout')).toHaveCount(0)
    await expect(callouts.first()).toHaveAttribute('data-callout', 'note')
    await expect(callouts.first()).toContainText('原始警告说明内容')

    // 5. Verify Details block also prevents nesting when cursor is inside Details
    await page.evaluate(() => {
      const body = document.querySelector('.tiptap-body')
      if (!body) return
      const range = document.createRange()
      range.selectNodeContents(body)
      range.collapse(false)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    })
    await page.keyboard.press('Enter')
    await insertTrigger.click()
    await insertPopover.getByRole('button', { name: /折叠块/ }).click()
    const details = field.locator('.rich-details')
    await expect(details).toHaveCount(1)

    await details.locator('.rich-details-body p').first().click()
    await insertTrigger.click()
    await insertPopover.getByRole('button', { name: /折叠块/ }).click()
    await expect(details).toHaveCount(1)
    await expect(field.locator('.rich-details .rich-details')).toHaveCount(0)

    // 6. Save and verify reading mode has exactly 1 Note callout (no nesting) with original text intact
    await page.getByRole('button', { name: '保存章节' }).click()
    await expect(page.locator('.snapshot .rich-callout')).toHaveCount(1)
    await expect(page.locator('.snapshot .rich-callout .rich-callout')).toHaveCount(0)
    await expect(page.locator('.snapshot .rich-callout[data-callout="note"]')).toContainText('原始警告说明内容')
    await expect(page.locator('.snapshot details.rich-details')).toHaveCount(1)
    await expect(page.locator('.snapshot details.rich-details details.rich-details')).toHaveCount(0)
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})

test('Tiptap table forbids nesting, renders column dividers, expands in-place preserving data, and confirms before shrinking', async ({ page, request }) => {
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title: 'Tiptap 表格防嵌套与原地调尺寸测试',
      parentId: null,
      body: '<main class="content"><h2>表格尺寸验证</h2><p></p></main>',
    },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.goto('/')
    await page.getByRole('button', { name: 'Tiptap 表格防嵌套与原地调尺寸测试', exact: true }).click()
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()

    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()
    await field.locator('p').last().click()

    const tableBtn = page.locator('.tiptap-toolbar').getByRole('button', { name: '表格', exact: true })

    // 1. Insert a 3x3 table
    await tableBtn.click()
    const insertDialog = page.getByRole('dialog', { name: '插入表格' })
    await expect(insertDialog).toBeVisible()
    await insertDialog.getByRole('button', { name: '快捷 3×3' }).click()

    const tables = field.locator('table')
    await expect(tables).toHaveCount(1)
    const table = tables.first()
    await expect(table.locator('tr')).toHaveCount(3)
    await expect(table.locator('tr').first().locator('th, td')).toHaveCount(3)

    // Verify column divider right border is rendered on non-last cells
    const colBorderWidth = await table.locator('tr').first().locator('th, td').first().evaluate(el => {
      return getComputedStyle(el).borderRightWidth
    })
    expect(colBorderWidth).toBe('1px')

    // Fill data into cells across columns 1, 2, 3
    const row0Cells = table.locator('tr').nth(0).locator('th, td')
    const row1Cells = table.locator('tr').nth(1).locator('th, td')
    await row0Cells.nth(0).click()
    await page.keyboard.type('标题A')
    await row0Cells.nth(1).click()
    await page.keyboard.type('标题B')
    await row0Cells.nth(2).click()
    await page.keyboard.type('标题C')
    await row1Cells.nth(0).click()
    await page.keyboard.type('数据1')
    await row1Cells.nth(1).click()
    await page.keyboard.type('数据2')
    await row1Cells.nth(2).click()
    await page.keyboard.type('数据3')

    // 2. Trying /table inside a table cell must NOT nest a table
    await row1Cells.nth(0).click()
    await page.keyboard.type(' /table')
    const slashMenu = page.getByRole('listbox', { name: '斜杠命令菜单' })
    await expect(slashMenu).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(slashMenu).toBeHidden()
    await expect(tables).toHaveCount(1)
    await expect(field.locator('table table')).toHaveCount(0)

    // 3. Expand in-place 3x3 -> 3x4 via toolbar picker: preserves all data, no nested table
    await tableBtn.click()
    const resizeDialog = page.getByRole('dialog', { name: '调整表格尺寸' })
    await expect(resizeDialog).toBeVisible()
    await resizeDialog.getByRole('button', { name: '调整为 3 行 4 列表格' }).click()

    await expect(tables).toHaveCount(1)
    await expect(field.locator('table table')).toHaveCount(0)
    await expect(table.locator('tr')).toHaveCount(3)
    await expect(table.locator('tr').nth(0).locator('th, td')).toHaveCount(4)
    await expect(table.locator('tr').nth(0)).toContainText('标题A')
    await expect(table.locator('tr').nth(0)).toContainText('标题B')
    await expect(table.locator('tr').nth(0)).toContainText('标题C')
    await expect(table.locator('tr').nth(1)).toContainText('数据1')
    await expect(table.locator('tr').nth(1)).toContainText('数据2')
    await expect(table.locator('tr').nth(1)).toContainText('数据3')

    // 4. Shrink 3x4 -> 3x2: opens confirm dialog; Cancel keeps 3x4 intact
    await tableBtn.click()
    await expect(resizeDialog).toBeVisible()
    await resizeDialog.getByRole('button', { name: '调整为 3 行 2 列表格' }).click()

    const confirmDialog = page.getByRole('alertdialog', { name: '调整表格尺寸' })
    await expect(confirmDialog).toBeVisible()
    await expect(confirmDialog).toContainText('将表格从 3×4 调整为 3×2')
    await confirmDialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(confirmDialog).toBeHidden()

    await expect(table.locator('tr').nth(0).locator('th, td')).toHaveCount(4)
    await expect(table.locator('tr').nth(0)).toContainText('标题C')
    await expect(table.locator('tr').nth(1)).toContainText('数据3')

    // 5. Shrink 3x4 -> 3x2 again and Confirm: trims trailing columns while preserving cols 1-2
    await tableBtn.click()
    await expect(resizeDialog).toBeVisible()
    await resizeDialog.getByRole('button', { name: '调整为 3 行 2 列表格' }).click()
    await expect(confirmDialog).toBeVisible()
    await confirmDialog.getByRole('button', { name: '确定裁剪', exact: true }).click()
    await expect(confirmDialog).toBeHidden()

    await expect(tables).toHaveCount(1)
    await expect(table.locator('tr')).toHaveCount(3)
    await expect(table.locator('tr').nth(0).locator('th, td')).toHaveCount(2)
    await expect(table.locator('tr').nth(0)).toContainText('标题A')
    await expect(table.locator('tr').nth(0)).toContainText('标题B')
    await expect(table.locator('tr').nth(0)).not.toContainText('标题C')
    await expect(table.locator('tr').nth(1)).toContainText('数据1')
    await expect(table.locator('tr').nth(1)).toContainText('数据2')
    await expect(table.locator('tr').nth(1)).not.toContainText('数据3')

    // 6. Save and verify reading mode renders 3x2 table with column borders
    await page.getByRole('button', { name: '保存章节' }).click()
    const readTable = page.locator('.snapshot table').first()
    await expect(readTable).toBeVisible()
    await expect(readTable.locator('tr')).toHaveCount(3)
    await expect(readTable.locator('tr').first().locator('th, td')).toHaveCount(2)
    await expect(readTable).toContainText('标题A')
    await expect(readTable).toContainText('数据2')
    const readColBorderWidth = await readTable.locator('tr').first().locator('th, td').first().evaluate(el => {
      return getComputedStyle(el).borderRightWidth
    })
    expect(readColBorderWidth).toBe('1px')
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})

test('Tiptap toolbar stays single-row at 1280px and shows code-block language bar contextually', async ({ page, request }) => {
  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: {
      title: 'Tiptap 单行工具栏与代码块上下文测试',
      parentId: null,
      body: '<main class="content"><h2>工具栏验证</h2><p>普通正文段落</p></main>',
    },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/')
    await page.getByRole('button', { name: 'Tiptap 单行工具栏与代码块上下文测试', exact: true }).click()
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()

    const toolbar = page.locator('.tiptap-toolbar')
    await expect(toolbar).toBeVisible()

    // 1. Toolbar fits comfortably on a single row at 1280px
    const layoutMetrics = await toolbar.evaluate(el => {
      const box = el.getBoundingClientRect()
      const buttons = Array.from(el.querySelectorAll<HTMLElement>('.toolbar-btn'))
      const tops = buttons.map(b => Math.round(b.getBoundingClientRect().top))
      return {
        height: Math.round(box.height),
        minTop: Math.min(...tops),
        maxTop: Math.max(...tops),
      }
    })
    expect(layoutMetrics.height).toBeLessThanOrEqual(48)
    expect(layoutMetrics.maxTop - layoutMetrics.minTop).toBeLessThanOrEqual(4)

    // 2. Code block context bar is hidden in normal prose
    const codeBar = page.getByRole('toolbar', { name: '代码块设置' })
    await expect(codeBar).toHaveCount(0)

    // 3. Lists dropdown works and menu items are left-aligned
    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await field.locator('p').first().click()
    await toolbar.getByRole('button', { name: '列表', exact: true }).click()
    const listMenu = page.getByRole('menu', { name: '列表样式' })
    await expect(listMenu).toBeVisible()
    const listAlignments = await listMenu.locator('.toolbar-menu-item').evaluateAll(els =>
      els.map(el => ({
        justifyContent: getComputedStyle(el).justifyContent,
        textAlign: getComputedStyle(el).textAlign,
      })),
    )
    expect(listAlignments).toHaveLength(3)
    for (const style of listAlignments) {
      expect(['flex-start', 'flow-start', 'start']).toContain(style.justifyContent)
      expect(style.textAlign).toBe('left')
    }
    await listMenu.getByRole('menuitem', { name: '无序列表' }).click()
    await expect(field.locator('ul li')).toHaveCount(1)

    // 3b. "+ 插入" dropdown structure/diagram cards are strictly left-aligned
    const insertTrigger = toolbar.getByRole('button', { name: '插入结构块', exact: true })
    await insertTrigger.click()
    const insertPopover = page.getByRole('dialog', { name: '插入学习结构块' })
    await expect(insertPopover).toBeVisible()
    const blockCardMetrics = await insertPopover.locator('.insert-block-btn').evaluateAll(els =>
      els.map(el => {
        const btnRect = el.getBoundingClientRect()
        const glyph = el.querySelector<HTMLElement>('.insert-block-glyph')!
        const title = el.querySelector<HTMLElement>('.insert-block-meta strong')!
        const subtitle = el.querySelector<HTMLElement>('.insert-block-meta span')!
        const glyphRect = glyph.getBoundingClientRect()
        const titleRect = title.getBoundingClientRect()
        const subtitleRect = subtitle.getBoundingClientRect()
        const style = getComputedStyle(el)
        return {
          justifyContent: style.justifyContent,
          textAlign: style.textAlign,
          btnLeft: Math.round(btnRect.left),
          glyphLeft: Math.round(glyphRect.left),
          glyphWidth: Math.round(glyphRect.width),
          titleLeft: Math.round(titleRect.left),
          subtitleLeft: Math.round(subtitleRect.left),
        }
      }),
    )
    expect(blockCardMetrics).toHaveLength(3)
    const firstGlyphLeft = blockCardMetrics[0].glyphLeft
    const firstTitleLeft = blockCardMetrics[0].titleLeft
    for (const m of blockCardMetrics) {
      expect(['flex-start', 'flow-start', 'start']).toContain(m.justifyContent)
      expect(m.textAlign).toBe('left')
      expect(Math.abs(m.glyphLeft - firstGlyphLeft)).toBeLessThanOrEqual(1)
      expect(Math.abs(m.titleLeft - firstTitleLeft)).toBeLessThanOrEqual(1)
      expect(Math.abs(m.subtitleLeft - firstTitleLeft)).toBeLessThanOrEqual(1)
      expect(m.glyphLeft - m.btnLeft).toBeLessThanOrEqual(12)
      expect(m.glyphWidth).toBe(24)
    }
    await insertTrigger.click()
    await expect(insertPopover).toBeHidden()

    // 4. Inserting a code block reveals the contextual code language bar + delete button
    await toolbar.getByRole('button', { name: '代码块', exact: true }).click()
    await expect(codeBar).toBeVisible()
    await expect(codeBar.getByRole('combobox', { name: '代码块语言' })).toBeVisible()
    await codeBar.getByRole('button', { name: '删除代码块' }).click()
    await expect(field.locator('pre')).toHaveCount(0)
    await expect(codeBar).toHaveCount(0)

    // 5. HTML source toggle button switches to HTML mode and back
    const htmlBtn = toolbar.getByRole('button', { name: '编辑 HTML 源码' })
    await htmlBtn.click()
    await expect(page.getByLabel('章节正文（HTML）')).toBeVisible()
    await expect(htmlBtn).toHaveAttribute('aria-pressed', 'true')
    await htmlBtn.click()
    await expect(field).toBeVisible()
    await expect(htmlBtn).toHaveAttribute('aria-pressed', 'false')
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})
