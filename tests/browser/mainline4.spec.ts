import { expect, test } from '@playwright/test'

test.describe('Mainline 4: Review Center, Cloze SRS & Vocabulary Book', () => {
  test('dictionary vocab toggle, 3-tab 0px jump review center, keyboard rating, cross-book jump and cleanup', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcA = `m4-book-a-${suffix}`
    const srcB = `m4-book-b-${suffix}`
    let vocabIdToClean: string | null = null

    try {
      // 1. Seed two books with English text + math cloze note + review chapter
      const resA = await request.post('/api/sources', {
        data: {
          source: {
            id: srcA,
            name: `主线四测试书A ${suffix}`,
            homepage: '',
            description: '验证挖空刷题与生词本',
            kind: 'book',
          },
        },
      })
      expect(resA.ok()).toBeTruthy()

      const resB = await request.post('/api/sources', {
        data: {
          source: {
            id: srcB,
            name: `主线四测试书B ${suffix}`,
            homepage: '',
            description: '验证跨书直达',
            kind: 'book',
          },
        },
      })
      expect(resB.ok()).toBeTruthy()

      const chA = await request.post(`/api/library/${srcA}/chapters`, {
        data: {
          title: '第一章 梯度与泛化',
          body: '<p>In deep learning, <strong>regularization</strong> prevents overfitting and improves generalization across unseen data.</p><p>核心结论：正则化通过约束模型复杂度来降低泛化误差。</p>',
        },
      })
      expect(chA.ok()).toBeTruthy()
      const { id: pageA } = (await chA.json()) as { id: string }

      const chB = await request.post(`/api/library/${srcB}/chapters`, {
        data: {
          title: '第二章 跨书复习章',
          body: '<p>这是第二本书的待复习章节正文。</p>',
        },
      })
      expect(chB.ok()).toBeTruthy()
      const { id: pageB } = (await chB.json()) as { id: string }

      // Mark pageB for review
      const stateB = await request.put(`/api/library/${srcB}/chapters/${pageB}/state`, {
        data: { review_flag: true, note: '重点回顾跨书跳转与 SRS 调度。', progress: 80 },
      })
      expect(stateB.ok()).toBeTruthy()

      // Create a cloze annotation in book A
      const clozeId = `m4-cloze-${suffix}`
      const createCloze = await request.post('/api/notes', {
        data: {
          note: {
            id: clozeId,
            source_id: srcA,
            page_id: pageA,
            page_title: '第一章 梯度与泛化',
            quote: '约束模型复杂度',
            content: '例如 L2 权重衰减 $\\lambda \\|w\\|_2^2$',
            color: 'amber',
            style: 'highlight',
            tags: ['核心'],
            cloze: true,
            anchor: {
              start: 0,
              exact: '约束模型复杂度',
              prefix: '核心结论：正则化通过',
              suffix: '来降低泛化误差。',
            },
          },
        },
      })
      expect(createCloze.ok()).toBeTruthy()

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await expect(page.locator('.app-bar')).toBeVisible()

      // Switch to book A
      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: `主线四测试书A ${suffix}` }).click()
      await expect(page.locator('.reader h1')).toContainText('第一章 梯度与泛化')

      // 2. Select English word 'regularization' -> open DictionaryCard -> add to vocabulary -> verify toggle
      await page.evaluate(() => {
        const strong = document.querySelector('.snapshot strong')
        if (!strong || !strong.firstChild) return
        const range = document.createRange()
        range.selectNodeContents(strong.firstChild)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
        strong.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      })

      const lookupBtn = page.locator('.selection-toolbar button', { hasText: '查词' })
      await expect(lookupBtn).toBeVisible()
      await lookupBtn.click()

      const dictCard = page.locator('aside.dict-card')
      await expect(dictCard).toBeVisible()
      const vocabBtn = dictCard.locator('.dict-foot-btn-vocab')
      await expect(vocabBtn).toBeVisible()
      await vocabBtn.click()
      await expect(vocabBtn).toHaveClass(/saved/)
      await expect(vocabBtn).toContainText('已在生词本')

      // Record vocab id for guaranteed cleanup
      const vStatus = await request.get('/api/vocabulary/status?word=regularization')
      const vJson = (await vStatus.json()) as { saved: boolean; item?: { id: string } }
      if (vJson.saved && vJson.item) vocabIdToClean = vJson.item.id

      // Close dictionary card
      await page.keyboard.press('Escape')
      await expect(dictCard).not.toBeVisible()

      // 3. Left rail footer has Review Center button with due badge (and NO new TopBar buttons)
      const reviewBtn = page.locator('.rail-footer-btn', { hasText: '复习中心' })
      await expect(reviewBtn).toBeVisible()
      await expect(reviewBtn.locator('.rail-due-badge')).toBeVisible()
      await reviewBtn.click()

      const reviewDialog = page.locator('dialog.review-dialog')
      await expect(reviewDialog).toBeVisible()

      // 4. Verify 3-tab equal-height 0px shift
      const box1 = await reviewDialog.boundingBox()
      await reviewDialog.getByRole('tab', { name: /待复习总览/ }).click()
      const box2 = await reviewDialog.boundingBox()
      await reviewDialog.getByRole('tab', { name: /生词本/ }).click()
      const box3 = await reviewDialog.boundingBox()
      expect(box1 && box2 && box3).toBeTruthy()
      expect(Math.abs(box1!.height - box2!.height)).toBeLessThanOrEqual(1)
      expect(Math.abs(box2!.height - box3!.height)).toBeLessThanOrEqual(1)

      // Verify vocab item in Tab 3 + export buttons enabled
      await expect(reviewDialog.locator('.vocab-row-word', { hasText: 'regularization' })).toBeVisible()
      await expect(reviewDialog.getByRole('button', { name: 'Markdown' })).toBeEnabled()
      await expect(reviewDialog.getByRole('button', { name: 'Anki TSV' })).toBeEnabled()

      // 5. Switch back to Tab 1 -> filter cloze -> Space reveal -> '3' rate good
      await reviewDialog.getByRole('tab', { name: /今日复习/ }).click()
      await reviewDialog.locator('.review-pill', { hasText: '挖空' }).click()
      await expect(reviewDialog.locator('.review-cloze-blank')).toBeVisible()

      await page.keyboard.press('Space')
      await expect(reviewDialog.locator('.review-cloze-answer')).toContainText('约束模型复杂度')
      await page.keyboard.press('3')

      // 6. Switch to Tab 2 (Overview) -> jump cross-book to Book B chapter
      await reviewDialog.getByRole('tab', { name: /待复习总览/ }).click()
      const bookBRow = reviewDialog.locator('.review-row-card', { hasText: '第二章 跨书复习章' })
      await expect(bookBRow).toBeVisible()
      await bookBRow.getByRole('button', { name: '精读' }).click()

      await expect(reviewDialog).not.toBeVisible()
      await expect(page.locator('.reader h1')).toContainText('第二章 跨书复习章')
    } finally {
      // Always clean up temporary test data
      if (vocabIdToClean) {
        await request.delete(`/api/vocabulary/${encodeURIComponent(vocabIdToClean)}`).catch(() => {})
      }
      for (const sid of [srcA, srcB]) {
        await request.delete(`/api/sources/${encodeURIComponent(sid)}`).catch(() => {})
        await request.delete(`/api/sources/${encodeURIComponent(sid)}/purge`).catch(() => {})
      }
    }
  })
})
