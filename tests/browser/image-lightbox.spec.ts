import { expect, test } from '@playwright/test'

test('image lightbox: double-click zoom, clamp 50%~400%, wheel/keyboard/pan/reset, Esc & backdrop close, hover annotate intact', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Default page in 动手学深度学习 contains the book cover image
  const coverImg = page.locator('.snapshot img').first()
  await expect(coverImg).toBeVisible()

  // 1. Existing image hover annotate button still works before lightbox
  const objectBtn = page.locator('.object-annotate-btn')
  await coverImg.hover()
  await expect(objectBtn).toHaveCount(1)

  // 2. Double-click image opens lightbox
  await coverImg.dblclick()

  const dialog = page.getByRole('dialog', { name: '图片放大查看' })
  await expect(dialog).toBeVisible()

  const stage = dialog.locator('.image-lightbox-stage')
  const zoomOutBtn = dialog.getByRole('button', { name: '缩小' })
  const zoomInBtn = dialog.getByRole('button', { name: '放大' })
  const scaleBtn = dialog.locator('.image-lightbox-scale-btn')

  await expect(scaleBtn).toHaveText('100%')
  await expect(dialog.locator('.image-lightbox-img')).toBeVisible()
  await expect(dialog.locator('.image-lightbox-caption')).toBeVisible()

  // Body scroll should be locked while lightbox is open
  const lockedOverflow = await page.evaluate(() => document.body.style.overflow)
  expect(lockedOverflow).toBe('hidden')

  // 3. Button zoom in / out
  await zoomInBtn.click()
  await expect(scaleBtn).toHaveText('125%')
  await zoomOutBtn.click()
  await expect(scaleBtn).toHaveText('100%')

  // 4. Wheel zoom in & out
  const stageBox = await stage.boundingBox()
  expect(stageBox).not.toBeNull()
  await page.mouse.move(stageBox!.x + stageBox!.width / 2, stageBox!.y + stageBox!.height / 2)
  await page.mouse.wheel(0, -120)
  const scaleAfterWheelIn = Number(await stage.getAttribute('data-scale'))
  expect(scaleAfterWheelIn).toBeGreaterThan(1.05)

  await page.mouse.wheel(0, 120)
  const scaleAfterWheelOut = Number(await stage.getAttribute('data-scale'))
  expect(scaleAfterWheelOut).toBeLessThan(scaleAfterWheelIn)

  // 5. Keyboard +, -, 0
  await page.keyboard.press('0')
  await expect(scaleBtn).toHaveText('100%')
  await page.keyboard.press('+')
  await expect(scaleBtn).toHaveText('125%')
  await page.keyboard.press('-')
  await expect(scaleBtn).toHaveText('100%')

  // 6. Strict clamp at 50% (min) and disabled zoom-out button
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('-')
  }
  await expect(scaleBtn).toHaveText('50%')
  await expect(zoomOutBtn).toBeDisabled()
  expect(Number(await stage.getAttribute('data-scale'))).toBeCloseTo(0.5, 2)

  // Extra wheel-out should never drop below 50%
  await page.mouse.wheel(0, 240)
  expect(Number(await stage.getAttribute('data-scale'))).toBeGreaterThanOrEqual(0.5)
  await expect(scaleBtn).toHaveText('50%')

  // 7. Strict clamp at 400% (max) and disabled zoom-in button
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('=')
  }
  await expect(scaleBtn).toHaveText('400%')
  await expect(zoomInBtn).toBeDisabled()
  expect(Number(await stage.getAttribute('data-scale'))).toBeCloseTo(4.0, 2)

  // Extra wheel-in should never exceed 400%
  await page.mouse.wheel(0, -240)
  expect(Number(await stage.getAttribute('data-scale'))).toBeLessThanOrEqual(4.0)
  await expect(scaleBtn).toHaveText('400%')

  // 8. Reset to 100%, then double-click media inside lightbox toggles to 200%
  await scaleBtn.click()
  await expect(scaleBtn).toHaveText('100%')
  await page.waitForTimeout(210)
  await stage.dblclick()
  await expect(scaleBtn).toHaveText('200%')
  await page.waitForTimeout(210)

  // 9. Drag pan while zoomed and verify reset returns to 100% centered (0, 0)
  const zoomedBox = await stage.boundingBox()
  expect(zoomedBox).not.toBeNull()
  const cx = zoomedBox!.x + zoomedBox!.width / 2
  const cy = zoomedBox!.y + zoomedBox!.height / 2
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx + 90, cy + 55, { steps: 6 })
  await page.mouse.up()

  const pannedTx = Number(await stage.getAttribute('data-tx'))
  const pannedTy = Number(await stage.getAttribute('data-ty'))
  expect(Math.abs(pannedTx)).toBeGreaterThan(20)
  expect(Math.abs(pannedTy)).toBeGreaterThan(15)

  await scaleBtn.click()
  await expect(scaleBtn).toHaveText('100%')
  expect(Number(await stage.getAttribute('data-tx'))).toBe(0)
  expect(Number(await stage.getAttribute('data-ty'))).toBe(0)

  // 10. Escape closes lightbox and restores body scroll
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const restoredOverflow = await page.evaluate(() => document.body.style.overflow)
  expect(restoredOverflow).not.toBe('hidden')

  // 11. Re-open and close by clicking empty backdrop
  await coverImg.dblclick()
  await expect(dialog).toBeVisible()
  await page.mouse.click(24, 24)
  await expect(dialog).toHaveCount(0)

  // 12. Image hover annotate button still works cleanly after closing lightbox
  await page.mouse.move(10, 10)
  await coverImg.hover()
  await expect(objectBtn).toHaveCount(1)
})

test('image lightbox supports Mermaid SVG diagrams in reader and images inside note preview', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const title = `灯箱图表测试-${Date.now()}`
  const body = [
    '<p>包含 Mermaid 流程图与图片批注的测试章节。</p>',
    '<div class="rich-mermaid" data-mermaid="flowchart LR\n  A[输入] --> B[编码器]\n  B --> C[输出]"><pre class="rich-mermaid-source"><code class="language-mermaid">flowchart LR\n  A[输入] --> B[编码器]\n  B --> C[输出]</code></pre></div>',
  ].join('')

  const created = await page.request.post('/api/library/d2l-zh/chapters', {
    data: { title, body },
  })
  expect(created.ok()).toBe(true)
  const chapter = await created.json()
  const chapterId = chapter.id as string

  try {
    await page.goto('/')
    await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: title, exact: true }).click()

    const mermaidSvg = page.locator('.snapshot .rich-mermaid-canvas svg').first()
    await expect(mermaidSvg).toBeVisible({ timeout: 15000 })

    // Double-click rendered Mermaid SVG opens lightbox with cloned crisp SVG
    await mermaidSvg.dblclick()
    const dialog = page.getByRole('dialog', { name: '图片放大查看' })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.image-lightbox-svg-card svg')).toBeVisible()
    await page.keyboard.press('+')
    await expect(dialog.locator('.image-lightbox-scale-btn')).toHaveText('125%')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)

    // Double-click image inside NoteBody preview also opens lightbox
    const noteBox = page.getByRole('textbox', { name: '我的学习笔记' })
    await noteBox.fill('![笔记示意图](data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22240%22%20height%3D%22140%22%3E%3Crect%20width%3D%22240%22%20height%3D%22140%22%20fill%3D%22%233a6650%22/%3E%3C/svg%3E)')
    const panel = page.locator('#companion-panel')
    await expect(panel.locator('.note-preview-box')).toHaveCount(0)
    await panel.getByRole('button', { name: '预览', exact: true }).click()
    await expect(noteBox).toHaveCount(0)
    const noteImg = page.locator('.note-content img').first()
    await expect(noteImg).toBeVisible()
    await noteImg.dblclick()
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.image-lightbox-caption')).toContainText('笔记示意图')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await panel.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(noteBox).toHaveValue(/笔记示意图/)
    await expect(panel.locator('.note-preview-box')).toHaveCount(0)
  } finally {
    await page.request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(chapterId)}`, { data: {} })
    await page.request.delete(`/api/trash/chapters/d2l-zh/${encodeURIComponent(chapterId)}`)
  }
})
