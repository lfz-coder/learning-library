import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

// Minimal valid 1x1 PNG image for evidence upload testing
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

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

  test('plan item collapsible note, image evidence upload, lightbox Esc close, links, and deletion', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `plan-ev-e2e-${suffix}`
    const bookName = `计划证据验收书 ${suffix}`
    const uploadedRelPaths: string[] = []

    try {
      const createSrc = await request.post('/api/sources', {
        data: {
          source: {
            id: srcId,
            name: bookName,
            homepage: '',
            description: '验证学习计划项留档区、图片证据与灯箱',
            kind: 'book',
          },
        },
      })
      expect(createSrc.ok()).toBeTruthy()

      const createCh = await request.post(`/api/library/${srcId}/chapters`, {
        data: {
          title: '第一章 注意力机制推导',
          body: '<p>验证 Scaled Dot-Product Attention 的缩放因子与梯度稳定性。</p>',
        },
      })
      expect(createCh.ok()).toBeTruthy()
      const chData = await createCh.json()
      const pageId = chData.id

      // Seed 2 plan items
      const seedRes = await request.put(`/api/library/${srcId}/chapters/${pageId}/state`, {
        data: {
          plan: [
            { id: 'plan-core-1', title: '手推缩放点积注意力梯度', priority: 'core', done: false },
            { id: 'plan-imp-2', title: '对比 FlashAttention 显存占用', priority: 'important', done: false },
          ],
        },
      })
      expect(seedRes.ok()).toBeTruthy()

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await expect(page.locator('.app-bar')).toBeVisible()

      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: bookName }).click()
      await expect(page.locator('.reader h1')).toContainText('第一章 注意力机制推导')

      await page.locator('.companion-tab', { hasText: '笔记' }).click()
      const progressCard = page.locator('.progress-card')
      await expect(progressCard.locator('.plan-item')).toHaveCount(2)

      // 1. One-click check works without requiring any evidence
      const firstItem = progressCard.locator('.plan-item').nth(0)
      await firstItem.locator('.plan-check').click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('60%')

      // 2. Expand evidence drawer on first item
      await firstItem.hover()
      await firstItem.locator('.plan-evidence-toggle').click()
      const drawer = firstItem.locator('.plan-drawer')
      await expect(drawer).toBeVisible()
      await expect(drawer.locator('.plan-completed-at')).toContainText('完成于')

      // 3. Write note and save via blur
      const noteInput = drawer.locator('.plan-note-input')
      await noteInput.fill('除以 sqrt(d_k) 可避免 softmax 进入饱和区导致梯度消失。')
      await noteInput.blur()

      // 4. Upload image evidence via hidden file input
      const [uploadResp] = await Promise.all([
        page.waitForResponse(r => r.url().includes('/api/media') && r.request().method() === 'POST'),
        progressCard.locator('input[type="file"]').setInputFiles({
          name: `evidence-${suffix}.png`,
          mimeType: 'image/png',
          buffer: TINY_PNG,
        }),
      ])
      expect(uploadResp.ok()).toBeTruthy()
      const uploadedJson = await uploadResp.json()
      if (typeof uploadedJson?.url === 'string' && uploadedJson.url.startsWith('/content/_media/')) {
        uploadedRelPaths.push(uploadedJson.url.replace(/^\/content\//, ''))
      }

      await expect(drawer.locator('.plan-thumb-card')).toHaveCount(1)
      await expect(firstItem.locator('.plan-ev-count')).toHaveText('1')

      // 5. Click thumbnail -> opens HD lightbox -> Esc closes lightbox
      await drawer.locator('.plan-thumb-btn').click()
      const lightbox = page.locator('.plan-lightbox-backdrop')
      await expect(lightbox).toBeVisible()
      await expect(lightbox.locator('.plan-lightbox-img')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(lightbox).toBeHidden()

      // 6. Add reference link (reject javascript: first, then add valid https://)
      await drawer.locator('.plan-drawer-btn', { hasText: '+ 链接' }).click()
      await drawer.locator('.plan-link-input').nth(0).fill('javascript:alert(1)')
      await drawer.locator('.plan-link-submit').click()
      await expect(drawer.locator('.plan-drawer-error')).toContainText('http://')

      await drawer.locator('.plan-link-input').nth(0).fill('https://arxiv.org/abs/1706.03762')
      await drawer.locator('.plan-link-input').nth(1).fill('Attention Is All You Need')
      await drawer.locator('.plan-link-submit').click()

      await expect(drawer.locator('.plan-link-pill')).toHaveCount(1)
      await expect(drawer.locator('.plan-link-anchor')).toContainText('Attention Is All You Need')
      await expect(firstItem.locator('.plan-ev-count')).toHaveText('2')
      await expect(progressCard.locator('.plan-evidence-header-badge')).toContainText('1')

      // 7. Reload and verify full persistence
      await page.waitForTimeout(400)
      await page.reload()
      await expect(page.locator('.app-bar')).toBeVisible()
      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: bookName }).click()
      await page.locator('.companion-tab', { hasText: '笔记' }).click()

      const reloadedFirst = progressCard.locator('.plan-item').nth(0)
      await expect(reloadedFirst.locator('.plan-ev-count')).toHaveText('2')
      await reloadedFirst.locator('.plan-evidence-toggle').click()
      await expect(reloadedFirst.locator('.plan-note-input')).toHaveValue('除以 sqrt(d_k) 可避免 softmax 进入饱和区导致梯度消失。')
      await expect(reloadedFirst.locator('.plan-thumb-card')).toHaveCount(1)
      await expect(reloadedFirst.locator('.plan-link-pill')).toHaveCount(1)

      // 8. Delete link & delete image evidence
      await reloadedFirst.locator('.plan-link-remove').click()
      await expect(reloadedFirst.locator('.plan-link-pill')).toHaveCount(0)

      await reloadedFirst.locator('.plan-thumb-card').hover()
      await reloadedFirst.locator('.plan-thumb-remove').click()
      await expect(reloadedFirst.locator('.plan-thumb-card')).toHaveCount(0)
      await page.waitForTimeout(300)
    } finally {
      await request.delete(`/api/sources/${srcId}`).catch(() => {})
      await request.delete(`/api/sources/${srcId}/purge`).catch(() => {})
      // Remove temporary uploaded media file from public/content/_media/
      for (const rel of uploadedRelPaths) {
        const abs = path.resolve(process.cwd(), 'public', 'content', rel)
        try {
          if (fs.existsSync(abs)) fs.unlinkSync(abs)
        } catch {
          /* ignore */
        }
      }
    }
  })
})
