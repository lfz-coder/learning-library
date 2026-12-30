import { test, expect } from '@playwright/test'

test('auto-backup card: toggle, manual snapshot, delete note, Time Machine restore & FTS5 search', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Seed a unique note on the isolated fixture chapter (d2l-zh / page)
  const noteId = 'e2e-tm-note-1'
  const uniqueContent = '时光机E2E验证专用独一无二便利贴内容'
  const createRes = await request.post('/api/notes', {
    data: {
      note: {
        id: noteId,
        source_id: 'd2l-zh',
        page_id: 'page',
        page_title: '选区检查',
        quote: '一段选文',
        content: uniqueContent,
        color: 'sage',
      },
    },
  })
  expect(createRes.status()).toBe(201)

  // Open Library Manager -> Trash & Storage tab
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: /回收站/ }).click()

  // 1. AutoBackupCard is visible with health dot, switch, dir row, and Time Machine button
  const card = dialog.getByTestId('auto-backup-card')
  await expect(card).toBeVisible()
  const dot = card.getByTestId('auto-backup-health-dot')
  await expect(dot).toBeVisible()

  // 2. Toggle switch OFF -> disabled dot, then toggle back ON
  const toggle = card.getByTestId('auto-backup-switch')
  await expect(toggle).toHaveAttribute('data-state', 'checked')
  await toggle.click()
  await expect(toggle).toHaveAttribute('data-state', 'unchecked')
  await expect(dot).toHaveAttribute('data-tone', 'disabled')
  await toggle.click()
  await expect(toggle).toHaveAttribute('data-state', 'checked')

  // 3. Trigger manual hot snapshot
  await card.getByTestId('auto-backup-run-now-btn').click()
  await expect(card.getByTestId('auto-backup-status-text')).toContainText(/已保护/, { timeout: 10000 })

  // 4. Delete the note and verify it's gone
  const delRes = await request.delete(`/api/notes/${noteId}`)
  expect(delRes.status()).toBe(204)
  const notesAfterDelete = await (await request.get('/api/notes?sourceId=d2l-zh&pageId=page')).json()
  expect(notesAfterDelete.some((n: { id: string }) => n.id === noteId)).toBe(false)

  // 5. Open Time Machine dialog, restore from the manual snapshot
  await card.getByTestId('open-time-machine-btn').click()
  const tmDialog = page.getByTestId('time-machine-dialog')
  await expect(tmDialog).toBeVisible()

  const firstItem = tmDialog.getByTestId('tm-snapshot-item').first()
  await expect(firstItem).toBeVisible()
  await firstItem.getByTestId('tm-restore-btn').click()

  // Confirm secondary confirmation modal
  const confirmBtn = page.getByRole('button', { name: '确认恢复' })
  await expect(confirmBtn).toBeVisible()
  await confirmBtn.click()

  // Time Machine closes after restore completes
  await expect(tmDialog).toBeHidden({ timeout: 15000 })

  // 6. Verify note is restored AND pre-restore snapshot exists
  const notesRestored = await (await request.get('/api/notes?sourceId=d2l-zh&pageId=page')).json()
  expect(notesRestored.some((n: { id: string; content: string }) => n.id === noteId && n.content === uniqueContent)).toBe(true)

  const snapsAfter = await (await request.get('/api/auto-backup/snapshots')).json()
  expect(snapsAfter.items.some((s: { tier: string }) => s.tier === 'pre-restore')).toBe(true)

  // 7. Wait for background FTS5 rebuild and verify search immediately finds the restored note
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/search?q=${encodeURIComponent(uniqueContent)}`)
        if (!res.ok()) return false
        const data = await res.json()
        return Array.isArray(data.items) && data.items.some((it: { itemId: string }) => it.itemId === noteId)
      },
      { timeout: 15000, intervals: [200, 400, 800] },
    )
    .toBe(true)

  // 8. Phase 2: Cold media incremental mirror panel (toggle switch + manual sync)
  const mirrorPanel = card.getByTestId('media-mirror-panel')
  await expect(mirrorPanel).toBeVisible()
  const mirrorSwitch = mirrorPanel.getByTestId('media-mirror-switch')
  await expect(mirrorSwitch).toHaveAttribute('data-state', 'unchecked')
  await mirrorSwitch.click()
  await expect(mirrorSwitch).toHaveAttribute('data-state', 'checked')
  await mirrorPanel.getByTestId('media-mirror-run-btn').click()
  await expect(mirrorPanel.getByTestId('media-mirror-summary')).toContainText(/新增|0 变更/, { timeout: 10000 })
})
