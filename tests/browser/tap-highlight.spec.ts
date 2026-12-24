import { test, expect } from '@playwright/test'

for (const mobile of [true, false]) {
  test.describe(mobile ? 'Android touch' : 'desktop mouse', () => {
    test.use({ isMobile: mobile, hasTouch: mobile, viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 } })

    test('press feedback preserves selection and keyboard focus', async ({ page }) => {
      await page.route('**/api/library/d2l-zh/chapters', route => route.fulfill({ json: {
        pages: [{ id: 'page', sourceId: 'd2l-zh', title: '选区检查', localPath: 'page.html', order: 0 }], trash: [],
      } }))
      await page.goto('/')
      const button = page.locator('.chapter-pill-btn.is-bookmark')
      await expect(button).toBeVisible()
      await expect(button).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)')
      await expect(button).toHaveCSS('user-select', 'none')
      await expect(page.locator('.snapshot p').first()).not.toHaveCSS('user-select', 'none')
      const box = (await button.boundingBox())!
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      const session = await page.context().newCDPSession(page)
      if (mobile) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      } else {
        await page.mouse.move(x, y)
        await page.mouse.down()
      }
      await expect(button).toHaveCSS('filter', /brightness/)
      if (mobile) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
        await expect(button).toHaveCSS('filter', 'none')
        await button.tap()
      } else {
        await page.mouse.up()
      }
      await expect(button).toHaveCSS('filter', 'none')
      expect(await button.evaluate(b => b.matches(':focus-visible'))).toBe(false)
      await button.focus()
      await page.keyboard.press('Tab')
      await page.keyboard.press('Shift+Tab')
      await expect(button).toBeFocused()
      await expect(button).toHaveCSS('outline-style', 'solid')

      if (mobile) {
        // Touching a child with a non-interactive role inside a button must still press the button,
        // and touching a non-interactive role container must not receive data-touch-pressed.
        const pressedTag = await button.evaluate(btn => {
          const child = document.createElement('span')
          child.setAttribute('role', 'status')
          child.textContent = 's'
          btn.appendChild(child)
          child.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerType: 'touch' }))
          const ok = btn.hasAttribute('data-touch-pressed') && !child.hasAttribute('data-touch-pressed')
          child.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, pointerType: 'touch' }))
          child.remove()
          return ok
        })
        expect(pressedTag).toBe(true)
      }
    })
  })
}
