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
  await popover.getByRole('textbox', { name: '自定义标签' }).press('Enter')
  await expect(popover).toContainText('#核心推导')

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

  // 5. Switch right companion to 便利贴 -> 全书 scope, filter by color & tag, and cross-chapter jump back to page 1
  await page.getByRole('tab', { name: /便利贴/ }).click()
  await page.getByRole('group', { name: '标注范围切换' }).getByRole('button', { name: '全书' }).click()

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

  // 2. Create 2 cloze annotations on chapter 1: one text via toolbar "挖空自测", one formula via StickyNoteSheet
  await selectRange(page, '#first', 0, 4)
  const toolbar = page.getByRole('toolbar', { name: '选区操作' })
  await expect(toolbar).toBeVisible()
  await toolbar.getByRole('button', { name: '挖空自测' }).click()
  await expect(page.locator('.toast-item')).toContainText('已设为挖空自测')

  await selectRange(page, '#mixed', 0, 4, true)
  await expect(toolbar).toBeVisible()
  await toolbar.getByRole('button', { name: '写便利贴' }).click()
  const sheet = page.getByRole('region', { name: '原文便利贴' })
  await expect(sheet).toBeVisible()
  await sheet.getByRole('button', { name: '挖空自测' }).click()
  await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('核心公式默写')
  await sheet.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sheet).toHaveCount(0)

  // Enable Self-Test Mode
  const clozeControls = page.getByRole('group', { name: '挖空自测控制' })
  await expect(clozeControls).toBeVisible()
  await clozeControls.getByRole('button', { name: /自测模式 \(2\)/ }).click()
  await expect(clozeControls).toContainText('已揭晓 0 / 2')

  // Verify masks rendered and hidden
  const hiddenMasks = page.locator('.cloze-mask[data-revealed="false"]')
  await expect(hiddenMasks).toHaveCount(2)

  // Click first mask to reveal -> progress 1 / 2
  const firstClozeId = await hiddenMasks.first().getAttribute('data-cloze-id')
  await hiddenMasks.first().click()
  await expect(clozeControls).toContainText('已揭晓 1 / 2')
  await expect(page.locator(`.cloze-mask[data-cloze-id="${firstClozeId}"][data-revealed="true"]`)).toHaveCount(1)

  // Click again to re-hide -> progress 0 / 2
  await page.locator(`.cloze-mask[data-cloze-id="${firstClozeId}"]`).first().click()
  await expect(clozeControls).toContainText('已揭晓 0 / 2')

  // Reveal all -> 2 / 2
  await clozeControls.getByRole('button', { name: '全部揭晓' }).click()
  await expect(clozeControls).toContainText('已揭晓 2 / 2')
  await expect(page.locator('.cloze-mask[data-revealed="true"]')).toHaveCount(2)

  // Hide all -> 0 / 2
  await clozeControls.getByRole('button', { name: '全部隐藏' }).click()
  await expect(clozeControls).toContainText('已揭晓 0 / 2')
  await expect(page.locator('.cloze-mask[data-revealed="false"]')).toHaveCount(2)

  // Exit self-test mode -> masks removed, normal highlights remain
  await clozeControls.getByRole('button', { name: '退出自测' }).click()
  await expect(page.locator('.cloze-mask')).toHaveCount(0)
  await expect(page.locator('.highlight-rect.is-cloze')).toHaveCount(2)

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
