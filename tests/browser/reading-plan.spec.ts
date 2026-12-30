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
      await expect(progressCard.locator('.plan-summary-meta')).toHaveCount(0)
      await progressCard.locator('.progress-pct-btn').click()
      await expect(progressCard.locator('.progress-pct-popover')).toContainText('核心 0/1 · 重要 0/1 · 了解 0/1')

      // 3. Check core item -> weight 3 / (3+2+1) = 50%
      const firstItem = progressCard.locator('.plan-item').nth(0)
      await firstItem.locator('.plan-check').click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('50%')
      await progressCard.locator('.progress-pct-btn').click()
      await expect(progressCard.locator('.progress-pct-popover')).toContainText('核心 1/1')
      await progressCard.locator('.progress-pct-btn').click()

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

  test('desktop & mobile: collapsing/expanding plan, reading settings, and storage details keeps card width constant (<= 0.5px)', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `plan-width-${suffix}`
    const bookName = `折叠宽度稳定测试 ${suffix}`

    try {
      const createSrc = await request.post('/api/sources', {
        data: {
          source: {
            id: srcId,
            name: bookName,
            homepage: '',
            description: '回归验证展开收起不引起宽度抖动',
            kind: 'book',
          },
        },
      })
      expect(createSrc.ok()).toBeTruthy()

      const createCh = await request.post(`/api/library/${srcId}/chapters`, {
        data: {
          title: '第一章 冷启动与初始化',
          body: '<p>本章系统分析冷启动的四阶段主线与容错架构。</p>',
        },
      })
      expect(createCh.ok()).toBeTruthy()

      // --- Desktop 1440x900 ---
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await expect(page.locator('.app-bar')).toBeVisible()

      // Simulate classic non-overlay scrollbar to ensure scrollbar-gutter: stable prevents layout shift on every OS
      await page.addStyleTag({
        content: `
          .companion-body::-webkit-scrollbar,
          .plan-list::-webkit-scrollbar,
          .settings-panel::-webkit-scrollbar,
          .dialog-body::-webkit-scrollbar {
            width: 11px;
            background: transparent;
          }
          .companion-body::-webkit-scrollbar-thumb,
          .plan-list::-webkit-scrollbar-thumb,
          .settings-panel::-webkit-scrollbar-thumb,
          .dialog-body::-webkit-scrollbar-thumb {
            background: rgba(128, 128, 128, 0.25);
          }
        `,
      })

      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: bookName }).click()
      await expect(page.locator('.reader h1')).toContainText('第一章 冷启动与初始化')

      await page.locator('.companion-tab', { hasText: '笔记' }).click()
      const progressCard = page.locator('.progress-card')
      await expect(progressCard).toBeVisible()

      // Verify scrollbar-gutter: stable on companion body
      const companionGutter = await page.locator('.companion-body').evaluate(el => getComputedStyle(el).scrollbarGutter)
      expect(companionGutter).toBe('stable')

      await progressCard.locator('.plan-open-btn').click()
      const planTitles = [
        '理解 pix-splash 独立进程启动机制与窗口初始化流程_super_long_unbroken_token_1234567890',
        '掌握 300ms 定时器文案切换与首屏渲染时机',
        '厘清启动防卫顺序：只读单例防卫与环境清场',
        '掌握 SQLite 双轨演进机制与崩溃恢复策略',
        '理解 pix-work 硬件试跑的超时兜底与分层容错',
        '复盘“子进程 vs 后台线程”架构选型与资源隔离',
      ]
      for (const title of planTitles) {
        await progressCard.locator('.plan-add-input').fill(title)
        await progressCard.locator('.plan-add-input').press('Enter')
      }
      await expect(progressCard.locator('.plan-item')).toHaveCount(6)

      // The sidebar now displays one note view. Use a shorter desktop window
      // to exercise a real overflow transition with the same six plan items.
      await page.setViewportSize({ width: 1440, height: 640 })
      const noteTextarea = page.locator('textarea[aria-label="我的学习笔记"]')
      await noteTextarea.fill(
        '本章从用户可见的启动页文案切入，串联 PixCake 冷启动的四阶段主线：只读单例防卫与环境清场、beforeInit 基础设施与 SQLite 双轨演进、pix-work 硬件试跑的超时兜底与分层容错。\n\n第二段补充笔记，确保学习计划展开时右侧学习伴侣面板触发纵向滚动，而收起时不触发纵向滚动。\n\n第三段补充笔记，验证展开与收起前后卡片宽度与文本换行完全恒定。',
      )
      await page.waitForTimeout(260)

      const measureCompanion = () =>
        page.evaluate(() => {
          const body = document.querySelector('.companion-body') as HTMLElement
          const cards = document.querySelectorAll<HTMLElement>('.companion-body .companion-card')
          const progressRect = cards[0].getBoundingClientRect()
          const noteRect = cards[1].getBoundingClientRect()
          const taRect = (document.querySelector('textarea[aria-label="我的学习笔记"]') as HTMLElement).getBoundingClientRect()
          return {
            overflowY: body.scrollHeight > body.clientHeight,
            progressW: progressRect.width,
            progressRight: progressRect.right,
            noteW: noteRect.width,
            noteRight: noteRect.right,
            taW: taRect.width,
          }
        })

      const toggleWithFrames = async () => {
        const widths = await progressCard.evaluate(async card => {
          const cards = Array.from(document.querySelectorAll('.companion-body .companion-card, .companion-body .note-label textarea'))
          const measure = () => cards.map(c => c.getBoundingClientRect().width)
          const initial = measure()
          const deltas: number[] = []
          const toggle = card.querySelector<HTMLButtonElement>('.plan-collapse-btn')!
          toggle.click()
          const start = performance.now()
          do {
            await new Promise(requestAnimationFrame)
            measure().forEach((width, i) => deltas.push(Math.abs(width - initial[i])))
          } while (performance.now() - start < 350)
          return deltas
        })
        expect(Math.max(...widths)).toBeLessThanOrEqual(0.5)
      }
      const desktopExpanded = await measureCompanion()
      expect(desktopExpanded.overflowY).toBe(true)

      await toggleWithFrames()
      const desktopCollapsed = await measureCompanion()
      expect(desktopCollapsed.overflowY).toBe(false)

      expect(Math.abs(desktopExpanded.progressW - desktopCollapsed.progressW)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(desktopExpanded.progressRight - desktopCollapsed.progressRight)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(desktopExpanded.noteW - desktopCollapsed.noteW)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(desktopExpanded.noteRight - desktopCollapsed.noteRight)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(desktopExpanded.taW - desktopCollapsed.taW)).toBeLessThanOrEqual(0.5)

      // Re-expand and verify width stays identical
      await toggleWithFrames()
      const desktopReexpanded = await measureCompanion()
      expect(Math.abs(desktopReexpanded.progressW - desktopCollapsed.progressW)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(desktopReexpanded.noteW - desktopCollapsed.noteW)).toBeLessThanOrEqual(0.5)

      // Desktop ReadingSettings "更多主题" expand/collapse width stability
      await page.locator('.app-bar .reading-settings > button').click()
      const settingsPanel = page.locator('.settings-panel')
      await expect(settingsPanel).toBeVisible()
      const settingsGutter = await settingsPanel.evaluate(el => getComputedStyle(el).scrollbarGutter)
      expect(settingsGutter).toBe('stable')
      const moreThemesBtn = settingsPanel.locator('button', { hasText: /更多主题/ })
      if (await moreThemesBtn.isVisible()) {
        const beforeThemeW = await settingsPanel.locator('.theme-grid').first().evaluate(el => el.getBoundingClientRect().width)
        await moreThemesBtn.click()
        await page.waitForTimeout(150)
        const afterThemeW = await settingsPanel.locator('.theme-grid').first().evaluate(el => el.getBoundingClientRect().width)
        expect(Math.abs(afterThemeW - beforeThemeW)).toBeLessThanOrEqual(0.5)
      }
      await page.keyboard.press('Escape')

      // Desktop LibraryManager -> 存储路径 <details> expand/collapse width stability
      await page.getByRole('button', { name: '资料管理' }).click()
      const dialog = page.getByRole('dialog', { name: '资料管理' })
      await expect(dialog).toBeVisible()
      const storageDetails = dialog.locator('.storage-paths-details')
      if (await storageDetails.isVisible()) {
        const storageCard = dialog.locator('.storage-card').first()
        const beforeCardW = await storageCard.evaluate(el => el.getBoundingClientRect().width)
        await storageDetails.locator('summary').click()
        await page.waitForTimeout(150)
        const afterCardW = await storageCard.evaluate(el => el.getBoundingClientRect().width)
        expect(Math.abs(afterCardW - beforeCardW)).toBeLessThanOrEqual(0.5)
      }
      await page.keyboard.press('Escape')

      // --- Mobile 390x844 ---
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(200)
      if (!(await page.locator('#companion-panel').isVisible())) {
        await page.locator('.app-bar').getByRole('button', { name: '学习伴侣栏' }).click()
      }
      await page.locator('#companion-panel .companion-tab', { hasText: '笔记' }).click()
      await expect(progressCard).toBeVisible()
      await page.waitForTimeout(260)

      const mobileExpanded = await measureCompanion()
      await toggleWithFrames()
      const mobileCollapsed = await measureCompanion()

      expect(Math.abs(mobileExpanded.progressW - mobileCollapsed.progressW)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(mobileExpanded.noteW - mobileCollapsed.noteW)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(mobileExpanded.taW - mobileCollapsed.taW)).toBeLessThanOrEqual(0.5)
      await toggleWithFrames()
    } finally {
      await request.delete(`/api/sources/${srcId}`).catch(() => {})
      await request.delete(`/api/sources/${srcId}/purge`).catch(() => {})
    }
  })

  test('progress bar upgrades: magnetic track, weighted segment interaction, real scroll bar, end-of-article plan confirm, and tree SVG rings', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `plan-prog-v2-${suffix}`
    const bookName = `进度条全套验收 ${suffix}`

    try {
      const createSrc = await request.post('/api/sources', {
        data: {
          source: {
            id: srcId,
            name: bookName,
            homepage: '',
            description: '验证 5 项进度条交互与视觉升级',
            kind: 'book',
          },
        },
      })
      expect(createSrc.ok()).toBeTruthy()

      const longParagraphs = Array.from({ length: 32 }, (_, idx) =>
        `<h2>第 ${idx + 1} 节</h2><p>这是一段用于验证真实滚动进度条的长文内容，确保滚动容器在桌面端与移动端都具有充足的纵向滚动高度。段落编号 ${idx + 1}。</p>`,
      ).join('')

      const ch1Res = await request.post(`/api/library/${srcId}/chapters`, {
        data: { title: '第一章 磁吸与滚动验证', body: longParagraphs },
      })
      const ch2Res = await request.post(`/api/library/${srcId}/chapters`, {
        data: { title: '第二章 进行中目录环', body: '<p>进行中章节。</p>' },
      })
      const ch3Res = await request.post(`/api/library/${srcId}/chapters`, {
        data: { title: '第三章 已完成目录环', body: '<p>已完成章节。</p>' },
      })
      expect(ch1Res.ok() && ch2Res.ok() && ch3Res.ok()).toBeTruthy()
      const ch1 = await ch1Res.json()
      const ch2 = await ch2Res.json()
      const ch3 = await ch3Res.json()

      // Seed ch2=30%, ch3=100% so PageTree shows 0% / 30% / 100% three states
      await request.put(`/api/library/${srcId}/chapters/${ch2.id}/state`, { data: { progress: 30 } })
      await request.put(`/api/library/${srcId}/chapters/${ch3.id}/state`, { data: { progress: 100 } })

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await expect(page.locator('.app-bar')).toBeVisible()

      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: bookName }).click()
      await expect(page.locator('.reader h1')).toContainText('第一章 磁吸与滚动验证')

      // 1. Verify PageTree 10px SVG progress rings (0% empty, 30% partial, 100% done)
      const row1Dot = page.locator(`.tree-row[data-page-id="${ch1.id}"] .tree-dot`)
      const row2Dot = page.locator(`.tree-row[data-page-id="${ch2.id}"] .tree-dot`)
      const row3Dot = page.locator(`.tree-row[data-page-id="${ch3.id}"] .tree-dot`)
      await expect(row1Dot).toHaveAttribute('data-progress-state', 'empty')
      await expect(row2Dot).toHaveAttribute('data-progress-state', 'partial')
      await expect(row3Dot).toHaveAttribute('data-progress-state', 'done')
      await expect(row2Dot.locator('svg.tree-progress-svg circle.tree-ring-arc')).toHaveCount(1)

      // 2. Verify real-time scroll progress bar on long article
      const scrollBar = page.locator('.reading-progress-bar')
      await expect(scrollBar).toHaveAttribute('data-scroll-progress', '0')
      await page.locator('.center-stage').evaluate(el => {
        el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.5)
      })
      await page.waitForTimeout(120)
      const midScroll = Number(await scrollBar.getAttribute('data-scroll-progress'))
      expect(midScroll).toBeGreaterThan(35)
      expect(midScroll).toBeLessThan(65)

      await page.locator('.center-stage').evaluate(el => {
        el.scrollTop = el.scrollHeight
      })
      await page.waitForTimeout(120)
      const endScroll = Number(await scrollBar.getAttribute('data-scroll-progress'))
      expect(endScroll).toBeGreaterThanOrEqual(95)

      // 3. Verify top-right quick stage micro-pill switches 4 stages without opening companion rail
      const stagePill = page.locator('.reading-stage-pill')
      await expect(stagePill).toContainText('0%')
      await stagePill.click()
      const stagePopover = page.locator('.reading-stage-popover')
      await expect(stagePopover).toBeVisible()
      await stagePopover.locator('.reading-stage-opt', { hasText: '精读' }).click()
      await expect(stagePill).toContainText('70%')
      await expect(row1Dot).toHaveAttribute('data-progress-state', 'partial')

      // 4. Verify LearningPlanCard 4-stage magnetic track click/drag + keyboard + magnetic pill indicator
      await page.locator('.companion-tab', { hasText: '笔记' }).click()
      const progressCard = page.locator('.progress-card')
      await expect(progressCard.locator('.stage-pills.has-mag-indicator > .mag-active-pill')).toHaveCount(1)

      const trackHit = progressCard.locator('.progress-track-hit')
      const box = await trackHit.boundingBox()
      expect(box).not.toBeNull()
      // Drag from 70% to ~30% and release -> snaps to 30%
      await page.mouse.move(box!.x + box!.width * 0.7, box!.y + box!.height / 2)
      await page.mouse.down()
      await page.mouse.move(box!.x + box!.width * 0.31, box!.y + box!.height / 2, { steps: 6 })
      await page.mouse.up()
      await expect(progressCard.locator('.progress-pct')).toHaveText('30%')

      // Keyboard ArrowRight steps 30% -> 70%
      await trackHit.focus()
      await page.keyboard.press('ArrowRight')
      await expect(progressCard.locator('.progress-pct')).toHaveText('70%')

      // 5. Verify weighted segment hover popover, two-way list highlight & direct click toggle
      await progressCard.locator('.plan-open-btn').click()
      await progressCard.locator('.plan-picker-pill', { hasText: '核心' }).click()
      await progressCard.locator('.plan-add-input').fill('推导反向传播公式')
      await progressCard.locator('.plan-add-input').press('Enter')

      await progressCard.locator('.plan-picker-pill', { hasText: '重要' }).click()
      await progressCard.locator('.plan-add-input').fill('手写优化器实验')
      await progressCard.locator('.plan-add-input').press('Enter')

      const firstSeg = progressCard.locator('.weighted-seg').nth(0)
      await firstSeg.hover()
      await expect(progressCard.locator('.weighted-seg-popover')).toContainText('推导反向传播公式')
      await expect(progressCard.locator('.plan-item').nth(0)).toHaveClass(/is-seg-linked/)

      // Click segment directly on PC -> toggles completion (3 / 5 = 60%)
      await firstSeg.click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('60%')

      // 6. Verify end-of-article "标记为已学习" with incomplete plan asks confirmation (no fake success!)
      const markDoneBtn = page.locator('.article-mark-done-btn')
      await markDoneBtn.scrollIntoViewIfNeeded()
      await expect(markDoneBtn).toContainText('标记为已学习')
      await markDoneBtn.click()

      const confirmDialog = page.locator('.confirm-dialog')
      await expect(confirmDialog).toBeVisible()
      await expect(confirmDialog).toContainText('将全部学习计划标记为完成')
      // Cancel first -> progress must remain 60%
      await confirmDialog.locator('button', { hasText: '取消' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('60%')

      // Confirm -> batch marks all items done (100%) & updates tree dot to done
      await markDoneBtn.click()
      await confirmDialog.locator('button', { hasText: '全部标记完成' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('100%')
      await expect(markDoneBtn).toContainText('已完成学习')
      await expect(row1Dot).toHaveAttribute('data-progress-state', 'done')

      // Clicking "已完成学习" again offers reset/cancel
      await markDoneBtn.click()
      await expect(confirmDialog).toContainText('取消「已完成学习」标记')
      await confirmDialog.locator('button', { hasText: '重置为未完成' }).click()
      await expect(progressCard.locator('.progress-pct')).toHaveText('0%')
      await expect(row1Dot).toHaveAttribute('data-progress-state', 'empty')
    } finally {
      await request.delete(`/api/sources/${srcId}`).catch(() => {})
      await request.delete(`/api/sources/${srcId}/purge`).catch(() => {})
    }
  })
})
