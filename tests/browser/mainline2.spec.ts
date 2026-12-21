import { expect, test } from '@playwright/test'

test.describe('Mainline 2: In-place Edit, Fuzzy Reanchor, Resume Reading & Tree Drag Reorder', () => {
  test('all 4 capabilities work end-to-end without scroll jumps or regressions', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `m2-book-${suffix}`

    // Seed a rich long book with 3 chapters (including numbered 1 / 1.1 / 2)
    const createSrc = await request.post('/api/sources', {
      data: {
        source: {
          id: srcId,
          name: `主线二实测书 ${suffix}`,
          homepage: '',
          description: '验证原地编辑、模糊重锚定、续读记忆与目录拖拽',
          kind: 'book',
        },
      },
    })
    expect(createSrc.ok()).toBeTruthy()

    const filler = Array.from(
      { length: 14 },
      (_, i) =>
        `<p>第 ${i + 1} 段背景推导：这里详细阐述梯度下降在凸优化问题中的收敛速度与步长选取准则，用于撑开足够长的阅读页面高度。</p>`,
    ).join('\n')

    const longBody = [
      '<h2>1. 基础概念与记号</h2>',
      filler,
      '<h2>2. 核心定理与梯度推导</h2>',
      '<p>核心定位锚点段落：当目标函数满足利普希茨连续梯度条件时，固定步长梯度下降保证单调下降。</p>',
      '<p>批注容错测试句：反向传播算法通过链式法则高效计算每一层参数的偏导数，是现代深度学习框架的核心基石。</p>',
      '<p>失配重绑测试原句：这一句稍后会被彻底改写以触发原文已变更状态。</p>',
      '<p>重绑目标新句：请将失配后的标注重新划选并绑定到这一段全新的核心结论上。</p>',
      filler,
      '<h2>3. 工程实践与数值稳定性</h2>',
      '<p>末尾小节用于验证页面底部续读位置记忆与滚动恢复。</p>',
    ].join('\n')

    const ch1Res = await request.post(`/api/library/${srcId}/chapters`, {
      data: { title: '1 预备知识', body: longBody },
    })
    expect(ch1Res.ok()).toBeTruthy()
    const { id: ch1Id } = (await ch1Res.json()) as { id: string }

    const ch11Res = await request.post(`/api/library/${srcId}/chapters`, {
      data: { title: '1.1 数据操作', body: '<p>这是 1.1 数据操作章节。</p>' },
    })
    expect(ch11Res.ok()).toBeTruthy()
    const { id: ch11Id } = (await ch11Res.json()) as { id: string }

    const ch2Res = await request.post(`/api/library/${srcId}/chapters`, {
      data: { title: '2 线性回归', body: '<p>这是第二章线性回归。</p>' },
    })
    expect(ch2Res.ok()).toBeTruthy()
    const { id: ch2Id } = (await ch2Res.json()) as { id: string }

    // Seed two annotations on ch1:
    // 1) A slightly stale note (punctuation/whitespace changed) -> should fuzzy/normalized match!
    const fuzzyQuote = '反向传播算法通过链式法则高效计算每一层参数的偏导数,  是现代深度学习框架的核心基石'
    const noteFuzzyRes = await request.post('/api/notes', {
      data: {
        note: {
          id: `note-fuzzy-${suffix}`,
          source_id: srcId,
          page_id: ch1Id,
          page_title: '1 预备知识',
          quote: fuzzyQuote,
          content: '自动模糊重锚定测试',
          color: 'sage',
          anchor: {
            start: 10,
            exact: fuzzyQuote,
            prefix: '批注容错测试句：',
            suffix: '。',
          },
        },
      },
    })
    expect(noteFuzzyRes.ok()).toBeTruthy()

    // 2) An orphaned cloze note whose original sentence no longer exists
    const orphanQuote = '完全不存在于当前正文的已删除旧结论句子'
    const noteOrphanRes = await request.post('/api/notes', {
      data: {
        note: {
          id: `note-orphan-${suffix}`,
          source_id: srcId,
          page_id: ch1Id,
          page_title: '1 预备知识',
          quote: orphanQuote,
          content: '失配重绑测试便利贴',
          color: 'amber',
          cloze: true,
          anchor: {
            start: 50,
            exact: orphanQuote,
            prefix: '不存在前缀',
            suffix: '不存在后缀',
          },
        },
      },
    })
    expect(noteOrphanRes.ok()).toBeTruthy()

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await expect(page.locator('.app-bar')).toBeVisible()

    // Switch to our seeded book
    await page.locator('.source-trigger').click()
    await page.locator('.source-option', { hasText: `主线二实测书 ${suffix}` }).click()
    await expect(page.locator('.reader h1')).toContainText('1 预备知识')

    // === 1. Verify fuzzy match rendered highlight & orphaned cloze safe degradation ===
    await expect(page.locator('.passage-marker')).toHaveCount(1)
    await expect(page.locator('.highlight-rect').first()).toBeVisible()
    await expect(page.locator('.cloze-orphan-hint')).toContainText('另有 1 处挖空原文已变更')

    // === 2. Module 1: In-place Reading <-> Editing without jump-to-top ===
    const midHeading = page.locator('.snapshot h2', { hasText: '2. 核心定理与梯度推导' })
    await midHeading.scrollIntoViewIfNeeded()
    await page.waitForTimeout(420)
    const readScrollBefore = await page.locator('.center-stage').evaluate(el => el.scrollTop)
    expect(readScrollBefore).toBeGreaterThan(300)

    // Enter edit mode -> should stay near mid-document (NOT jump to 0) & show compact meta bar
    await page.locator('.app-bar button', { hasText: '编辑章节' }).click()
    await expect(page.locator('.chapter-editor')).toBeVisible()
    await expect(page.locator('.editor-meta.is-compact-edit')).toBeVisible()
    await page.waitForTimeout(300)
    const editScroll = await page.locator('.center-stage').evaluate(el => el.scrollTop)
    expect(editScroll).toBeGreaterThan(250)

    // Cancel edit -> should return in-place without jumping to top
    await page.locator('.chapter-editor button', { hasText: '取消' }).click()
    await expect(page.locator('.reader h1')).toContainText('1 预备知识')
    await page.waitForTimeout(350)
    const readScrollAfterCancel = await page.locator('.center-stage').evaluate(el => el.scrollTop)
    expect(readScrollAfterCancel).toBeGreaterThan(250)

    // === 3. Module 3: Auto-resume reading position across chapter switches ===
    await page.locator('.tree-row', { hasText: '2 线性回归' }).locator('.tree-title').click()
    await expect(page.locator('.reader h1')).toContainText('2 线性回归')
    await page.waitForTimeout(150)

    // Switch back to chapter 1 -> should auto-resume near mid-document
    await page.locator('.tree-row', { hasText: '1 预备知识' }).locator('.tree-title').click()
    await expect(page.locator('.reader h1')).toContainText('1 预备知识')
    await page.waitForTimeout(450)
    const resumedScroll = await page.locator('.center-stage').evaluate(el => el.scrollTop)
    expect(resumedScroll).toBeGreaterThan(250)

    // === 4. Module 2: Orphaned annotation UI + Reanchor closed loop ===
    await page.locator('.companion-tab', { hasText: '标注' }).click()
    const orphanCard = page.locator('.annotation-card.is-orphaned')
    await expect(orphanCard).toBeVisible()
    await expect(orphanCard.locator('.annotation-orphan-badge')).toContainText('原文已变更')

    // Click "重新划选" -> banner appears, Esc cancels cleanly
    await orphanCard.locator('.annotation-reanchor-btn').click()
    await expect(page.locator('.reanchor-banner')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.reanchor-banner')).toBeHidden()

    // Re-enter reanchor mode and select new sentence in snapshot
    await orphanCard.locator('.annotation-reanchor-btn').click()
    await expect(page.locator('.reanchor-banner')).toBeVisible()
    await page.evaluate(() => {
      const p = Array.from(document.querySelectorAll('.snapshot p')).find(el =>
        el.textContent?.includes('重绑目标新句'),
      )
      if (!p || !p.firstChild) throw new Error('target paragraph not found')
      const range = document.createRange()
      range.setStart(p.firstChild, 0)
      range.setEnd(p.firstChild, 16)
      const sel = window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      p.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    })
    await expect(page.locator('.reanchor-banner')).toBeHidden()
    await expect(page.locator('.annotation-card.is-orphaned')).toHaveCount(0)
    await expect(page.locator('.passage-marker')).toHaveCount(2)

    // === 5. Module 4: Catalog tree drag reorder (move '2 线性回归' before '1 预备知识') ===
    const row1 = page.locator(`.tree-row[data-page-id="${ch1Id}"]`)
    const row2 = page.locator(`.tree-row[data-page-id="${ch2Id}"]`)
    const row1Box = (await row1.boundingBox())!
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
    await row2.dispatchEvent('dragstart', { dataTransfer })
    await row1.dispatchEvent('dragover', {
      dataTransfer,
      clientX: row1Box.x + 20,
      clientY: row1Box.y + 3,
    })
    await expect(row1).toHaveClass(/drop-before/)
    await row1.dispatchEvent('drop', {
      dataTransfer,
      clientX: row1Box.x + 20,
      clientY: row1Box.y + 3,
    })
    await row2.dispatchEvent('dragend', { dataTransfer })

    // Verify new order persists after reload
    await page.waitForTimeout(300)
    const firstRowId = await page.locator('.tree-row').first().getAttribute('data-page-id')
    expect(firstRowId).toBe(ch2Id)

    await page.reload()
    await expect(page.locator('.tree-row').first()).toHaveAttribute('data-page-id', ch2Id)

    // Cleanup test source
    await request.delete(`/api/sources/${srcId}`)
    await request.delete(`/api/sources/${srcId}/purge`)
  })
})
