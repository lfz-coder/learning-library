import { expect, test } from '@playwright/test'

for (const width of [1280, 375]) {
  test(`numbered equation previews at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 })
    await page.goto('/')
    const equations = [
      ['3.5.5', String.raw`P\left(\max_{j=1,\ldots,k} |\epsilon_{\mathcal{D}}(f_j) - \epsilon(f_j)| \geq t\right) \leq 2k\exp\left(-2nt^2\right).`, 'exp'],
      ['3.5.6', String.raw`|\epsilon_{\mathcal{S}}(f) - \epsilon(f)| \leq \sqrt{\frac{\log(2|\mathcal{F}|/\delta)}{2n}} \quad \textrm{for every } f \in \mathcal{F}.`, 'for every'],
      ['1', 'x=1', 'x=1'],
    ]
    for (const [id, formula, expected] of equations) {
      await page.locator('#first').evaluate((el, { id, formula }) => {
        el.innerHTML = `<a href="#eq-test">式 ${id}</a><span id="eq-test"><span class="math display"></span></span>`
        el.querySelector('.math')!.textContent = String.raw`\[${formula}\tag{${id}}\]`
      }, { id, formula })
      await page.locator('#first a').hover()
      const card = page.locator('.link-preview-card')
      const tag = card.locator('.katex-tag')
      await expect(tag).toHaveText(`(${id})`)
      await page.evaluate(() => document.fonts.ready.then(() => true))
      await expect(card.locator('.katex-html')).toContainText(expected)
      const last = (await card.locator('.katex-base').last().boundingBox())!
      const number = (await tag.boundingBox())!
      const bounds = (await card.boundingBox())!
      expect(last.x + last.width).toBeLessThanOrEqual(bounds.x + bounds.width)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
      expect(number.x + number.width).toBeLessThanOrEqual(bounds.x + bounds.width)
      if (id !== '1') {
        await card.screenshot({ path: testInfo.outputPath(id + '-' + width + '.png') })
        expect(number.y).toBeGreaterThanOrEqual(last.y + last.height)
      } else {
        expect(number.x).toBeGreaterThan(last.x + last.width)
        expect(number.y).toBeLessThan(last.y + last.height)
      }
      await page.mouse.move(0, 0)
      await expect(card).toBeHidden()
    }
  })
}
