import { test, expect } from '@playwright/test'

test('chapter history dialog: no button wrap on PC & mobile, single delete, clear all, current body intact', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 })

  // Seed 3 history snapshots on the isolated fixture chapter (d2l-zh / page) with a very long title to stress flex layout
  const longTitle = '选区检查与超长章节标题用于测试历史版本顶栏恢复按钮绝不折行显示效果'
  const currentBody = '<p>当前最新正文-绝不被历史删除影响-UniqueSentinel991</p>'
  for (const step of [
    { title: `${longTitle} V1`, body: '<p>历史版本内容 一号</p>' },
    { title: `${longTitle} V2`, body: '<p>历史版本内容 二号</p>' },
    { title: longTitle, body: currentBody },
  ]) {
    const res = await request.put('/api/library/d2l-zh/chapters/page', { data: step })
    expect(res.ok()).toBe(true)
  }

  const catalogBefore = await (await request.get('/api/library/d2l-zh/chapters')).json()
  const pageBefore = catalogBefore.pages.find((p: { id: string }) => p.id === 'page')
  expect(pageBefore.historyCount).toBe(3)
  const revisionBefore = pageBefore.revision

  await page.goto('/')
  await expect(page.locator('.snapshot')).toContainText('当前最新正文-绝不被历史删除影响-UniqueSentinel991')

  // Open Chapter History Dialog via ReaderPane history pill
  const historyPill = page.locator('.chapter-pill-btn.is-history')
  await expect(historyPill).toContainText('历史 (3)')
  await historyPill.click()

  const dialog = page.locator('dialog.chapter-history-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('history-item')).toHaveCount(3)

  // Helper: verify "恢复此版本" and "删除" buttons render on a single line without wrapping text
  const assertButtonsSingleLine = async () => {
    const restoreBtn = dialog.getByTestId('history-restore-btn')
    const deleteBtn = dialog.getByTestId('history-delete-active-btn')
    await expect(restoreBtn).toBeVisible()
    await expect(deleteBtn).toBeVisible()

    for (const btn of [restoreBtn, deleteBtn]) {
      const metrics = await btn.evaluate(el => {
        const span = el.querySelector('span')
        const range = document.createRange()
        if (span && span.firstChild) {
          range.selectNodeContents(span.firstChild)
        } else {
          range.selectNodeContents(el)
        }
        const rects = Array.from(range.getClientRects())
        const style = getComputedStyle(el)
        return {
          lineCount: rects.length,
          height: el.getBoundingClientRect().height,
          whiteSpace: style.whiteSpace,
        }
      })
      expect(metrics.whiteSpace).toBe('nowrap')
      expect(metrics.lineCount).toBe(1)
      expect(metrics.height).toBeLessThanOrEqual(40)
    }
  }

  // 1. Check desktop viewport across materials (default + frosted + plush)
  await assertButtonsSingleLine()
  for (const mat of ['frosted', 'glass', 'plush', 'cartoon', 'manga']) {
    await page.evaluate(m => document.documentElement.setAttribute('data-material', m), mat)
    await assertButtonsSingleLine()
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-material'))

  // 2. Check narrow mobile viewport (390x844) -> buttons STILL single-line!
  await page.setViewportSize({ width: 390, height: 844 })
  await assertButtonsSingleLine()
  await page.setViewportSize({ width: 1280, height: 800 })

  // 3. Delete active snapshot via right preview bar delete button
  await dialog.getByTestId('history-delete-active-btn').click()
  await expect(page.locator('dialog.confirm-dialog')).toContainText('不影响当前正文')
  await page.getByRole('button', { name: '确认删除' }).click()

  await expect(dialog.getByTestId('history-item')).toHaveCount(2)
  // Adjacent snapshot is automatically selected and previewed
  await expect(dialog.getByTestId('history-restore-btn')).toBeVisible()
  // External historyCount pill updated immediately
  await expect(historyPill).toContainText('历史 (2)')

  // 4. Delete one snapshot via left timeline item delete button
  await dialog.getByTestId('history-item').first().getByTestId('history-item-delete-btn').click({ force: true })
  await page.getByRole('button', { name: '确认删除' }).click()
  await expect(dialog.getByTestId('history-item')).toHaveCount(1)
  await expect(historyPill).toContainText('历史 (1)')

  // 5. Clear all chapter history via timeline header clear button
  await dialog.getByTestId('history-clear-all-btn').click()
  await expect(page.locator('dialog.confirm-dialog')).toContainText('清空后仅删除历史快照，不影响当前正文')
  await page.getByRole('button', { name: '确认清空' }).click()

  // Graceful empty state displayed and clear button hidden
  await expect(dialog.getByTestId('history-empty-state')).toBeVisible()
  await expect(dialog.getByTestId('history-clear-all-btn')).toHaveCount(0)

  // Close dialog and verify external pill is hidden while current chapter body & revision remain untouched
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(dialog).toBeHidden()
  await expect(historyPill).toHaveCount(0)
  await expect(page.locator('.snapshot')).toContainText('当前最新正文-绝不被历史删除影响-UniqueSentinel991')

  const catalogAfter = await (await request.get('/api/library/d2l-zh/chapters')).json()
  const pageAfter = catalogAfter.pages.find((p: { id: string }) => p.id === 'page')
  expect(pageAfter.historyCount).toBe(0)
  expect(pageAfter.revision).toBe(revisionBefore)
  const bodyAfter = await (await request.get('/api/library/d2l-zh/chapters/page')).json()
  expect(bodyAfter.body).toBe(currentBody)
})
