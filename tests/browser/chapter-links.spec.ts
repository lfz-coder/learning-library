import { expect, test, type Page } from '@playwright/test'

const filler = '<p>章节正文</p>'.repeat(35)
const picture = '<img alt="从个人中心打开设置" src="/settings.svg">'
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="350"></svg>'

async function book(page: Page, hash: string, slow = false) {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/settings.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: svg }))
  await page.route('**/slow.svg', async route => {
    await gate
    await route.fulfill({ contentType: 'image/svg+xml', body: svg })
  })
  // Both chapters reuse the same picture and generated outline ID.
  await page.route('**/content/d2l-zh/page.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<h2>8.1</h2><a href="second.html${hash}">3.1 设置图②</a>
      <h2>复用图</h2>${filler}<h3>本章截图</h3>${picture}${filler}`,
  }))
  await page.route('**/content/d2l-zh/second.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<h2>3.1</h2><a href="#设置">本页定位</a><h2>练习</h2>
      ${slow ? '<img src="/slow.svg">' : ''}${filler}<h4>从个人中心打开设置</h4>
      ${picture.replace('<img', '<img id="设置"')}<a href="page.html">返回</a>${filler}`,
  }))
  await page.goto('/')
  await page.locator('.snapshot a', { hasText: '3.1 设置图②' }).click()
  await expect(page.locator('.snapshot h2').first()).toHaveText('3.1')
  return release
}

async function offset(page: Page, selector: string) {
  return page.locator('.snapshot ' + selector).evaluate(el =>
    el.getBoundingClientRect().top - el.closest('.center-stage')!.getBoundingClientRect().top)
}

test('cross-chapter outline points to the destination copy', async ({ page }) => {
  await book(page, '#toc-sec-3')
  await expect.poll(() => offset(page, 'h4#toc-sec-3')).toBeCloseTo(24, -1)
  await expect(page.locator('.snapshot img')).toBeInViewport()
})

for (const cancel of [false, true]) {
  test(`delayed image above a linked screenshot, user scroll = ${cancel}`, async ({ page }) => {
    const release = await book(page, '#设置', true)
    await page.addStyleTag({ content: '.center-stage { overflow-anchor: none }' })
    await expect.poll(() => offset(page, 'img#设置')).toBeCloseTo(24, -1)
    if (cancel) {
      await page.mouse.move(620, 400)
      await page.mouse.wheel(0, 600)
      await expect.poll(() => offset(page, 'img#设置')).toBeLessThan(-500)
    }
    release()
    await expect.poll(() => page.locator('img[src="/slow.svg"]').evaluate((el: HTMLImageElement) => el.naturalHeight)).toBe(350)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    if (cancel) expect(await offset(page, 'img#设置')).toBeLessThan(-100)
    else expect(await offset(page, 'img#设置')).toBeCloseTo(24, -1)
  })
}

for (const hash of ['', '#missing']) {
  test(`chapter opening and in-page link after second.html${hash}`, async ({ page }) => {
    await book(page, hash)
    await expect(page.locator('.snapshot h2').first()).toBeInViewport()
    await page.getByRole('link', { name: '本页定位' }).click()
    await expect.poll(() => offset(page, 'img#设置')).toBeCloseTo(24, -1)
    await page.evaluate(() => localStorage.setItem('learning-library:reading-positions', JSON.stringify({
      'd2l-zh/page': { scrollRatio: 0.8, updatedAt: Date.now() },
    })))
    await page.getByRole('link', { name: '返回', exact: true }).click()
    await expect(page.locator('.snapshot h2').first()).toHaveText('8.1')
    await expect(page.locator('.snapshot h2').first()).toBeInViewport()
  })
}

test('switching chapters cancels pending image corrections', async ({ page }) => {
  const release = await book(page, '#设置', true)
  await expect(page.locator('.snapshot img#设置')).toBeInViewport()
  await page.getByRole('link', { name: '返回', exact: true }).click()
  await expect(page.locator('.snapshot h2').first()).toHaveText('8.1')
  release()
  await expect(page.locator('.snapshot h2').first()).toBeInViewport()
})

test('Markdown editor saves explicit heading and image anchors', async ({ page }) => {
  await page.route('**/settings.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: svg }))
  await page.goto('/')
  const add = page.locator('.rail-search-row').getByRole('button', { name: '新增章节' })
  await add.click()
  if (await add.getAttribute('aria-haspopup') === 'menu') {
    await page.getByRole('menuitem', { name: /新建空白章节/ }).click()
  }
  await page.getByLabel('章节标题').fill('锚点检查')
  const prose = '正文\n\n'.repeat(30)
  await page.getByLabel('章节正文', { exact: true }).fill(
    `[查看截图](#图-2)\n\n${prose}#### 设置 {#settings}\n\n![截图](/settings.svg){#图-2}\n\n${prose}`,
  )
  await page.getByRole('button', { name: '保存章节' }).click()
  await expect(page.locator('.snapshot h4#settings')).toHaveText('设置')
  await page.getByRole('link', { name: '查看截图' }).click()
  await expect.poll(() => offset(page, 'img#图-2')).toBeCloseTo(24, -1)
})
