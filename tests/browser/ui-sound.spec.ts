import { test, expect } from '@playwright/test'

test.describe('UI sound settings and muted interaction safety', () => {
  test('desktop: 交互音效 defaults to ON, toggles cleanly, persists, and emits zero console errors', async ({ page }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', err => errors.push(String(err)))

    await page.goto('/')
    await page.getByRole('button', { name: '阅读设置' }).click()
    const dialog = page.getByRole('dialog', { name: '阅读外观设置' })
    await expect(dialog).toBeVisible()

    const soundSwitch = dialog.getByRole('switch', { name: '交互音效' })
    await expect(soundSwitch).toBeVisible()
    await expect(soundSwitch).toBeChecked()

    // Toggle OFF and verify localStorage persistence
    await soundSwitch.click()
    await expect(soundSwitch).not.toBeChecked()
    const storedOff = await page.evaluate(() => localStorage.getItem('learning-library:sound-enabled'))
    expect(storedOff).toBe('0')

    // Reload and verify OFF state persisted
    await page.reload()
    await page.getByRole('button', { name: '阅读设置' }).click()
    const soundSwitchAfterReload = page.getByRole('dialog', { name: '阅读外观设置' }).getByRole('switch', { name: '交互音效' })
    await expect(soundSwitchAfterReload).not.toBeChecked()

    // Toggle ON again and click a theme card
    await soundSwitchAfterReload.click()
    await expect(soundSwitchAfterReload).toBeChecked()
    await page.locator('.theme-cat[data-theme-category="koma"] .theme-cat-header').click()
    await page.getByRole('button', { name: '清透轻漫' }).click()

    expect(errors).toEqual([])
  })

  test('mobile: bottom nav & reading settings sound switch work with zero errors', async ({ page }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    page.on('pageerror', err => errors.push(String(err)))

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')

    const nav = page.locator('nav.mobile-bottom-nav')
    await expect(nav).toBeVisible()
    await nav.getByRole('button', { name: '阅读设置' }).click()

    const dialog = page.getByRole('dialog', { name: '阅读外观设置' })
    await expect(dialog).toBeVisible()
    const soundSwitch = dialog.getByRole('switch', { name: '交互音效' })
    await expect(soundSwitch).toBeChecked()
    await soundSwitch.click()
    await expect(soundSwitch).not.toBeChecked()
    await soundSwitch.click()
    await expect(soundSwitch).toBeChecked()

    expect(errors).toEqual([])
  })
})
