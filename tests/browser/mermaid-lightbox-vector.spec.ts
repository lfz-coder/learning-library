import { expect, test } from '@playwright/test'

test('Mermaid lightbox uses two-stage hybrid vector scaling without residual CSS scale()', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })

  const title = `Mermaid矢量缩放验收-${Date.now()}`
  const mermaidCode = [
    'flowchart LR',
    '  A["输入张量 X (B, L, D)"] --> B["Multi-Head Attention"]',
    '  B --> C["残差连接 + LayerNorm"]',
    '  C --> D["前馈网络 FFN"]',
    '  D --> E["输出表征 Y"]',
  ].join('\n')
  const body = [
    '<p>用于验证 Mermaid 灯箱两阶段混合矢量缩放的测试章节。</p>',
    `<div class="rich-mermaid" data-mermaid="${mermaidCode.replace(/"/g, '&quot;')}"><pre class="rich-mermaid-source"><code class="language-mermaid">${mermaidCode}</code></pre></div>`,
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

    // 1. Open lightbox by double-clicking Mermaid SVG
    await mermaidSvg.dblclick()
    const dialog = page.getByRole('dialog', { name: '图片放大查看' })
    await expect(dialog).toBeVisible()

    const stage = dialog.locator('.image-lightbox-stage')
    const clonedSvg = dialog.locator('.lightbox-cloned-svg')
    const zoomInBtn = dialog.getByRole('button', { name: '放大' })
    const scaleBtn = dialog.locator('.image-lightbox-scale-btn')

    await expect(clonedSvg).toBeVisible()
    await expect(scaleBtn).toHaveText('100%')

    // Wait for open transition to settle
    await page.waitForTimeout(220)

    const initialBox = await clonedSvg.boundingBox()
    expect(initialBox).not.toBeNull()
    const initialW = initialBox!.width
    expect(initialW).toBeGreaterThan(100)

    const initialTransform = await stage.evaluate(el => (el as HTMLElement).style.transform)
    expect(initialTransform).not.toContain('scale(')

    // 2. Zoom to 200% via + button and wait for commit
    for (let i = 0; i < 4; i++) {
      await zoomInBtn.click()
    }
    await expect(scaleBtn).toHaveText('200%')

    await expect
      .poll(async () => stage.evaluate(el => (el as HTMLElement).style.transform), { timeout: 2000 })
      .not.toContain('scale(')

    const box200 = await clonedSvg.boundingBox()
    expect(box200).not.toBeNull()
    expect(box200!.width / initialW).toBeGreaterThan(1.94)
    expect(box200!.width / initialW).toBeLessThan(2.06)

    // 3. Zoom to 300% via + button and wait for commit
    for (let i = 0; i < 4; i++) {
      await zoomInBtn.click()
    }
    await expect(scaleBtn).toHaveText('300%')

    await expect
      .poll(async () => stage.evaluate(el => (el as HTMLElement).style.transform), { timeout: 2000 })
      .not.toContain('scale(')

    const box300 = await clonedSvg.boundingBox()
    expect(box300).not.toBeNull()
    expect(box300!.width / initialW).toBeGreaterThan(2.92)
    expect(box300!.width / initialW).toBeLessThan(3.08)

    // 4. Drag pan at 300% keeps pure translate3d without scale()
    const vp = page.viewportSize()!
    await page.mouse.move(vp.width / 2, vp.height / 2)
    await page.mouse.down()
    await page.mouse.move(vp.width / 2 + 85, vp.height / 2 + 45, { steps: 6 })
    await page.mouse.up()

    const pannedTx = Number(await stage.getAttribute('data-tx'))
    const pannedTy = Number(await stage.getAttribute('data-ty'))
    expect(Math.abs(pannedTx)).toBeGreaterThan(20)
    expect(Math.abs(pannedTy)).toBeGreaterThan(15)
    const panTransform = await stage.evaluate(el => (el as HTMLElement).style.transform)
    expect(panTransform).not.toContain('scale(')

    // 5. Wheel zoom debounces and commits crisp vector size
    await page.mouse.move(vp.width / 2, vp.height / 2)
    await page.mouse.wheel(0, 140)
    const wheelScale = Number(await stage.getAttribute('data-scale'))
    expect(wheelScale).toBeLessThan(3.0)
    expect(wheelScale).toBeGreaterThan(1.5)

    await expect
      .poll(async () => stage.evaluate(el => (el as HTMLElement).style.transform), { timeout: 2000 })
      .not.toContain('scale(')

    const boxAfterWheel = await clonedSvg.boundingBox()
    expect(boxAfterWheel).not.toBeNull()
    const expectedWheelRatio = wheelScale
    expect(boxAfterWheel!.width / initialW).toBeGreaterThan(expectedWheelRatio - 0.08)
    expect(boxAfterWheel!.width / initialW).toBeLessThan(expectedWheelRatio + 0.08)

    // 6. Press 0 to reset to 100% and verify commit restores initial width
    await page.keyboard.press('0')
    await expect(scaleBtn).toHaveText('100%')

    await expect
      .poll(async () => stage.evaluate(el => (el as HTMLElement).style.transform), { timeout: 2000 })
      .not.toContain('scale(')

    expect(Number(await stage.getAttribute('data-tx'))).toBe(0)
    expect(Number(await stage.getAttribute('data-ty'))).toBe(0)

    const boxReset = await clonedSvg.boundingBox()
    expect(boxReset).not.toBeNull()
    expect(boxReset!.width / initialW).toBeGreaterThan(0.95)
    expect(boxReset!.width / initialW).toBeLessThan(1.05)

    // 7. Close cleanly with Escape
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  } finally {
    await page.request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(chapterId)}`, { data: {} })
    await page.request.delete(`/api/trash/chapters/d2l-zh/${encodeURIComponent(chapterId)}`)
  }
})
