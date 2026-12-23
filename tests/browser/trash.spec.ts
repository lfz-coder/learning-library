import { expect, test } from '@playwright/test'

test('trash supports single purge, countdown badges, and empty trash on isolated test items', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Seed isolated test sources and chapters via API so we never touch any real user data
  const suffix = Date.now().toString(36)
  const srcA = `source-trash-a-${suffix}`
  const srcB = `source-trash-b-${suffix}`
  const srcActive = `source-trash-active-${suffix}`

  for (const [id, name] of [
    [srcActive, `测试活跃源-${suffix}`],
    [srcA, `待彻底删除源A-${suffix}`],
    [srcB, `待清空源B-${suffix}`],
  ]) {
    const res = await page.request.post('/api/sources', {
      data: {
        source: {
          id,
          name,
          homepage: '',
          description: '回收站端到端隔离测试',
          kind: 'book',
          crawlPattern: '',
          enabled: true,
        },
      },
    })
    expect(res.ok()).toBeTruthy()
  }

  // Create two chapters in srcActive and soft-delete both
  const ch1Res = await page.request.post(`/api/library/${srcActive}/chapters`, {
    data: { title: `待彻底删除章节1-${suffix}`, body: '测试正文 1' },
  })
  const ch1Id = (await ch1Res.json()).id as string
  const ch2Res = await page.request.post(`/api/library/${srcActive}/chapters`, {
    data: { title: `待清空章节2-${suffix}`, body: '测试正文 2' },
  })
  const ch2Id = (await ch2Res.json()).id as string

  await page.request.delete(`/api/library/${srcActive}/chapters/${ch1Id}`, { data: {} })
  await page.request.delete(`/api/library/${srcActive}/chapters/${ch2Id}`, { data: {} })
  await page.request.delete(`/api/sources/${srcA}`)
  await page.request.delete(`/api/sources/${srcB}`)

  // Switch to srcActive in UI and open 回收站 tab
  await page.reload()
  await page.getByRole('button', { name: '切换资料源' }).click()
  await page.getByRole('menuitemradio', { name: new RegExp(`测试活跃源-${suffix}`) }).click()

  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: /回收站/ }).click()

  // Verify toolbar summary, countdown badge, and 清空回收站 button
  await expect(dialog.locator('.trash-toolbar')).toContainText('超过 30 天自动清理')
  await expect(dialog.locator('.trash-countdown').first()).toContainText(/剩余 \d+ 天自动清理/)
  await expect(dialog.getByRole('button', { name: '清空回收站' })).toBeVisible()

  // Single chapter purge with cancel then confirm
  const ch1Row = dialog.locator('.trash-row').filter({ hasText: `待彻底删除章节1-${suffix}` })
  await expect(ch1Row).toBeVisible()
  await ch1Row.getByRole('button', { name: '彻底删除' }).click()
  let alertDlg = page.getByRole('alertdialog')
  await expect(alertDlg).toContainText('彻底删除章节')
  await alertDlg.getByRole('button', { name: '取消' }).click()
  await expect(ch1Row).toBeVisible()

  await ch1Row.getByRole('button', { name: '彻底删除' }).click()
  alertDlg = page.getByRole('alertdialog')
  await alertDlg.getByRole('button', { name: '彻底删除' }).click()
  await expect(ch1Row).toHaveCount(0)
  await expect(page.locator('.toast-item').first()).toContainText('已彻底删除章节')

  // Single source purge with confirm
  const srcARow = dialog.locator('.trash-row').filter({ hasText: `待彻底删除源A-${suffix}` })
  await expect(srcARow).toBeVisible()
  await srcARow.getByRole('button', { name: '彻底删除' }).click()
  alertDlg = page.getByRole('alertdialog')
  await expect(alertDlg).toContainText('彻底删除资料源')
  await alertDlg.getByRole('button', { name: '彻底删除' }).click()
  await expect(srcARow).toHaveCount(0)
  await expect(page.locator('.toast-item').first()).toContainText('已彻底删除资料源')

  // Other specs may also have archived sources in this shared fixture.
  const sourceCount = await dialog.locator('.trash-row').count() - 1
  expect(sourceCount).toBeGreaterThanOrEqual(1)
  await dialog.getByRole('button', { name: '清空回收站' }).click()
  alertDlg = page.getByRole('alertdialog')
  await expect(alertDlg).toContainText('清空回收站')
  await expect(alertDlg).toContainText(`${sourceCount} 个资料源`)
  await expect(alertDlg).toContainText('1 篇章节')
  await alertDlg.getByRole('button', { name: '清空回收站' }).click()

  await expect(dialog.locator('.trash-toolbar')).toContainText('回收站为空')
  await expect(dialog.getByRole('button', { name: '清空回收站' })).toHaveCount(0)
  await expect(page.locator('.toast-item').first()).toContainText('已清空回收站')

  // Reload to verify permanent deletion persisted
  await page.reload()
  await page.getByRole('button', { name: '资料管理' }).click()
  await dialog.getByRole('tab', { name: /回收站/ }).click()
  await expect(dialog.locator('.trash-row')).toHaveCount(0)
})
