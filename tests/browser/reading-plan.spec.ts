import { expect, test } from '@playwright/test'

test.describe('Reading Progress: 4-Stage Pills & Weighted Learning Plan', () => {
  test('4-stage pills, weighted plan CRUD, priority cycle, collapse, persistence and clear', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `plan-e2e-${suffix}`
    const bookName = `计划验收测试书 ${suffix}`

    try {
      const createSrc = await request.post('/api/sources', {
        data: {
          source: {
            id: srcId,
            name: bookName,
            homepage: '',
            description: '验证 4 档阶段胶囊与加权学习计划',
            kind: 'book',
          },
        },
      })
      expect(createSrc.ok()).toBeTruthy()

      const createCh = await request.post(`/api/library/${srcId}/chapters`, {
        data: {
          title: '第一章 反向传播与梯度',
          body: '<p>本章系统推导反向传播的链式法则，并结合 Mini-batch SGD 完成数值验证。</p>',
        },
      })
      expect(createCh.ok()).toBeTruthy()

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await expect(page.locator('.app-bar')).toBeVisible()

      // Switch to test book
      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: bookName }).click()
      await expect(page.locator('.reader h1')).toContainText('第一章 反向传播与梯度')

      // Open Note tab in right companion panel
      await page.locator('.companion-tab', { hasText: '笔记' }).click()
      const progressCard = page.locator('.progress-card')
      await expect(progressCard).toBeVisible()

      // Verify old range slider is gone
      await expect(progressCard.locator('input[type="range"]')).toHaveCount(0)

      // 1. Test 4-stage pills
      await expect(progressCard.locator('.stage-pill')).toHaveCount(4)
      await progressCard.locator('.stage-pill', { hasText: '在读' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('30%')

      await progressCard.locator('.stage-pill', { hasText: '精读' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('70%')

      await progressCard.locator('.stage-pill', { hasText: '已掌握' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('100%')

      await progressCard.locator('.stage-pill', { hasText: '未读' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('0%')

      // 2. Open weighted plan composer & add 3 items (core=3, important=2, optional=1)
      await progressCard.locator('.plan-open-btn').click()

      // Add core item
      await progressCard.locator('.plan-picker-pill', { hasText: '核心' }).click()
      await progressCard.locator('.plan-add-input').fill('手推反向传播链式法则')
      await progressCard.locator('.plan-add-input').press('Enter')

      await expect(progressCard.locator('.plan-item')).toHaveCount(1)
      await expect(progressCard.locator('.progress-pct')).toHaveText('0%')

      // Add important item
      await progressCard.locator('.plan-picker-pill', { hasText: '重要' }).click()
      await progressCard.locator('.plan-add-input').fill('实现 Mini-batch SGD')
      await progressCard.locator('.plan-add-submit').click()

      // Add optional item
      await progressCard.locator('.plan-picker-pill', { hasText: '了解' }).click()
      await progressCard.locator('.plan-add-input').fill('阅读扩展附录')
      await progressCard.locator('.plan-add-input').press('Enter')

      await expect(progressCard.locator('.plan-item')).toHaveCount(3)
      await expect(progressCard.locator('.plan-summary-meta')).toContainText('核心 0/1 · 重要 0/1 · 了解 0/1')

      // 3. Check core item -> weight 3 / (3+2+1) = 50%
      const firstItem = progressCard.locator('.plan-item').nth(0)
      await firstItem.locator('.plan-check').click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('50%')
      await expect(progressCard.locator('.plan-summary-meta')).toContainText('核心 1/1')

      // 4. Click priority badge on 2nd item (重要 -> 了解): weights become 3, 1, 1 -> 3/5 = 60%
      const secondItem = progressCard.locator('.plan-item').nth(1)
      await expect(secondItem.locator('.plan-priority-badge')).toHaveText('重要')
      await secondItem.locator('.plan-priority-badge').click()
      await expect(secondItem.locator('.plan-priority-badge')).toHaveText('了解')
      await expect(progressCard.locator('.progress-pct')).toHaveText('60%')

      // 5. Inline edit title of 3rd item
      const thirdItem = progressCard.locator('.plan-item').nth(2)
      await thirdItem.locator('.plan-item-title').click()
      const editInput = thirdItem.locator('.plan-item-edit')
      await expect(editInput).toBeVisible()
      await editInput.fill('阅读参考文献')
      await editInput.press('Enter')
      await expect(thirdItem.locator('.plan-item-title')).toHaveText('阅读参考文献')

      // 6. Collapse and expand plan list
      const collapseBtn = progressCard.locator('.plan-collapse-btn')
      await expect(collapseBtn).toContainText('学习计划 1/3')
      await collapseBtn.click()
      await expect(progressCard.locator('.plan-list')).toBeHidden()
      await collapseBtn.click()
      await expect(progressCard.locator('.plan-list')).toBeVisible()

      // 7. Delete 3rd item -> weights become 3, 1 -> 3/4 = 75%
      await thirdItem.hover()
      await thirdItem.locator('.plan-item-delete').click()
      await expect(progressCard.locator('.plan-item')).toHaveCount(2)
      await expect(progressCard.locator('.progress-pct')).toHaveText('75%')

      // Wait briefly for PUT flush, then reload to verify persistence
      await page.waitForTimeout(400)
      await page.reload()
      await expect(page.locator('.app-bar')).toBeVisible()
      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: bookName }).click()
      await page.locator('.companion-tab', { hasText: '笔记' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('75%')
      await expect(progressCard.locator('.plan-item')).toHaveCount(2)

      // 8. Clear plan -> confirm -> returns to 4-stage pill mode
      await progressCard.locator('.plan-clear-btn').click()
      await page.locator('.confirm-dialog button', { hasText: '清空计划' }).click()
      await expect(progressCard.locator('.stage-pill')).toHaveCount(4)
      await expect(progressCard.locator('.plan-open-btn')).toBeVisible()
    } finally {
      await request.delete(`/api/sources/${srcId}`).catch(() => {})
      await request.delete(`/api/sources/${srcId}/purge`).catch(() => {})
    }
  })
})
