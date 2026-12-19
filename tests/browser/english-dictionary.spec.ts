import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'

const SAMPLE_HTML = [
  '<h2>Transformer Architecture &amp; Optimization</h2>',
  '<p id="p-en">In deep learning, computing the gradient accurately is essential when training modern transformers on large-scale datasets. While running experiments, researchers often study the attention mechanism and applied optimization methods.</p>',
  '<p id="p-zh">这是一段纯中文段落，用于验证选中纯中文文本时不会出现英文查词按钮，且现有高亮与便利贴功能完全不受影响。</p>',
].join('')

async function selectSubstringInParagraph(page: Page, selector: string, target: string) {
  await page.locator(selector).evaluate((el, word) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node: Text | null = null
    let offset = -1
    while (walker.nextNode()) {
      const current = walker.currentNode as Text
      const idx = (current.textContent || '').indexOf(word)
      if (idx !== -1) {
        node = current
        offset = idx
        break
      }
    }
    if (!node || offset === -1) throw new Error(`Text "${word}" not found in ${el.id}`)
    const range = document.createRange()
    range.setStart(node, offset)
    range.setEnd(node, offset + word.length)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  }, target)
}

test('english dictionary card: lookup, lemmatization, US/UK pronunciation, note saving, phrase fallback, settings toggle, and multi-theme adaptation', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  await page.addInitScript(() => {
    const spoken: Array<{ text: string; lang: string }> = []
    ;(window as unknown as Record<string, unknown>).__spokenLog = spoken
    const mockSynth = {
      cancel: () => {},
      getVoices: () => [
        { lang: 'en-US', name: 'Mock US' },
        { lang: 'en-GB', name: 'Mock UK' },
      ],
      speak: (utterance: SpeechSynthesisUtterance) => {
        spoken.push({ text: utterance.text, lang: utterance.lang })
        setTimeout(() => utterance.onend?.(new Event('end') as SpeechSynthesisEvent), 60)
      },
    }
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: mockSynth,
    })
  })

  await page.setViewportSize({ width: 1440, height: 900 })
  const title = `英文查词测试-${Date.now()}`
  const created = await page.request.post('/api/library/d2l-zh/chapters', {
    data: { title, body: SAMPLE_HTML },
  })
  expect(created.ok()).toBe(true)
  const chapter = await created.json()
  const chapterId = chapter.id as string

  try {
    await page.goto('/')
    await page.evaluate(() => {
      localStorage.removeItem('learning-library:dictionary')
      localStorage.setItem('learning-library:theme', 'light')
    })
    await page.reload()

    await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: title, exact: true }).click()
    await expect(page.locator('#p-en')).toBeVisible()

    // 1. Selecting Chinese text does NOT show 查词 button, while highlight tools still work
    await selectSubstringInParagraph(page, '#p-zh', '纯中文段落')
    const toolbar = page.getByRole('toolbar', { name: '选区操作' })
    await expect(toolbar).toBeVisible()
    await expect(toolbar.getByRole('button', { name: '英文查词' })).toHaveCount(0)
    await expect(toolbar.getByRole('button', { name: '写便利贴' })).toBeVisible()

    // 2. Selecting English word 'gradient' shows 查词 button and opens dictionary card
    await selectSubstringInParagraph(page, '#p-en', 'gradient')
    await expect(toolbar).toBeVisible()
    const lookupBtn = toolbar.getByRole('button', { name: '英文查词' })
    await expect(lookupBtn).toBeVisible()
    await lookupBtn.click()

    const card = page.getByRole('dialog', { name: '英文词典卡片' })
    await expect(card).toBeVisible()
    await expect(card.locator('.dict-card-word')).toHaveText('gradient')
    await expect(card).toContainText("/'greidiәnt/")
    await expect(card).toContainText('梯度')
    await expect(card.locator('.dict-pos-pill').first()).toHaveText('n.')
    await expect(card).toContainText('CET6')

    // Verify width is within 300~340px and does not overflow viewport
    const box = await card.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.width).toBeGreaterThanOrEqual(300)
    expect(box!.width).toBeLessThanOrEqual(340)
    expect(box!.x).toBeGreaterThanOrEqual(8)
    expect(box!.x + box!.width).toBeLessThanOrEqual(1440 - 8)

    // 3. Test US & UK pronunciation buttons (falls back cleanly to Web Speech API in offline test env)
    await card.getByRole('button', { name: /美式发音/ }).click()
    await expect.poll(() =>
      page.evaluate(() => ((window as unknown as Record<string, Array<{ text: string; lang: string }>>).__spokenLog || []).length),
    ).toBeGreaterThanOrEqual(1)

    await card.getByRole('button', { name: /英式发音/ }).click()
    await expect.poll(() =>
      page.evaluate(() => ((window as unknown as Record<string, Array<{ text: string; lang: string }>>).__spokenLog || []).length),
    ).toBeGreaterThanOrEqual(2)

    const spokenLog = await page.evaluate(
      () => (window as unknown as Record<string, Array<{ text: string; lang: string }>>).__spokenLog,
    )
    expect(spokenLog.some(item => item.lang === 'en-US' && item.text === 'gradient')).toBe(true)
    expect(spokenLog.some(item => item.lang === 'en-GB' && item.text === 'gradient')).toBe(true)

    // Capture screenshots in 1440x900 when CAPTURE_DICT_SHOTS=1
    const shotDir = process.env.CAPTURE_DICT_SHOTS
    if (shotDir) {
      fs.mkdirSync(shotDir, { recursive: true })
      await page.screenshot({ path: `${shotDir}/light-dict-card.png` })
    }

    // 4. Save to chapter study notes (记入笔记)
    await card.getByRole('button', { name: '记入笔记' }).click()
    await expect(card.getByRole('button', { name: '已记入笔记' })).toBeVisible()
    // Verify note state persisted on backend
    await expect.poll(async () => {
      const res = await page.request.get(`/api/library/d2l-zh/chapters/${encodeURIComponent(chapterId)}/state`)
      const json = await res.json()
      return String(json?.state?.note || '')
    }).toContain('**gradient**')

    // 5. Close with Esc
    await page.keyboard.press('Escape')
    await expect(card).toHaveCount(0)

    // 6. Lemmatization check: 'transformers' -> 原形 transformer
    await selectSubstringInParagraph(page, '#p-en', 'transformers')
    await toolbar.getByRole('button', { name: '英文查词' }).click()
    await expect(card).toBeVisible()
    await expect(card.locator('.dict-card-word')).toHaveText('transformers')
    await expect(card.locator('.dict-card-lemma')).toContainText('原形 transformer')
    await expect(card).toContainText('变压器')

    // 7. Multi-theme adaptation: sepia & dark
    const settingsBtn = page.getByRole('button', { name: '阅读设置' })
    const settingsDialog = page.getByRole('dialog', { name: '阅读外观设置' })

    // Switch to sepia theme
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'sepia'
      localStorage.setItem('learning-library:theme', 'sepia')
    })
    await page.waitForTimeout(120)
    const sepiaBg = await card.evaluate(el => getComputedStyle(el).backgroundColor)
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/sepia-dict-card.png` })
    }

    // Switch to dark theme
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
      localStorage.setItem('learning-library:theme', 'dark')
    })
    await page.waitForTimeout(120)
    const darkBg = await card.evaluate(el => getComputedStyle(el).backgroundColor)
    expect(darkBg).not.toBe(sepiaBg)
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/dark-dict-card.png` })
    }

    // 8. Close by clicking outside
    await page.locator('#p-zh').click()
    await expect(card).toHaveCount(0)

    // 9. Multi-word phrase fallback ('attention mechanism')
    await selectSubstringInParagraph(page, '#p-en', 'attention mechanism')
    await toolbar.getByRole('button', { name: '英文查词' }).click()
    await expect(card).toBeVisible()
    await expect(card.locator('.dict-card-word')).toHaveText('attention mechanism')
    await expect(card).toContainText('短语')
    await expect(card).toContainText('朗读')
    await expect(card.getByRole('button', { name: /美式发音/ })).toBeVisible()
    await expect(card.getByRole('button', { name: /英式发音/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(card).toHaveCount(0)

    // 10. Reading Settings: dictionary switch & preferred accent persistence + toggle off
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'paper'
      localStorage.setItem('learning-library:theme', 'paper')
    })
    await settingsBtn.click()
    await expect(settingsDialog).toBeVisible()
    const dictSwitch = settingsDialog.getByRole('switch', { name: '启用英文查词' })
    const accentGroup = settingsDialog.getByRole('group', { name: '偏好口音' })
    const usPill = accentGroup.getByRole('button', { name: '美音 US' })
    const ukPill = accentGroup.getByRole('button', { name: '英音 UK' })

    await expect(dictSwitch).toBeChecked()
    await expect(usPill).toHaveAttribute('aria-pressed', 'true')
    await expect(ukPill).toHaveAttribute('aria-pressed', 'false')

    if (shotDir) {
      await settingsDialog.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${shotDir}/reading-settings-dict.png` })
    }

    // Switch preferred accent to UK and verify it persists after reload
    await ukPill.click()
    await expect(ukPill).toHaveAttribute('aria-pressed', 'true')
    await settingsBtn.click()

    await page.reload()
    await page.getByRole('navigation', { name: '资料目录' }).getByRole('button', { name: title, exact: true }).click()
    await settingsBtn.click()
    await expect(ukPill).toHaveAttribute('aria-pressed', 'true')

    // Disable English dictionary switch -> 查词 button disappears immediately
    await dictSwitch.click()
    await expect(dictSwitch).not.toBeChecked()
    await expect(ukPill).toBeDisabled()
    await settingsBtn.click()

    await selectSubstringInParagraph(page, '#p-en', 'gradient')
    await expect(toolbar).toBeVisible()
    await expect(toolbar.getByRole('button', { name: '英文查词' })).toHaveCount(0)
    await expect(toolbar.getByRole('button', { name: '写便利贴' })).toBeVisible()

    // Reset appearance restores defaults (enabled=true, accent=us)
    await settingsBtn.click()
    await settingsDialog.getByRole('button', { name: '恢复默认设置' }).click()
    await expect(dictSwitch).toBeChecked()
    await expect(usPill).toHaveAttribute('aria-pressed', 'true')
    await settingsBtn.click()

    expect(pageErrors).toEqual([])
  } finally {
    await page.request.delete(`/api/library/d2l-zh/chapters/${encodeURIComponent(chapterId)}`).catch(() => {})
  }
})
