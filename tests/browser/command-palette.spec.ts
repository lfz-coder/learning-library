import { expect, test } from '@playwright/test'

test.describe('Cmd+K Command Palette & FTS5 Cross-Source Search', () => {
  test('opens palette, previews and restores theme on Esc, and jumps across books with pulse highlight', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `cmdk-book-${suffix}`
    const uniqueTerm = `奇异值分解${suffix}`
    const noteTerm = `正交矩阵批注${suffix}`
    const studyTerm = `特征值笔记${suffix}`

    // Seed a second source with a chapter, annotation, and page study note
    const createSrc = await request.post('/api/sources', {
      data: {
        source: {
          id: srcId,
          name: `矩阵论精讲 ${suffix}`,
          homepage: '',
          description: '线性代数与矩阵分析',
          kind: 'book',
        },
      },
    })
    expect(createSrc.ok()).toBeTruthy()

    const createCh = await request.post(`/api/library/${srcId}/chapters`, {
      data: {
        title: `第 1 章 ${uniqueTerm}`,
        body: `<p>本章深入推导 ${uniqueTerm} 在低秩近似与推荐系统中的核心作用，并结合 C++ 与 PyTorch 实现。</p>`,
      },
    })
    expect(createCh.ok()).toBeTruthy()
    const { id: pageId } = (await createCh.json()) as { id: string }

    const createNote = await request.post('/api/notes', {
      data: {
        note: {
          id: `note-${suffix}`,
          source_id: srcId,
          page_id: pageId,
          page_title: `第 1 章 ${uniqueTerm}`,
          quote: uniqueTerm,
          content: noteTerm,
          color: 'sky',
          tags: ['核心'],
          cloze: false,
        },
      },
    })
    expect(createNote.ok()).toBeTruthy()

    const saveState = await request.put(`/api/library/${srcId}/chapters/${pageId}/state`, {
      data: { note: `本章复盘：${studyTerm}` },
    })
    expect(saveState.ok()).toBeTruthy()

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await expect(page.locator('.app-bar')).toBeVisible()

    // 1. Open palette via TopBar pill & verify empty state
    const originalTheme = await page.locator('.reading-app').getAttribute('data-theme')
    await page.locator('.top-search-pill').click()
    const dialog = page.locator('.cmdk-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.cmdk-section-title').first()).toContainText('置顶常读')

    // 2. Command mode via '>' prefix + theme hover preview & Esc restore closed loop
    const input = dialog.locator('.cmdk-input')
    await input.fill('>午夜')
    const midnightItem = dialog.locator('.cmdk-item', { hasText: '切换主题：午夜' })
    await expect(midnightItem).toBeVisible()
    await midnightItem.hover()
    await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', 'midnight')

    // Esc cancels and MUST restore original theme
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', originalTheme || 'paper')

    // 3. Re-open via keyboard shortcut (Meta+K on mac, Control+K on Linux/Win)
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${mod}+KeyK`)
    await expect(dialog).toBeVisible()

    // 4. Cross-book search for chapter body + one-step direct jump with pulse highlight
    await input.fill(uniqueTerm)
    const chapterHit = dialog.locator('.cmdk-item', { hasText: '章节' }).first()
    await expect(chapterHit).toBeVisible()
    await expect(chapterHit.locator('mark.cmdk-mark').first()).toBeVisible()

    // Verify Tab cycles filter tabs without layout jump
    const tabsBoxBefore = await dialog.locator('.cmdk-tabs').boundingBox()
    await page.keyboard.press('Tab')
    await expect(dialog.getByRole('tab', { name: '当前书' })).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Shift+Tab')
    await expect(dialog.getByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true')
    const tabsBoxAfter = await dialog.locator('.cmdk-tabs').boundingBox()
    expect(Math.abs((tabsBoxBefore?.height || 0) - (tabsBoxAfter?.height || 0))).toBeLessThanOrEqual(1)

    await chapterHit.click()
    await expect(dialog).toBeHidden()
    await expect(page.locator('.breadcrumb-current')).toContainText(uniqueTerm)
    await expect(page.locator('.search-pulse-rect').first()).toBeVisible({ timeout: 5000 })

    // 5. Jump to page_note opens right companion panel on 'note' tab
    await page.keyboard.press(`${mod}+KeyK`)
    await expect(dialog).toBeVisible()
    await input.fill(studyTerm)
    const pageNoteHit = dialog.locator('.cmdk-item', { hasText: '学习笔记' }).first()
    await expect(pageNoteHit).toBeVisible()
    await pageNoteHit.click()
    await expect(dialog).toBeHidden()
    await expect(page.locator('#companion-panel')).toBeVisible()

    // 6. Jump to annotation opens right companion panel on 'annotations' tab
    await page.keyboard.press(`${mod}+KeyK`)
    await expect(dialog).toBeVisible()
    await input.fill(noteTerm)
    const noteHit = dialog.locator('.cmdk-item', { hasText: '便利贴' }).first()
    await expect(noteHit).toBeVisible()
    await noteHit.click()
    await expect(dialog).toBeHidden()
    await expect(page.locator('#companion-panel')).toBeVisible()
  })

  test('renders source kind badge and matches Chinese kind keywords in Command Palette', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const paperRes = await request.post('/api/sources', {
      data: {
        source: {
          id: `cmdk-paper-${suffix}`,
          name: `Attention Is All You Need ${suffix}`,
          homepage: '',
          description: '',
          kind: 'paper',
          crawlPattern: '',
          enabled: true,
        },
      },
    })
    expect(paperRes.ok()).toBe(true)

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await expect(page.locator('.app-bar')).toBeVisible()

    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${mod}+KeyK`)
    const dialog = page.locator('.cmdk-dialog')
    await expect(dialog).toBeVisible()
    const input = dialog.locator('.cmdk-input')
    await input.fill('论文')
    const paperSourceHit = dialog.locator('.cmdk-item', { hasText: `Attention Is All You Need ${suffix}` }).first()
    await expect(paperSourceHit).toBeVisible()
    await expect(paperSourceHit).toContainText('论文')
    await page.keyboard.press('Escape')
  })
})
