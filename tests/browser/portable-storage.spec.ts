import { test, expect } from '@playwright/test'

test('storage settings: read-only mode badge, integrity check, and safe migration prep', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()

  await dialog.getByRole('tab', { name: /回收站/ }).click()

  // Storage mode badge is visible and read-only data paths are rendered
  const modePill = dialog.getByTestId('storage-mode-pill')
  await expect(modePill).toBeVisible()
  await expect(modePill).toContainText(/模式/)

  // Quick integrity check
  await dialog.getByTestId('storage-integrity-btn').click()
  const integrityFeedback = dialog.getByTestId('storage-integrity-feedback')
  await expect(integrityFeedback).toBeVisible({ timeout: 15000 })
  await expect(integrityFeedback).toContainText(/快速校验/)

  // Deep SHA-256 integrity check
  await dialog.getByTestId('storage-integrity-deep-btn').click()
  await expect(integrityFeedback).toContainText(/深度校验/, { timeout: 15000 })

  // Safe migration prep (WAL checkpoint)
  await dialog.getByTestId('storage-prepare-migrate-btn').click()
  const migrateFeedback = dialog.getByTestId('storage-migrate-feedback')
  await expect(migrateFeedback).toBeVisible({ timeout: 15000 })
  await expect(migrateFeedback).toContainText(/安全落盘|安全拷贝/)
})
