import { expect, test, type Page } from '@playwright/test'

async function selectRange(page: Page, selector: string, start: number, end: number, elements = false) {
  await page.locator(selector).evaluate(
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
}

test('multi-color highlights, underline/wavy styles, popover edits, LaTeX copy, quote-to-note and cross-chapter filtering', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    let copied = ''
    Object.defineProperty(window, '__copiedText', {
      get: () => copied,
      set: (v: string) => { copied = v },
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text
        },
      },
    })
  })

  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()
  await expect(page.locator('#mixed .katex')).toBeVisible()
  // The inline chart beside the formula should have a light background.
  const chart = page.locator('#mixed img[alt="曲线图"]')
  const pixel = await chart.evaluate(async (img: HTMLImageElement) => {
    await img.decode()
    const ctx = document.createElement('canvas').getContext('2d')!
    ctx.drawImage(img, 0, 0)
    return Array.from(ctx.getImageData(5, 5, 1, 1).data)
  })
  expect(Math.min(...pixel)).toBeGreaterThan(200)

  // 1. Pure highlight via color swatch dot (sky + wavy) without writing text
  await selectRange(page, '#first', 0, 4)
  const toolbar = page.getByRole('toolbar', { name: '选区操作' })
  await expect(toolbar).toBeVisible()
  await toolbar.getByRole('button', { name: '样式：波浪线' }).click()
  await toolbar.getByRole('button', { name: /标注天蓝/ }).click()

  const firstRect = page.locator('.highlight-rect[data-color="sky"][data-style="wavy"]')
  await expect(firstRect).toHaveCount(1)
  const pureDot = page.getByRole('button', { name: '编辑标注' })
  await expect(pureDot).toHaveCount(1)

  // Click pure highlight micro-dot -> opens lightweight annotation popover -> change to rose + underline + add tags
  await pureDot.click()
  const popover = page.getByRole('toolbar', { name: '标注操作' })
  await expect(popover).toBeVisible()
  await popover.getByRole('button', { name: '改为淡红' }).click()
  await popover.getByRole('button', { name: '改为下划线' }).click()
  await expect(page.locator('.highlight-rect[data-color="rose"][data-style="underline"]')).toHaveCount(1)

  await popover.getByRole('button', { name: /标签/ }).click()
  await popover.getByRole('button', { name: '#易错' }).click()
  await popover.getByRole('textbox', { name: '自定义标签' }).fill('核心推导')
  // Earlier style and tag writes may still be in flight. Reload only after the custom tag is saved.
  const tagSaved = page.waitForResponse(r =>
    r.url().includes('/api/notes/') && r.request().method() === 'PUT' &&
    r.request().postDataJSON()?.tags?.includes('核心推导'),
  )
  await popover.getByRole('textbox', { name: '自定义标签' }).press('Enter')
  await expect(popover).toContainText('#核心推导')
  expect((await tagSaved).ok()).toBe(true)

  // Reload and verify color, style, and tags persisted
  await page.reload()
  await expect(page.locator('.highlight-rect[data-color="rose"][data-style="underline"]')).toHaveCount(1)

  // 2. Copy as Markdown / LaTeX on mixed selection containing KaTeX formula \(x^2\)
  await selectRange(page, '#mixed', 0, 4, true)
  await expect(toolbar).toBeVisible()
  await toolbar.getByRole('button', { name: '复制为 Markdown / LaTeX' }).click()
  await expect(page.locator('.toast-item')).toContainText('已复制为 Markdown / LaTeX')
  const copied = await page.evaluate(() => (window as unknown as { __copiedText: string }).__copiedText)
  expect(copied).toContain('$x^2$')

  // 3. Quote selection to chapter learning notes + open notes via toast action
  await selectRange(page, '#mixed', 0, 4, true)
  await toolbar.getByRole('button', { name: '引用到笔记' }).click()
  const quoteToast = page.locator('.toast-item').filter({ hasText: '已引用到本章学习笔记' })
  await expect(quoteToast).toBeVisible()
  await quoteToast.getByRole('button', { name: '打开笔记' }).click()
  const noteField = page.getByRole('textbox', { name: '我的学习笔记' })
  await expect(noteField).toBeVisible()
  await expect(noteField).toHaveValue(/> .*\$x\^2\$/)

  // 4. Create a second tagged annotation on chapter 2 ("下一节") for cross-chapter filtering
  await page.getByRole('button', { name: '下一节', exact: true }).click()
  await expect(page.locator('#chapter')).toBeVisible()
  await selectRange(page, '#chapter', 0, 4)
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  const sheet = page.getByRole('region', { name: '原文便利贴' })
  await expect(sheet).toBeVisible()
  await sheet.getByRole('button', { name: '颜色：草绿' }).click()
  await sheet.getByRole('button', { name: '#面试高频' }).click()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('跨章测试便利贴')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  // 5. Switch right companion to 标注 -> 全书 scope, switch to 全部, filter by color & tag, and cross-chapter jump back to page 1
  await page.getByRole('tab', { name: /标注/ }).click()
  await page.getByRole('group', { name: '标注范围切换' }).getByRole('button', { name: '全书' }).click()
  await page.getByRole('group', { name: '标注类型筛选' }).getByRole('button', { name: /全部/ }).click()

  const cards = page.locator('.annotation-card')
  await expect(cards).toHaveCount(2)

  // Filter by rose color -> shows only the pure highlight from chapter 1 ("选区检查")
  await page.getByRole('group', { name: '按颜色筛选标注' }).getByRole('button', { name: '筛选淡红' }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('选区检查')
  await expect(cards.first()).toContainText('#核心推导')

  // Filter by tag #易错 as well
  await page.getByRole('group', { name: '按标签筛选标注' }).getByRole('button', { name: /#易错/ }).click()
  await expect(cards).toHaveCount(1)

  // Click card from chapter 1 while on chapter 2 -> switches chapter back to 选区检查
  await cards.first().click()
  await expect(page.locator('#first')).toBeVisible()
  await expect(page.getByRole('button', { name: '选区检查', exact: true })).toHaveAttribute('aria-current', 'page')

  // Clean up created notes & chapter note so subsequent tests on the shared fixture start clean
  const allNotes = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
  for (const n of allNotes) {
    await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
  }
  await page.request.put('/api/library/d2l-zh/chapters/page/state', { data: { note: '', progress: 0 } })
})

test('bookmarks, review queue filtering, and cloze self-test mode masking & reveal', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()
  await expect(page.locator('#mixed .katex')).toBeVisible()

  // 1. Bookmark chapter 1 ("选区检查") and flag chapter 2 ("下一节") for review
  const bookmarkBtn = page.getByRole('button', { name: '收藏书签' })
  await bookmarkBtn.click()
  await expect(page.getByRole('button', { name: '已收藏' })).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: '下一节', exact: true }).click()
  await expect(page.locator('#chapter')).toBeVisible()
  const reviewBtn = page.getByRole('button', { name: '标记复习' })
  await reviewBtn.click()
  await expect(page.getByRole('button', { name: '待复习', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // Reload to verify bookmark & review flags persisted from backend batch states API
  await page.reload()
  await expect(page.locator('#chapter')).toBeVisible()
  await expect(page.getByRole('button', { name: '待复习', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // Filter left TOC by 书签 -> only "选区检查" visible; click it to jump directly
  const statusFilters = page.getByRole('group', { name: '章节状态筛选' })
  await statusFilters.getByRole('button', { name: /书签/ }).click()
  await expect(page.locator('#chapter-nav .tree-row')).toHaveCount(1)
  await expect(page.locator('#chapter-nav .tree-row').first()).toContainText('选区检查')
  await page.locator('#chapter-nav .tree-title', { hasText: '选区检查' }).click()
  await expect(page.locator('#first')).toBeVisible()

  // Filter left TOC by 待复习 -> only "下一节" visible
  await statusFilters.getByRole('button', { name: /待复习/ }).click()
  await expect(page.locator('#chapter-nav .tree-row')).toHaveCount(1)
  await expect(page.locator('#chapter-nav .tree-row').first()).toContainText('下一节')

  // Switch back to 全部
  await statusFilters.getByRole('button', { name: '全部' }).click()
  await expect(page.locator('#chapter-nav .tree-row')).toHaveCount(2)

  // 2. Create 1st cloze annotation via toolbar "挖空自测" -> IMMEDIATELY enters self-test mode & masks it!
  await selectRange(page, '#first', 0, 4)
  const toolbar = page.getByRole('toolbar', { name: '选区操作' })
  await expect(toolbar).toBeVisible()
  await toolbar.getByRole('button', { name: '挖空自测' }).click()
  await expect(page.locator('.toast-item')).toContainText('已设为挖空自测')

  const clozeControls = page.getByRole('group', { name: '挖空自测控制' })
  await expect(clozeControls).toBeVisible()
  await expect(clozeControls).toContainText('已揭晓 0 / 1')
  const hiddenMasks = page.locator('.cloze-mask[data-revealed="false"]')
  await expect(hiddenMasks).toHaveCount(1)

  // Create 2nd cloze annotation (formula) via StickyNoteSheet -> stays in self-test mode & masks immediately
  await selectRange(page, '#mixed', 0, 4, true)
  await expect(toolbar).toBeVisible()
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  const sheet = page.getByRole('region', { name: '原文便利贴' })
  await expect(sheet).toBeVisible()
  await sheet.getByRole('button', { name: '挖空自测' }).click()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('核心公式默写')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  await expect(clozeControls).toContainText('已揭晓 0 / 2')
  await expect(hiddenMasks).toHaveCount(2)

  // Click first mask to reveal -> progress 1 / 2
  const firstClozeId = await hiddenMasks.first().getAttribute('data-cloze-id')
  await hiddenMasks.first().click()
  await expect(clozeControls).toContainText('已揭晓 1 / 2')
  await expect(page.locator(`.cloze-mask[data-cloze-id="${firstClozeId}"][data-revealed="true"]`)).toHaveCount(1)

  // Click again to re-hide -> progress 0 / 2
  await page.locator(`.cloze-mask[data-cloze-id="${firstClozeId}"]`).first().click()
  await expect(clozeControls).toContainText('已揭晓 0 / 2')

  // Scroll down deep into the reading stage -> sticky self-test bar remains visible in viewport & interactive
  await page.evaluate(() => {
    const reader = document.querySelector('.reader') as HTMLElement | null
    if (reader) {
      const spacer = document.createElement('div')
      spacer.id = 'test-scroll-spacer'
      spacer.style.height = '1800px'
      reader.appendChild(spacer)
    }
    const stage = document.querySelector('.center-stage') as HTMLElement | null
    if (stage) stage.scrollTop = 900
  })
  await expect(clozeControls).toBeVisible()
  const stickyBox = await clozeControls.boundingBox()
  expect(stickyBox).not.toBeNull()
  expect(stickyBox!.y).toBeGreaterThanOrEqual(52)
  expect(stickyBox!.y + stickyBox!.height).toBeLessThanOrEqual(800)

  // Reveal all while scrolled -> 2 / 2
  await clozeControls.getByRole('button', { name: '全部揭晓' }).click()
  await expect(clozeControls).toContainText('已揭晓 2 / 2')
  await expect(page.locator('.cloze-mask[data-revealed="true"]')).toHaveCount(2)

  // Hide all while scrolled -> 0 / 2
  await clozeControls.getByRole('button', { name: '全部隐藏' }).click()
  await expect(clozeControls).toContainText('已揭晓 0 / 2')
  await expect(page.locator('.cloze-mask[data-revealed="false"]')).toHaveCount(2)

  // Exit self-test mode while scrolled -> masks removed, sticky bar collapses to "自测模式 (2)" pill
  await clozeControls.getByRole('button', { name: '退出自测' }).click()
  await expect(page.locator('.cloze-mask')).toHaveCount(0)
  await expect(page.locator('.highlight-rect.is-cloze')).toHaveCount(2)
  await expect(clozeControls.getByRole('button', { name: /自测模式 \(2\)/ })).toBeVisible()

  // Remove test spacer and scroll back to top
  await page.evaluate(() => {
    document.getElementById('test-scroll-spacer')?.remove()
    const stage = document.querySelector('.center-stage') as HTMLElement | null
    if (stage) stage.scrollTop = 0
  })

  // Clean up created notes & reading states
  const allNotes = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
  for (const n of allNotes) {
    await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
  }
  await page.request.put('/api/library/d2l-zh/chapters/page/state', {
    data: { note: '', progress: 0, bookmarked: false, review_flag: false },
  })
  await page.request.put('/api/library/d2l-zh/chapters/next/state', {
    data: { note: '', progress: 0, bookmarked: false, review_flag: false },
  })
})

test('single selection toolbar without overlap, in-place restyle without stacking, and complete clear-highlight flows', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()
  await expect(page.locator('#mixed .katex')).toBeVisible()

  const toolbar = page.getByRole('toolbar', { name: '选区操作' })
  const objectBtn = page.locator('.object-annotate-btn')

  // 1. Hover an image so object-annotate-btn appears, then select text crossing it -> ONLY 1 selection toolbar, NO object-annotate-btn overlap
  await page.locator('#mixed img').hover()
  await expect(objectBtn).toHaveCount(1)
  await selectRange(page, '#mixed', 0, 4, true)
  await expect(toolbar).toHaveCount(1)
  await expect(toolbar).toBeVisible()
  await expect(objectBtn).toHaveCount(0)

  // 2. Create pure highlight on #first (0..4), then re-select same text and change style + color -> updates IN-PLACE (no duplicate stacked highlights/markers)
  await selectRange(page, '#first', 0, 4)
  await expect(toolbar).toHaveCount(1)
  await expect(objectBtn).toHaveCount(0)
  await expect(toolbar.getByRole('button', { name: /清除标记/ })).toHaveCount(0)
  await toolbar.getByRole('button', { name: '样式：高亮' }).click()
  await toolbar.getByRole('button', { name: /标注暖黄/ }).click()
  await expect(page.locator('.highlight-rect[data-color="amber"][data-style="highlight"]')).toHaveCount(1)
  await expect(page.locator('.passage-marker-dot')).toHaveCount(1)

  // Re-select same span -> click wavy style (in-place) -> click sky color (in-place) -> STILL only 1 highlight and 1 marker dot
  await selectRange(page, '#first', 0, 4)
  await expect(toolbar).toBeVisible()
  await expect(toolbar.getByRole('button', { name: '清除标记' })).toBeVisible()
  await toolbar.getByRole('button', { name: '样式：波浪线' }).click()
  await expect(page.locator('.highlight-rect[data-color="amber"][data-style="wavy"]')).toHaveCount(1)
  await expect(page.locator('.passage-marker-dot')).toHaveCount(1)
  await toolbar.getByRole('button', { name: /标注天蓝/ }).click()
  await expect(page.locator('.highlight-rect[data-color="sky"][data-style="wavy"]')).toHaveCount(1)
  await expect(page.locator('.highlight-rect')).toHaveCount(1)
  await expect(page.locator('.passage-marker-dot')).toHaveCount(1)

  // 3. Clear pure highlight from selection toolbar -> deletes immediately without confirm dialog + shows gentle toast
  await selectRange(page, '#first', 0, 4)
  await expect(toolbar.getByRole('button', { name: '清除标记' })).toBeVisible()
  await toolbar.getByRole('button', { name: '清除标记' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(page.locator('.toast-item').filter({ hasText: '已清除 1 条标记' })).toBeVisible()
  await expect(page.locator('.highlight-rect')).toHaveCount(0)
  await expect(page.locator('.passage-marker-dot')).toHaveCount(0)

  // 4. Create pure highlight again and clear via highlight popover's "清除标记" button
  await selectRange(page, '#first', 0, 4)
  await toolbar.getByRole('button', { name: /标注草绿/ }).click()
  await expect(page.locator('.passage-marker-dot')).toHaveCount(1)
  await page.locator('.passage-marker-dot').first().click()
  const popover = page.getByRole('toolbar', { name: '标注操作' })
  await expect(popover).toBeVisible()
  await popover.getByRole('button', { name: '清除标记' }).click()
  await expect(page.locator('.highlight-rect')).toHaveCount(0)
  await expect(page.locator('.passage-marker-dot')).toHaveCount(0)

  // 5. Create a sticky note (with handwritten text) on #first -> selecting it and clicking "清除标记" triggers confirmation guard
  await selectRange(page, '#first', 0, 4)
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  const sheet = page.getByRole('region', { name: '原文便利贴' })
  await expect(sheet).toBeVisible()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('重要手写笔记，防止误删')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)
  await expect(page.locator('.passage-marker')).toHaveCount(1)

  // Cancel confirm -> note preserved
  await selectRange(page, '#first', 0, 4)
  await expect(toolbar.getByRole('button', { name: '清除标记' })).toBeVisible()
  await toolbar.getByRole('button', { name: '清除标记' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('便利贴正文')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(page.locator('.passage-marker')).toHaveCount(1)

  // Confirm delete -> note removed
  await selectRange(page, '#first', 0, 4)
  await toolbar.getByRole('button', { name: '清除标记' }).click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '确认删除' }).click()
  await expect(page.locator('.passage-marker')).toHaveCount(0)
  await expect(page.locator('.highlight-rect')).toHaveCount(0)

  // 6. Direct delete from right-side companion panel card (pure highlight deletes in 1 click without opening sheet)
  await selectRange(page, '#second', 0, 4)
  await toolbar.getByRole('button', { name: /标注淡红/ }).click()
  await page.getByRole('tab', { name: /标注/ }).click()
  const cards = page.locator('.annotation-card')
  await expect(cards).toHaveCount(1)
  await cards.first().getByRole('button', { name: '清除标记' }).click()
  await expect(cards).toHaveCount(0)
  await expect(page.locator('.highlight-rect')).toHaveCount(0)

  // Clean up any leftover notes
  const leftover = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
  for (const n of leftover) {
    await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
  }
})

test('teleported selection toolbar and annotation popover never clip at viewport or sidebar edges', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()

  const toolbar = page.getByRole('toolbar', { name: '选区操作' })

  // 1. Select leftmost text in reading column -> toolbar is teleported to body (position: fixed) & unclipped
  await selectRange(page, '#first', 0, 2)
  await expect(toolbar).toBeVisible()
  const leftEdgeCheck = await toolbar.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    return {
      inBody: el.parentElement === document.body,
      position: style.position,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      vw: window.innerWidth,
      vh: window.innerHeight,
    }
  })
  expect(leftEdgeCheck.inBody).toBe(true)
  expect(leftEdgeCheck.position).toBe('fixed')
  expect(leftEdgeCheck.left).toBeGreaterThanOrEqual(12)
  expect(leftEdgeCheck.right).toBeLessThanOrEqual(leftEdgeCheck.vw - 12)
  expect(leftEdgeCheck.top).toBeGreaterThanOrEqual(56)
  expect(leftEdgeCheck.bottom).toBeLessThanOrEqual(leftEdgeCheck.vh - 12)

  // 2. Inject a right-aligned span near the right edge of the reading column and select it -> also unclipped
  await page.evaluate(() => {
    const p = document.querySelector('#second')
    if (p) {
      p.innerHTML = '<span style="display:block;text-align:right">右边缘文本测试</span>'
    }
  })
  await page.locator('#second span').evaluate(el => {
    const range = document.createRange()
    range.setStart(el.firstChild!, 5)
    range.setEnd(el.firstChild!, 7)
    const sel = getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  })
  await expect(toolbar).toBeVisible()
  const rightEdgeCheck = await toolbar.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      vw: window.innerWidth,
      vh: window.innerHeight,
    }
  })
  expect(rightEdgeCheck.left).toBeGreaterThanOrEqual(12)
  expect(rightEdgeCheck.right).toBeLessThanOrEqual(rightEdgeCheck.vw - 12)
  expect(rightEdgeCheck.top).toBeGreaterThanOrEqual(56)
  expect(rightEdgeCheck.bottom).toBeLessThanOrEqual(rightEdgeCheck.vh - 12)

  // 3. Create highlight at leftmost edge -> click dot -> popover is also teleported & unclipped, and toggling cloze activates self-test immediately
  await selectRange(page, '#first', 0, 2)
  await toolbar.getByRole('button', { name: /标注暖黄/ }).click()
  const dot = page.locator('.passage-marker-dot').first()
  await expect(dot).toBeVisible()
  await dot.click()
  const popover = page.getByRole('toolbar', { name: '标注操作' })
  await expect(popover).toBeVisible()
  const popCheck = await popover.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return {
      inBody: el.parentElement === document.body,
      position: getComputedStyle(el).position,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      vw: window.innerWidth,
    }
  })
  expect(popCheck.inBody).toBe(true)
  expect(popCheck.position).toBe('fixed')
  expect(popCheck.left).toBeGreaterThanOrEqual(12)
  expect(popCheck.right).toBeLessThanOrEqual(popCheck.vw - 12)
  expect(popCheck.top).toBeGreaterThanOrEqual(56)

  // Toggle cloze ON from popover -> immediately activates self-test mode & masks it
  await popover.getByRole('button', { name: '挖空自测' }).click()
  await expect(page.locator('.cloze-mask[data-revealed="false"]')).toHaveCount(1)
  await expect(page.getByRole('group', { name: '挖空自测控制' })).toContainText('已揭晓 0 / 1')

  // Clean up
  const leftover = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
  for (const n of leftover) {
    await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
  }
})

test('reading-mode sticky sheet direct tagging/meta persistence and right-panel sticky/highlight/all split', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()

  const toolbar = page.getByRole('toolbar', { name: '选区操作' })
  const sheet = page.getByRole('region', { name: '原文便利贴' })

  // 1. Create 1 handwritten sticky note on #first
  await selectRange(page, '#first', 0, 4)
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  await expect(sheet).toBeVisible()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('阅读态直接打标签测试正文')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  // 2. Create 1 pure highlight on #second (no handwritten text)
  await selectRange(page, '#second', 0, 4)
  await toolbar.getByRole('button', { name: /标注暖黄/ }).click()
  await expect(page.locator('.passage-marker-dot')).toHaveCount(1)

  // 3. Open right companion 「标注」 tab and verify 3-way split: 便利贴 (1) / 纯标记 (1) / 全部 (2)
  await page.getByRole('tab', { name: /标注/ }).click()
  const kindGroup = page.getByRole('group', { name: '标注类型筛选' })
  await expect(kindGroup.getByRole('button', { name: '便利贴 (1)' })).toBeVisible()
  await expect(kindGroup.getByRole('button', { name: '纯标记 (1)' })).toBeVisible()
  await expect(kindGroup.getByRole('button', { name: '全部 (2)' })).toBeVisible()

  // Default focuses 便利贴 (1) -> pure highlight MUST NOT pollute 便利贴
  const cards = page.locator('.annotation-card')
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('阅读态直接打标签测试正文')

  // Switch to 全部 (2) -> shows both
  await kindGroup.getByRole('button', { name: '全部 (2)' }).click()
  await expect(cards).toHaveCount(2)

  // Switch to 纯标记 (1) -> shows only the pure highlight with "补写便利贴"
  await kindGroup.getByRole('button', { name: '纯标记 (1)' }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toHaveClass(/is-pure-highlight/)
  const promoteBtn = cards.first().getByRole('button', { name: '补写便利贴' })
  await expect(promoteBtn).toBeVisible()

  // Clicking "补写便利贴" and only changing color without writing text keeps it in 纯标记
  await promoteBtn.click()
  await expect(sheet).toBeVisible()
  await sheet.getByRole('button', { name: '颜色：草绿' }).click()
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)
  await expect(kindGroup.getByRole('button', { name: '便利贴 (1)' })).toBeVisible()
  await expect(kindGroup.getByRole('button', { name: '纯标记 (1)' })).toBeVisible()
  await expect(cards).toHaveCount(1)

  // Clicking "补写便利贴" and writing content promotes it into 便利贴
  await cards.first().getByRole('button', { name: '补写便利贴' }).click()
  await expect(sheet).toBeVisible()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('从纯标记升格的便利贴')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)
  await expect(kindGroup.getByRole('button', { name: '便利贴 (2)' })).toBeVisible()
  await expect(kindGroup.getByRole('button', { name: '纯标记 (0)' })).toBeVisible()
  await expect(cards).toHaveCount(2)

  // 4. Open sticky note in reading mode -> directly add preset & custom tags, change color, toggle cloze, remove tag, reload to verify persistence
  await cards.filter({ hasText: '阅读态直接打标签测试正文' }).click()
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('textbox', { name: '便利贴内容' })).toHaveCount(0)

  const addTagBtn = sheet.getByRole('button', { name: '+ 标签' })
  await expect(addTagBtn).toBeVisible()
  await addTagBtn.click()
  await sheet.getByRole('button', { name: '#重点' }).click()
  await sheet.getByRole('button', { name: '#公式' }).click()
  const customInput = sheet.getByRole('textbox', { name: '自定义标签' })
  await customInput.fill('面试必考')
  await customInput.press('Enter')
  await expect(sheet).toContainText('#重点')
  await expect(sheet).toContainText('#公式')
  await expect(sheet).toContainText('#面试必考')

  // Remove #公式 directly via × button
  await sheet.getByRole('button', { name: '移除标签 公式' }).click()
  await expect(sheet.locator('.note-reading-tag-pill', { hasText: '#公式' })).toHaveCount(0)

  // Wait for the last queued write so reloading cannot cancel earlier metadata edits.
  const clozeSaved = page.waitForResponse(r =>
    r.url().includes('/api/notes/') && r.request().method() === 'PUT' &&
    r.request().postDataJSON()?.cloze === true,
  )
  // Quick color & cloze toggle in reading mode
  await sheet.getByRole('group', { name: '快捷改色' }).getByRole('button', { name: '改为天蓝' }).click()
  await sheet.getByRole('button', { name: '挖空自测' }).click()
  await expect(sheet.getByRole('button', { name: '挖空自测' })).toHaveAttribute('aria-pressed', 'true')

  expect((await clozeSaved).ok()).toBe(true)
  // Close, reload, and verify all reading-mode changes persisted
  await sheet.getByLabel('关闭便利贴').click()
  await expect(sheet).toHaveCount(0)
  await page.reload()
  await page.getByRole('tab', { name: /标注/ }).click()
  await page.locator('.annotation-card').filter({ hasText: '阅读态直接打标签测试正文' }).click()
  await expect(sheet).toBeVisible()
  await expect(sheet.locator('.note-reading-tag-pill', { hasText: '#重点' })).toHaveCount(1)
  await expect(sheet.locator('.note-reading-tag-pill', { hasText: '#面试必考' })).toHaveCount(1)
  await expect(sheet.locator('.note-reading-tag-pill', { hasText: '#公式' })).toHaveCount(0)
  await expect(sheet.getByRole('group', { name: '快捷改色' }).getByRole('button', { name: '改为天蓝' })).toHaveAttribute('aria-pressed', 'true')
  await expect(sheet.getByRole('button', { name: '挖空自测' })).toHaveAttribute('aria-pressed', 'true')

  // Clean up
  const leftover = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
  for (const n of leftover) {
    await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
  }
})

test('companion annotation card footer keeps tags single-line with fade mask and bottom-right controls', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.locator('#first')).toBeVisible()

  const toolbar = page.getByRole('toolbar', { name: '选区操作' })
  const sheet = page.getByRole('region', { name: '原文便利贴' })

  // 1. Create a sticky note with many tags + cloze badge so the tag strip overflows horizontally
  await selectRange(page, '#first', 0, 4)
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  await expect(sheet).toBeVisible()
  await sheet.getByRole('button', { name: '颜色：天蓝' }).click()
  await sheet.getByRole('button', { name: '挖空自测' }).click()
  await sheet.getByRole('button', { name: '#重点' }).click()
  await sheet.getByRole('button', { name: '#易错' }).click()
  await sheet.getByRole('button', { name: '#面试高频' }).click()
  const customInput = sheet.getByRole('textbox', { name: '自定义标签' })
  await customInput.fill('反向传播推导')
  await customInput.press('Enter')
  await customInput.fill('梯度消失分析')
  await customInput.press('Enter')
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('多标签单行渐隐与右下角操作区对齐测试')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  // 2. Create a 0-tag sticky note to verify right-aligned controls when tag strip is empty
  await selectRange(page, '#second', 0, 4)
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  await expect(sheet).toBeVisible()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('无标签卡片对齐测试')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  await page.getByRole('tab', { name: /标注/ }).click()
  const cards = page.locator('.annotation-card')
  await expect(cards).toHaveCount(2)

  // Verify multi-tag card layout: quote starts at top, tags stay single-line with mask-image, dot & delete align at bottom-right
  const multiTagCard = cards.filter({ hasText: '多标签单行渐隐' })
  await expect(multiTagCard.locator('.annotation-card-meta')).toHaveCount(0)
  const layout = await multiTagCard.evaluate(card => {
    const cardRect = card.getBoundingClientRect()
    const quoteRect = card.querySelector('.annotation-quote')!.getBoundingClientRect()
    const footer = card.querySelector('.annotation-card-footer')!
    const footerRect = footer.getBoundingClientRect()
    const tags = card.querySelector('.annotation-card-tags') as HTMLElement
    const tagsRect = tags.getBoundingClientRect()
    const tagsStyle = getComputedStyle(tags)
    const pills = Array.from(tags.children).map(el => el.getBoundingClientRect())
    const dotRect = card.querySelector('.annotation-color-dot')!.getBoundingClientRect()
    const delRect = card.querySelector('.annotation-card-delete')!.getBoundingClientRect()
    return {
      quoteNearTop: quoteRect.top - cardRect.top,
      footerBelowQuote: footerRect.top >= quoteRect.bottom,
      tagsWrap: tagsStyle.flexWrap,
      tagsOverflowX: tags.scrollWidth > tags.clientWidth,
      tagsMask: tagsStyle.maskImage || tagsStyle.webkitMaskImage,
      tagsHeight: tagsRect.height,
      pillTopSpread: Math.max(...pills.map(p => p.top)) - Math.min(...pills.map(p => p.top)),
      dotCenterY: dotRect.top + dotRect.height / 2,
      delCenterY: delRect.top + delRect.height / 2,
      dotLeftOfDel: dotRect.right <= delRect.left,
      delNearRightEdge: cardRect.right - delRect.right,
      controlsRightOfTags: dotRect.left >= tagsRect.right,
    }
  })
  expect(layout.quoteNearTop).toBeLessThan(16)
  expect(layout.footerBelowQuote).toBe(true)
  expect(layout.tagsWrap).toBe('nowrap')
  expect(layout.tagsOverflowX).toBe(true)
  expect(layout.tagsMask).toContain('linear-gradient')
  expect(layout.tagsHeight).toBeLessThan(30)
  expect(layout.pillTopSpread).toBeLessThan(4)
  expect(Math.abs(layout.dotCenterY - layout.delCenterY)).toBeLessThan(2)
  expect(layout.dotLeftOfDel).toBe(true)
  expect(layout.controlsRightOfTags).toBe(true)
  expect(layout.delNearRightEdge).toBeLessThan(20)

  // Verify 0-tag card still keeps color dot & delete button firmly at bottom-right
  const zeroTagCard = cards.filter({ hasText: '无标签卡片对齐测试' })
  const zeroLayout = await zeroTagCard.evaluate(card => {
    const cardRect = card.getBoundingClientRect()
    const dotRect = card.querySelector('.annotation-color-dot')!.getBoundingClientRect()
    const delRect = card.querySelector('.annotation-card-delete')!.getBoundingClientRect()
    return {
      dotCenterY: dotRect.top + dotRect.height / 2,
      delCenterY: delRect.top + delRect.height / 2,
      delNearRightEdge: cardRect.right - delRect.right,
      dotRightHalf: dotRect.left > cardRect.left + cardRect.width / 2,
    }
  })
  expect(Math.abs(zeroLayout.dotCenterY - zeroLayout.delCenterY)).toBeLessThan(2)
  expect(zeroLayout.delNearRightEdge).toBeLessThan(20)
  expect(zeroLayout.dotRightHalf).toBe(true)

  // Clean up
  const leftover = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
  for (const n of leftover) {
    await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
  }
})
