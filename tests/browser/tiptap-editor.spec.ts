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

    // 3. Insert external audio via media popover
    await page.locator('.tiptap-toolbar').getByRole('button', { name: '插入媒体', exact: true }).click()
    const mediaPopover = page.getByRole('dialog', { name: '插入媒体' })
    await expect(mediaPopover).toBeVisible()
    await mediaPopover.getByRole('button', { name: '外链音频' }).click()
    await mediaPopover.locator('input[type="url"]').fill('https://example.org/demo-audio.mp3')
    await mediaPopover.getByRole('button', { name: '插入', exact: true }).click()

    const editorAudio = field.locator('audio').first()
    await expect(editorAudio).toBeVisible()
    await expect(editorAudio).toHaveAttribute('src', 'https://example.org/demo-audio.mp3')

    // 4. Save chapter and verify reading mode (after DOMPurify) preserves img, video[controls], audio[controls]
    await page.getByRole('button', { name: '保存章节' }).click()
    await expect(page.locator(`.snapshot img[src="${imgSrc}"]`)).toBeVisible()
    await expect(page.locator(`.snapshot video[controls][src="${videoSrc}"]`)).toBeVisible()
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
