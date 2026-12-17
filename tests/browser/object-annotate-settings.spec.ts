import { expect, test, type Page } from '@playwright/test'

const SAMPLE_HTML = [
  '<p id="p-text">这里是一段用于测试划词标注的普通正文段落。</p>',
  '<figure><img id="obj-img" alt="结构示意图" src="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'120\' height=\'60\'%3E%3Crect width=\'120\' height=\'60\' fill=\'%232a6049\'/%3E%3C/svg%3E"></figure>',
  '<p id="p-inline">行内公式 <span id="obj-inline-math" class="math inline">\\(x^2 + y^2\\)</span> 紧接正文。</p>',
  '<div id="obj-display-math" class="math display">$$E = mc^2$$</div>',
  '<pre id="obj-code"><code class="language-python">def step(x):\n    return x + 1</code></pre>',
].join('')

async function selectFirstParagraphText(page: Page, start: number, end: number) {
  await page.locator('.snapshot p').first().evaluate(
    (el, args) => {
      const range = document.createRange()
      range.setStart(el.firstChild!, args.start)
      range.setEnd(el.firstChild!, args.end)
      const sel = getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    },
    { start, end },
  )
}

test('object-annotate settings default to image-only, apply live, persist, keep existing notes & text selection, and reset cleanly', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const title = `对象批注设置测试-${Date.now()}`
  const created = await page.request.post('/api/library/d2l-zh/chapters', {
    data: { title, body: SAMPLE_HTML },
  })
  expect(created.ok()).toBe(true)
  const chapter = await created.json()
  const chapterId = chapter.id as string

  try {
    await page.goto('/')
    await page.evaluate(() => localStorage.removeItem('learning-library:object-annotate'))
    await page.reload()

    // Select our isolated test chapter
    await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: title, exact: true }).click()

    const imgEl = page.locator('#obj-img')
    const inlineMathEl = page.locator('#obj-inline-math')
    const displayMathEl = page.locator('#obj-display-math')
    const codeEl = page.locator('#obj-code')
    const textP = page.locator('#p-text')

    await expect(imgEl).toBeVisible()
    await expect(inlineMathEl).toBeVisible()
    await expect(displayMathEl).toBeVisible()
    await expect(codeEl).toBeVisible()

    const objectBtn = page.locator('.object-annotate-btn')
    const settingsBtn = page.getByRole('button', { name: '阅读设置' })
    const settingsDialog = page.getByRole('dialog', { name: '阅读外观设置' })
    const masterSwitch = settingsDialog.getByRole('switch', { name: '启用对象批注' })
    const typeGroup = settingsDialog.getByRole('group', { name: '对象批注类型' })
    const imgPill = typeGroup.getByRole('button', { name: '图片', exact: true })
    const formulaPill = typeGroup.getByRole('button', { name: '公式', exact: true })
    const mediaPill = typeGroup.getByRole('button', { name: '音视频', exact: true })

    // 1. Verify default Reading Settings state (enabled=true, image=true, formula=false, media=false)
    await settingsBtn.click()
    await expect(settingsDialog).toBeVisible()
    await expect(masterSwitch).toBeChecked()
    await expect(imgPill).toHaveAttribute('aria-pressed', 'true')
    await expect(formulaPill).toHaveAttribute('aria-pressed', 'false')
    await expect(mediaPill).toHaveAttribute('aria-pressed', 'false')
    await expect(settingsDialog.getByRole('button', { name: '恢复默认设置' })).toBeVisible()
    await settingsBtn.click()
    await expect(settingsDialog).toHaveCount(0)

    // 2. Default behavior: image shows annotate button; inline/display formula and code block do NOT
    await imgEl.hover()
    await expect(objectBtn).toHaveCount(1)

    await textP.hover()
    await page.mouse.move(10, 10)
    await expect(objectBtn).toHaveCount(0)

    await inlineMathEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)

    await displayMathEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)

    await codeEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)

    // 3. Enable "公式" in Reading Settings -> formula hover shows annotate button immediately (no reload)
    await settingsBtn.click()
    await formulaPill.click()
    await expect(formulaPill).toHaveAttribute('aria-pressed', 'true')
    await settingsBtn.click()

    await displayMathEl.hover()
    await expect(objectBtn).toHaveCount(1)

    // Create a sticky note on the display formula so we can verify existing annotations stay visible when disabled
    await objectBtn.click()
    const editor = page.getByRole('region', { name: '原文便利贴' })
    await expect(editor).toBeVisible()
    await page.getByRole('textbox', { name: '便利贴内容' }).fill('质能方程批注')
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor).toHaveCount(0)
    await expect(page.getByRole('button', { name: '展开原文便利贴' })).toHaveCount(1)

    // Code block still does not show object annotate button
    await codeEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)

    // 4. Reload preserves settings
    await page.reload()
    await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: title, exact: true }).click()
    await expect(inlineMathEl).toBeVisible()
    await settingsBtn.click()
    await expect(masterSwitch).toBeChecked()
    await expect(imgPill).toHaveAttribute('aria-pressed', 'true')
    await expect(formulaPill).toHaveAttribute('aria-pressed', 'true')
    await settingsBtn.click()

    await inlineMathEl.hover()
    await expect(objectBtn).toHaveCount(1)

    // 5. Turn off master switch -> neither image nor formula shows annotate button
    await settingsBtn.click()
    await masterSwitch.click()
    await expect(masterSwitch).not.toBeChecked()
    await expect(imgPill).toBeDisabled()
    await expect(formulaPill).toBeDisabled()
    await settingsBtn.click()

    await expect(objectBtn).toHaveCount(0)
    await imgEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)
    await inlineMathEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)

    // Existing formula annotation marker still renders and opens cleanly
    const marker = page.getByRole('button', { name: '展开原文便利贴' })
    await expect(marker).toHaveCount(1)
    await marker.click()
    const sheet = page.getByRole('region', { name: '原文便利贴' })
    await expect(sheet).toBeVisible()
    await expect(sheet).toContainText('质能方程批注')
    await sheet.getByLabel('关闭便利贴').click()
    await expect(sheet).toHaveCount(0)

    // Text selection toolbar still works normally when object annotation is disabled
    await selectFirstParagraphText(page, 0, 6)
    const toolbar = page.getByRole('toolbar', { name: '选区操作' })
    await expect(toolbar).toBeVisible()
    await textP.click()
    await expect(toolbar).toHaveCount(0)

    // 6. Reset to defaults -> enabled=true, image=true, formula=false, media=false
    await settingsBtn.click()
    await settingsDialog.getByRole('button', { name: '恢复默认设置' }).click()
    await expect(masterSwitch).toBeChecked()
    await expect(imgPill).toHaveAttribute('aria-pressed', 'true')
    await expect(formulaPill).toHaveAttribute('aria-pressed', 'false')
    await expect(mediaPill).toHaveAttribute('aria-pressed', 'false')
    await settingsBtn.click()

    await imgEl.hover()
    await expect(objectBtn).toHaveCount(1)

    await page.mouse.move(10, 10)
    await expect(objectBtn).toHaveCount(0)
    await inlineMathEl.hover()
    await page.waitForTimeout(120)
    await expect(objectBtn).toHaveCount(0)
  } finally {
    const leftover = await (await page.request.get('/api/sources/d2l-zh/notes')).json()
    for (const n of leftover) {
      if (n.page_id === chapterId) {
        await page.request.delete(`/api/notes/${encodeURIComponent(n.id)}`)
      }
    }
    await page.request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(chapterId)}`, { data: {} })
    await page.request.delete(`/api/trash/chapters/d2l-zh/${encodeURIComponent(chapterId)}`)
  }
})
