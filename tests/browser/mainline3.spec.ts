import { expect, test } from '@playwright/test'

test.describe('Mainline 3: Chapter History Rollback, Full ZIP Backup & Orphan Media GC', () => {
  test('chapter history preview & undoable in-place rollback, backup menu, and 5-tab 0px jump orphan scan', async ({ page, request }) => {
    const suffix = Date.now().toString(36)
    const srcId = `m3-book-${suffix}`

    // 1. Seed a test source and a long chapter with 2 edits -> 2 history snapshots
    const createSrc = await request.post('/api/sources', {
      data: {
        source: {
          id: srcId,
          name: `主线三实测书 ${suffix}`,
          homepage: '',
          description: '验证章节历史回滚、完整 ZIP 备份与孤立媒体治理',
          kind: 'book',
        },
      },
    })
    expect(createSrc.ok()).toBeTruthy()

    const filler = Array.from(
      { length: 12 },
      (_, i) => `<p>第 ${i + 1} 段正文：用于验证历史版本恢复后的原地无跳顶刷新与渲染完整性，撑开足够长的阅读页面高度。</p>`,
    ).join('\n')

    const v1Body = `<h2>一、背景知识</h2>\n${filler}\n<h2>二、核心原理</h2><p>版本一专属关键字_ALPHA</p>\n${filler}`
    const v2Body = `<h2>一、背景知识</h2>\n${filler}\n<h2>二、核心原理</h2><p>版本二专属关键字_BETA</p>\n${filler}`
    const v3Body = `<h2>一、背景知识</h2>\n${filler}\n<h2>二、核心原理</h2><p>版本三专属关键字_GAMMA</p>\n${filler}`

    const createCh = await request.post(`/api/library/${srcId}/chapters`, {
      data: { title: '第一章 初始标题', body: v1Body },
    })
    expect(createCh.ok()).toBeTruthy()
    const { id: chId } = (await createCh.json()) as { id: string }

    const upd1 = await request.put(`/api/library/${srcId}/chapters/${chId}`, {
      data: { title: '第一章 第二版', body: v2Body, revision: 1 },
    })
    expect(upd1.ok()).toBeTruthy()

    const upd2 = await request.put(`/api/library/${srcId}/chapters/${chId}`, {
      data: { title: '第一章 第三版', body: v3Body, revision: 2 },
    })
    expect(upd2.ok()).toBeTruthy()

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await expect(page.locator('.app-bar')).toBeVisible()

    // Switch to seeded book
    await page.locator('.source-trigger').click()
    await page.locator('.source-option', { hasText: `主线三实测书 ${suffix}` }).click()
    await expect(page.locator('.reader h1')).toContainText('第一章 第三版')
    await expect(page.locator('.reader')).toContainText('版本三专属关键字_GAMMA')

    // History pill appears in chapter-action-bar (not topbar) with count 2
    const historyBtn = page.locator('.chapter-action-bar .chapter-pill-btn.is-history')
    await expect(historyBtn).toBeVisible()
    await expect(historyBtn).toContainText('历史 (2)')

    // Scroll down so we can verify in-place rollback does NOT jump to top
    await page.evaluate(() => {
      const stage = document.querySelector('.center-stage') as HTMLElement | null
      if (stage) stage.scrollTop = 640
    })
    const scrollBefore = await page.evaluate(() => (document.querySelector('.center-stage') as HTMLElement)?.scrollTop ?? 0)
    expect(scrollBefore).toBeGreaterThan(400)

    // Open Chapter History Dialog without scrolling center-stage back to top
    await historyBtn.dispatchEvent('click')
    const historyDialog = page.locator('dialog.chapter-history-dialog')
    await expect(historyDialog).toBeVisible()
    await expect(historyDialog.locator('.history-item')).toHaveCount(2)

    // Select the older v1 snapshot and verify preview renders its content
    await historyDialog.locator('.history-item').nth(1).click()
    await expect(historyDialog.locator('.history-preview-content')).toContainText('版本一专属关键字_ALPHA')

    // Click restore and confirm
    await historyDialog.getByRole('button', { name: '恢复此版本' }).click()
    const confirmDialog = page.locator('dialog.confirm-dialog')
    await expect(confirmDialog).toBeVisible()
    await confirmDialog.getByRole('button', { name: '确认恢复' }).click()

    await expect(historyDialog).not.toBeVisible()
    await expect(page.locator('.reader h1')).toContainText('第一章 初始标题')
    await expect(page.locator('.reader')).toContainText('版本一专属关键字_ALPHA')
    await expect(historyBtn).toContainText('历史 (3)')

    // Verify scroll stayed near previous reading position (no jump to 0)
    await page.waitForTimeout(250)
    const scrollAfter = await page.evaluate(() => (document.querySelector('.center-stage') as HTMLElement)?.scrollTop ?? 0)
    expect(scrollAfter).toBeGreaterThan(200)

    // Verify undoable rollback snapshot ('回滚前') is recorded at top of timeline
    await historyBtn.click()
    await expect(historyDialog).toBeVisible()
    await expect(historyDialog.locator('.history-item').first().locator('.history-origin-badge')).toContainText('回滚前')
    await page.keyboard.press('Escape')
    await expect(historyDialog).not.toBeVisible()

    // 2. Verify Full ZIP Backup & JSON Backup menu + API roundtrip
    await page.locator('.rail-footer-btn', { hasText: '资料管理' }).click()
    const manager = page.getByRole('dialog', { name: '资料管理' })
    await expect(manager).toBeVisible()

    await manager.getByRole('button', { name: '数据备份' }).click()
    await expect(page.getByRole('menuitem', { name: /导出完整备份 \(ZIP/ })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /导出轻量元数据 \(JSON\)/ })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /从备份恢复 \(ZIP \/ JSON\)/ })).toBeVisible()
    await page.keyboard.press('Escape')

    // Verify streaming ZIP endpoint returns valid PK archive
    const zipResp = await request.get('/api/backup?format=zip')
    expect(zipResp.ok()).toBeTruthy()
    expect(zipResp.headers()['content-type']).toContain('application/zip')
    const zipBuf = await zipResp.body()
    expect(zipBuf.subarray(0, 2).toString('ascii')).toBe('PK')

    // 3. Verify 5-tab uniform height (0px jump) and Orphan Media Scanner inside Trash tab
    const tabNames = ['资料源', '导入任务', '回收站', '运行诊断', 'MCP 服务']
    const heights: number[] = []
    for (const name of tabNames) {
      await manager.getByRole('tab', { name: new RegExp(name) }).click()
      const box = await manager.boundingBox()
      expect(box).not.toBeNull()
      heights.push(Math.round(box!.height))
    }
    expect(Math.max(...heights) - Math.min(...heights)).toBe(0)

    // Switch back to Trash tab and run read-only orphan media scan
    await manager.getByRole('tab', { name: /回收站/ }).click()
    const orphanSection = manager.locator('.orphan-media-section')
    await expect(orphanSection).toBeVisible()
    await orphanSection.getByRole('button', { name: '扫描孤立媒体' }).click()
    await expect(orphanSection.locator('.orphan-media-summary')).toBeVisible()
    await expect(orphanSection.locator('.orphan-media-summary')).toContainText('已扫描')
  })
})
