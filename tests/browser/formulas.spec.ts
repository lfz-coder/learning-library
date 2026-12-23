import { test, expect, type Page } from '@playwright/test'

async function openNewChapterEditor(page: Page) {
  const btn = page.locator('.rail-search-row').getByRole('button', { name: '新增章节' })
  await btn.click()
  if ((await btn.getAttribute('aria-haspopup')) === 'menu') {
    await page.getByRole('menuitem', { name: /新建空白章节/ }).click()
  }
}

test('formula palette inserts at the caret, markdown preserves LaTeX underscores, and theme/size preferences persist', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.tree-title').first()).toBeVisible()
  const initialCount = await page.locator('.tree-title').count()
  await openNewChapterEditor(page)
  await page.getByLabel('章节标题').fill('公式草稿')
  const body = page.getByLabel('章节正文', { exact: true })
  await body.click()
  await page.keyboard.type('## 小节\n左边右边 $x_i + y_j$ 与 $\\sigma/\\sqrt{n}$')
  // Move caret between 左边 and 右边 (34 chars from end)
  for (let i = 0; i < 34; i++) await page.keyboard.press('ArrowLeft')
  await body.press('Control+m')

  const panel = page.locator('.formula-panel')
  await panel.getByLabel('LaTeX 公式').fill('\\frac{')
  await expect(panel.getByRole('button', { name: '插入到光标处' })).toBeDisabled()
  await panel.getByRole('button', { name: '分数', exact: true }).click()
  await expect(panel.locator('.formula-preview .katex')).toBeVisible()
  await panel.getByRole('combobox', { name: '公式样式' }).click()
  await page.getByRole('option', { name: '独立成行', exact: true }).click()
  await panel.getByRole('combobox', { name: '快捷键' }).click()
  await page.getByRole('option', { name: 'Alt+M', exact: true }).click()
  await panel.getByRole('button', { name: '插入到光标处' }).click()
  await expect(body).toContainText('左边\\[\\frac{a}{b}\\]右边')

  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await body.press('Alt+m')
  await expect(panel.getByLabel('LaTeX 公式')).toHaveValue('\\frac{a}{b}')
  await panel.getByLabel('LaTeX 公式').fill('\\frac{1}{2}')
  await panel.getByRole('button', { name: '替换公式' }).click()
  await expect(body).toContainText('左边\\[\\frac{1}{2}\\]右边')

  await page.getByRole('button', { name: '保存章节' }).click()
  await expect(page.locator('.snapshot .katex-display')).toBeVisible()
  // Underscores inside inline LaTeX ($x_i + y_j$) must not be turned into <em> tags
  await expect(page.locator('.snapshot em')).toHaveCount(0)
  await expect(page.locator('.snapshot h2')).toHaveText('小节')
  // KaTeX radical SVG (\sqrt{n}) must preserve its inherited height instead of collapsing to 0
  const sqrtSvgBox = await page.locator('.snapshot .katex .sqrt svg').first().boundingBox()
  expect(sqrtSvgBox?.height ?? 0).toBeGreaterThan(8)

  await page.reload()
  await page.getByRole('button', { name: '公式草稿', exact: true }).click()
  await expect(page.locator('.snapshot .katex-display')).toBeVisible()

  await page.getByRole('tab', { name: '笔记' }).click()
  const note = page.getByPlaceholder('记录自己的理解、疑问和行动')
  await note.fill('我的笔记')
  await note.press('Alt+m')
  await panel.getByRole('button', { name: '根号', exact: true }).click()
  await panel.getByRole('button', { name: '插入到光标处' }).click()
  await page.locator('#companion-panel').getByRole('button', { name: '预览', exact: true }).click()
  await expect(page.locator('.companion-rail .note-content .katex')).toBeVisible()

  // Theme & Font size persistence
  await page.getByRole('button', { name: '阅读设置' }).click()
  await page.getByRole('button', { name: '深色', exact: true }).click()
  await page.getByRole('combobox', { name: '正文字号' }).click()
  await page.getByRole('option', { name: '大', exact: true }).click()
  await page.reload()
  await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('.reading-app')).toHaveAttribute('data-size', '大')

  await page.locator('.tree-row').filter({ hasText: '公式草稿' }).hover()
  await page.getByRole('button', { name: '删除「公式草稿」' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '移入回收站' }).click()
  await expect(page.locator('.tree-title')).toHaveCount(initialCount)
  await expect(page.locator('.tree-title').filter({ hasText: '公式草稿' })).toHaveCount(0)
})

test('rich chapter editor inserts LaTeX and preserves surrounding document markup', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '下一节', exact: true }).click()
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  const field = page.getByRole('textbox', { name: '章节正文', exact: true })
  await field.focus()
  await field.press('End')
  await field.press('Control+m')
  const panel = page.locator('.formula-panel')
  await panel.getByRole('button', { name: '求和', exact: true }).click()
  await panel.getByRole('button', { name: '插入到光标处' }).click()
  await page.getByRole('button', { name: '保存章节', exact: true }).click()
  await expect(page.locator('.snapshot h2')).toContainText('目标正文')
  await expect(page.locator('.snapshot .katex')).toBeVisible()
})

test('an imported formula can be replaced and the HTML source editor round-trips comparison signs', async ({ page }) => {
  await page.goto('/')
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  const field = page.getByRole('textbox', { name: '章节正文', exact: true })
  const atom = field.locator('.math.rich-math-atom')
  await expect(atom.locator('.katex')).toBeVisible()
  await atom.click()
  const panel = page.locator('.formula-panel')
  await expect(panel.getByLabel('LaTeX 公式')).toHaveValue('x^2')
  await panel.getByLabel('LaTeX 公式').fill('x^3')
  await panel.getByRole('button', { name: '替换公式' }).click()
  await expect(atom.locator('.katex')).toBeVisible()
  await expect(atom).toHaveAttribute('data-tex', 'x^3')
  await page.getByRole('button', { name: '编辑 HTML 源码' }).click()
  const html = page.getByLabel('章节正文（HTML）')
  await expect(html).not.toHaveValue(/katex|rich-math-atom/)
  await html.focus()
  await html.evaluate((el: HTMLTextAreaElement) => {
    const i = el.value.indexOf('x^3') + 1
    el.setSelectionRange(i, i)
  })
  await html.press('Control+m')
  await panel.getByLabel('LaTeX 公式').fill('x < y')
  await panel.getByRole('button', { name: '替换公式' }).click()
  await expect(html).toHaveValue(/x &lt; y/)
  await page.getByRole('button', { name: '保存章节' }).click()
  await expect(page.locator('#mixed annotation')).toHaveText('x < y')
  await expect(page.locator('#mixed img')).toBeVisible()
})

test('smart editor auto-pairs $, upgrades $$, completes \\LaTeX with live preview, and supports /slash commands', async ({ page }) => {
  await page.goto('/')
  await openNewChapterEditor(page)
  const body = page.getByLabel('章节正文', { exact: true })
  await body.click()

  // 1. Slash command `/` + ArrowDown -> selects /h3 ("### ") in CodeMirror 6 autocomplete
  const cmPopup = page.locator('.cm-tooltip-autocomplete')
  await page.keyboard.type('/')
  await expect(cmPopup).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(body).toContainText('### ')
  await page.keyboard.type('自动补全\n')

  // 2. Typing `$` auto-pairs `$$` with caret in the middle, then `\fr` opens LaTeX autocomplete
  await page.keyboard.type('$')
  await expect(body).toContainText('$$')
  await page.keyboard.type('\\fr')
  await expect(cmPopup).toBeVisible()
  await expect(cmPopup).toContainText('\\frac')
  await page.keyboard.press('Enter')
  await expect(body).toContainText('$\\frac{}{}$')

  // 3. Typing inside \frac{}{} shows live KaTeX preview pill
  await page.keyboard.type('1')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.type('2')
  await expect(page.getByLabel('实时公式预览').locator('.katex')).toBeVisible()

  // 4. Typing `$$` on a new line upgrades to display math block + Chinese keyword matching
  await page.keyboard.press('End')
  await page.keyboard.type('\n$$')
  await page.keyboard.type('梯度')
  await expect(cmPopup).toBeVisible()
  await expect(cmPopup).toContainText('\\nabla')
  await page.keyboard.press('Enter')
  await expect(body).toContainText('\\nabla ')

  // 5. Open Command Dictionary, add custom command \ce, and insert it into CodeMirror
  await page.getByRole('button', { name: '命令字典' }).first().click()
  const dict = page.getByRole('dialog', { name: '公式与命令字典' })
  await expect(dict).toBeVisible()
  await dict.getByRole('button', { name: '添加自定义命令' }).click()
  await dict.getByPlaceholder('\\ce').fill('\\ce')
  await dict.getByPlaceholder('例如：交叉熵损失').fill('交叉熵损失')
  await dict.getByPlaceholder('-\\sum_i y_i \\log \\hat{y}_i').fill('-\\sum_i y_i \\log \\hat{y}_i')
  await dict.getByRole('button', { name: '保存到字典' }).click()
  const customCard = dict.locator('.dict-card').filter({ hasText: '交叉熵损失' })
  // Regression guard: English dictionary popover `.dict-card` must not override Command Dictionary grid cards to position: fixed
  await expect(customCard).toHaveCSS('position', 'relative')
  await customCard.click()
  await expect(dict).not.toBeVisible()
  await expect(body).toContainText('-\\sum_i y_i \\log \\hat{y}_i')
})

test('multiline pasted Markdown math renders after blur and keeps following text and code literal', async ({ page }) => {
  await page.goto('/')
  await openNewChapterEditor(page)
  const body = page.getByLabel('章节正文', { exact: true })
  const source = [
    String.raw`多行公式：\(\mathrm{SE}(\epsilon_{\mathcal D}(f))`,
    String.raw`=\sqrt{2\log(2/\delta)}`,
    String.raw`\le 1\) 后续中文正文`,
    '',
    String.raw`\[`, 'a + b', '= c', String.raw`\]`, '',
    '$$', 'x^2', '+ y^2', '$$', '',
    '```', '\\(not math\\\\', '\\)' , '```',
  ].join('\n')
  await body.fill(source)
  await body.press('Tab')
  await page.getByRole('button', { name: '实时预览' }).click()
  const preview = page.getByLabel('Markdown 预览')
  await expect(preview.locator('.katex-display')).toHaveCount(3)
  await expect(preview).toContainText('后续中文正文')
  await expect(preview.locator('pre code')).toContainText(String.raw`\(not math\\`)
  await expect(preview.locator('.katex')).toHaveCount(3)
})

test('inline code with math delimiters stays literal while multiline math renders', async ({ page }) => {
  await page.goto('/')
  await openNewChapterEditor(page)
  const body = page.getByLabel('章节正文', { exact: true })
  const source = [
    '行内命令：`echo $a + $b`、环境变量 `$HOME` 和 `$PATH`、字面量 `\\(x\\)`。',
    '',
    String.raw`真正的多行公式：\(a + b`,
    String.raw`= c\)`,
  ].join('\n')
  await body.fill(source)
  await body.press('Tab')
  await page.getByRole('button', { name: '实时预览' }).click()
  const preview = page.getByLabel('Markdown 预览')
  await expect(preview.locator('.katex-display')).toHaveCount(1)
  await expect(preview.locator('.katex')).toHaveCount(1)
  await expect(preview.locator('p code')).toHaveText([
    'echo $a + $b',
    '$HOME',
    '$PATH',
    String.raw`\(x\)`,
  ])
})

test('long display math stays intact in a narrow reading pane and scrolls locally', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.getByRole('button', { name: '章节目录' }).click()
  await openNewChapterEditor(page)
  await page.getByLabel('章节标题').fill('长公式显示')
  const body = page.getByLabel('章节正文', { exact: true })
  const formula = String.raw`$$\mathrm{SE}(\epsilon_{\mathcal D}(f)) = \sqrt{2\log(2/\delta)} \le \sqrt{2\log(2/\delta)} = \frac{\sum_{i=1}^{n} \left(x_i - \bar{x}\right)^2}{\sqrt{n}} \le \sqrt{\frac{2\log(2/\delta)}{n}}$$`
  await body.fill(`${formula}\n\n公式右侧之后的正文仍然可见。`)
  await body.press('Tab')
  await page.getByRole('button', { name: '实时预览' }).click()

  const preview = page.getByLabel('Markdown 预览')
  const display = preview.locator('.katex-display').first()
  await expect(display).toBeVisible()
  await expect(preview).toContainText('公式右侧之后的正文仍然可见。')
  const metrics = await display.evaluate((element) => {
    const style = getComputedStyle(element)
    let ancestor: HTMLElement | null = element.parentElement
    let hiddenAncestor = false
    while (ancestor) {
      const overflow = getComputedStyle(ancestor).overflow
      if (overflow === 'hidden' || overflow === 'clip') hiddenAncestor = true
      ancestor = ancestor.parentElement
    }
    return {
      scrollable: element.scrollWidth > element.clientWidth,
      overflowX: style.overflowX,
      hiddenAncestor,
      innerWidth: element.querySelector('.katex')?.getBoundingClientRect().width ?? 0,
    }
  })
  expect(metrics.overflowX).toBe('auto')
  expect(metrics.hiddenAncestor).toBeFalsy()
  expect(metrics.scrollable).toBeTruthy()

  const createResponsePromise = page.waitForResponse(
    res => res.request().method() === 'POST' && /\/api\/library\/[^/]+\/chapters$/.test(new URL(res.url()).pathname),
  )
  await page.getByRole('button', { name: '保存章节' }).click()
  const createResponse = await createResponsePromise
  const createPath = new URL(createResponse.url()).pathname
  const createdBody = await createResponse.json() as { id?: string }
  const createdUrl = createdBody.id ? `${createPath}/${encodeURIComponent(createdBody.id)}` : null

  try {
    const readingDisplay = page.locator('.snapshot .katex-display').first()
    await expect(readingDisplay).toBeVisible()
    await expect(page.locator('.snapshot')).toContainText('公式右侧之后的正文仍然可见。')
    const readingMetrics = await readingDisplay.evaluate((element) => {
      const style = getComputedStyle(element)
      let ancestor: HTMLElement | null = element.parentElement
      let clipped = false
      while (ancestor) {
        const overflow = getComputedStyle(ancestor).overflow
        if (overflow === 'hidden' || overflow === 'clip') clipped = true
        ancestor = ancestor.parentElement
      }
      return { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, overflowX: style.overflowX, clipped }
    })
    expect(readingMetrics.overflowX).toBe('auto')
    expect(readingMetrics.clipped).toBeFalsy()
    expect(readingMetrics.scrollWidth).toBeGreaterThan(readingMetrics.clientWidth)
  } finally {
    if (createdUrl) {
      await request.delete(createdUrl, { data: {} })
    }
  }
})

test('all 12 reading themes switch cleanly in the 3x4 grid and persist after reload', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '阅读设置' }).click()

  const themeGroup = page.getByRole('group', { name: '阅读主题' })
  await expect(themeGroup.locator('.theme-card')).toHaveCount(12)

  const expectedThemes: Array<[string, string]> = [
    ['浅色', 'light'],
    ['墨水屏', 'eink'],
    ['护眼', 'paper'],
    ['雾蓝', 'mist'],
    ['青瓷', 'sage'],
    ['樱笺', 'rose'],
    ['羊皮', 'sepia'],
    ['松烟', 'forest'],
    ['深色', 'dark'],
    ['暮褐', 'mocha'],
    ['午夜', 'midnight'],
    ['暗紫', 'dusk'],
  ]

  for (const [label, value] of expectedThemes) {
    const btn = themeGroup.getByRole('button', { name: label, exact: true })
    await btn.click()
    await expect(btn).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', value)
    await expect(page.locator('html')).toHaveAttribute('data-theme', value)
  }

  // Persist a newly added dark theme across reload
  await themeGroup.getByRole('button', { name: '暮褐', exact: true }).click()
  await page.reload()
  await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', 'mocha')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'mocha')

  // Persist a newly added light theme and verify reset button restores default paper theme
  await page.getByRole('button', { name: '阅读设置' }).click()
  await page.getByRole('group', { name: '阅读主题' }).getByRole('button', { name: '雾蓝', exact: true }).click()
  await page.reload()
  await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', 'mist')

  await page.getByRole('button', { name: '阅读设置' }).click()
  await page.getByRole('button', { name: '恢复默认设置' }).click()
  await expect(page.locator('.reading-app')).toHaveAttribute('data-theme', 'paper')
})

test('display formula quotes with aligned and tag render via KaTeX in cards, sticky sheet, and legacy bare LaTeX notes', async ({ page, request }) => {
  const rawFormula = [
    '\\begin{aligned}',
    '\\mathop{\\mathrm{minimize}}_f \\; &\\frac{1}{n} \\sum_{i=1}^n \\beta_i\\, l(f(\\mathbf{x}^{(i)}), y^{(i)}), \\\\',
    '\\textrm{where } &\\beta_i = \\frac{p_T(\\mathbf{x}^{(i)})}{p_S(\\mathbf{x}^{(i)})}.',
    '\\end{aligned}',
    '\\tag{3.6.3}',
  ].join('\n')

  await page.goto('/')
  let createdChapterUrl = ''
  const legacyNoteId = 'legacy-bare-latex-quote-363'
  try {
    // Create a chapter containing a display equation with aligned + \tag{3.6.3}
    await openNewChapterEditor(page)
    await page.getByLabel('章节标题').fill('公式批注渲染回归')
    await page.getByLabel('章节正文', { exact: true }).fill(`$$\n${rawFormula}\n$$`)
    const saveChapterResp = page.waitForResponse(
      r => r.request().method() === 'POST' && /\/api\/library\/[^/]+\/chapters$/.test(new URL(r.url()).pathname),
    )
    await page.getByRole('button', { name: '保存章节' }).click()
    const createdResp = await saveChapterResp
    const createPath = new URL(createdResp.url()).pathname
    const sourceId = decodeURIComponent(createPath.split('/')[3] || 'demo')
    const createdMeta = (await createdResp.json()) as { id?: string }
    const pageId = createdMeta.id || ''
    expect(pageId).toBeTruthy()
    createdChapterUrl = `${createPath}/${encodeURIComponent(pageId)}`

    await expect(page.locator('.snapshot .katex-display')).toBeVisible()

    // Enable formula object annotation in Reading Settings
    await page.getByRole('button', { name: '阅读设置' }).click()
    await page.getByRole('group', { name: '对象批注类型' }).getByRole('button', { name: '公式', exact: true }).click()
    await page.getByRole('button', { name: '阅读设置' }).click()

    // Hover display equation and click 批注此对象
    await page.locator('.snapshot .katex-display').first().hover()
    await page.getByRole('button', { name: '批注此对象' }).click()

    const sheet = page.locator('.sticky-sheet-shell')
    await expect(sheet).toBeVisible()

    // Edit state: header bar stays single-line with KaTeX + (3.6.3) badge and no raw LaTeX
    const headerSummary = sheet.locator('.sticky-sheet-quote-summary')
    await expect(headerSummary.locator('.katex')).toBeVisible()
    await expect(headerSummary.locator('.quote-math-tag')).toHaveText('(3.6.3)')
    await expect(headerSummary.locator('.quote-object-chip')).toHaveCount(0)
    expect(await headerSummary.innerText()).not.toContain('\\begin{aligned}')
    const headerBox = await sheet.locator('.sticky-sheet-header').boundingBox()
    expect(headerBox?.height ?? 999).toBeLessThan(60)

    // Edit state: quote block inside sheet renders full display KaTeX
    const quoteCard = sheet.locator('.passage-quote-card')
    await expect(quoteCard.locator('.katex-display .katex')).toBeVisible()
    await expect(quoteCard.locator('.quote-object-chip')).toHaveCount(0)
    expect(await quoteCard.innerText()).not.toContain('\\begin{aligned}')

    await sheet.getByRole('textbox', { name: '便利贴内容' }).fill('加权经验风险最小化')
    await sheet.getByRole('button', { name: '保存', exact: true }).click()
    await expect(sheet).toHaveCount(0)

    // Also seed a legacy note with bare LaTeX quote (no 〔...〕 wrapper)
    const now = new Date().toISOString()
    const seedResp = await request.post('/api/notes', {
      data: {
        note: {
          id: legacyNoteId,
          source_id: sourceId,
          page_id: pageId,
          page_title: '公式批注渲染回归',
          quote: rawFormula,
          content: '历史裸 LaTeX 批注兼容验证',
          color: 'sky',
          style: 'highlight',
          tags: [],
          cloze: false,
          created_at: now,
          updated_at: now,
        },
      },
    })
    expect(seedResp.ok()).toBeTruthy()

    await page.reload()
    await page.getByRole('button', { name: '公式批注渲染回归', exact: true }).click()
    await page.getByRole('tab', { name: /标注/ }).click()

    const cards = page.locator('.companion-rail .annotation-card')
    await expect(cards).toHaveCount(2)

    for (let i = 0; i < 2; i++) {
      const card = cards.nth(i)
      const quote = card.locator('.annotation-quote')
      await expect(quote.locator('.katex-display .katex')).toBeVisible()
      await expect(quote.locator('.quote-object-chip')).toHaveCount(0)
      const quoteVisibleText = await quote.innerText()
      expect(quoteVisibleText).not.toContain('\\begin{aligned}')
      expect(quoteVisibleText).not.toContain('\\tag{3.6.3}')

      // Verify card does not horizontally overflow and tag does not overlap equation base
      const metrics = await card.evaluate(el => {
        const htmlEl = el as HTMLElement
        const base = el.querySelector('.annotation-quote .katex-base')?.getBoundingClientRect()
        const tag = el.querySelector('.annotation-quote .katex-tag')?.getBoundingClientRect()
        const tagOverlapsBase = !!(base && tag && tag.left < base.right - 1)
        return {
          scrollWidth: htmlEl.scrollWidth,
          clientWidth: htmlEl.clientWidth,
          tagOverlapsBase,
        }
      })
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1)
      expect(metrics.tagOverlapsBase).toBeFalsy()
    }

    // Click legacy bare-LaTeX card and verify StickyNoteSheet reading mode renders KaTeX cleanly
    await cards.filter({ hasText: '历史裸 LaTeX 批注兼容验证' }).click()
    await expect(sheet).toBeVisible()
    await expect(sheet.locator('.sticky-sheet-quote-summary .katex')).toBeVisible()
    await expect(sheet.locator('.sticky-sheet-quote-summary .quote-object-chip')).toHaveCount(0)
    expect(await sheet.locator('.sticky-sheet-quote-summary').innerText()).not.toContain('\\begin{aligned}')
    await expect(sheet.locator('.passage-quote-card .katex-display .katex')).toBeVisible()
    await expect(sheet.locator('.passage-quote-card .quote-object-chip')).toHaveCount(0)
    expect(await sheet.locator('.passage-quote-card').innerText()).not.toContain('\\begin{aligned}')
    await sheet.getByRole('button', { name: '关闭便利贴' }).click()
  } finally {
    await request.delete(`/api/notes/${encodeURIComponent(legacyNoteId)}`).catch(() => null)
    if (createdChapterUrl) {
      await request.delete(createdChapterUrl, { data: {} }).catch(() => null)
    }
  }
})

test('rich editor hydrates prose, display (3.6.1), aligned, and table formulas as atomic KaTeX without dirtying or double-wrapping Markdown', async ({ page, request }) => {
  const richHtml = [
    '<main class="content">',
    '<h2>3.6 环境与分布偏移</h2>',
    '<p>本节研究 <span class="math inline">\\(p_S(\\mathbf{x}, y)\\)</span> 与裸公式 \\(\\beta_i > 0\\) 之间的偏移。</p>',
    '<p><span id="eq-shift-361"><span class="math display">\\[p(\\mathbf{x}, y) = p(\\mathbf{x})\\, p(y \\mid \\mathbf{x}) = p(y)\\, p(\\mathbf{x} \\mid y). \\tag{3.6.1}\\]</span></span></p>',
    '<p><span id="eq-shift-362"><span class="math display">\\[\n\\begin{aligned}\nR_T[f] &amp;= \\mathbb{E}_{(\\mathbf{x}, y) \\sim p_T}[l(f(\\mathbf{x}), y)] \\\\\n&amp;= \\mathbb{E}_{(\\mathbf{x}, y) \\sim p_S}[\\beta(\\mathbf{x})\\, l(f(\\mathbf{x}), y)].\n\\end{aligned}\n\\tag{3.6.2}\\]</span></span></p>',
    '<table><thead><tr><th>偏移类型</th><th>变化量</th><th>不变量</th></tr></thead><tbody>',
    '<tr><td><strong>协变量偏移</strong></td><td><span class="math inline">\\(p(\\mathbf{x})\\)</span></td><td><span class="math inline">\\(p(y \\mid \\mathbf{x})\\)</span></td></tr>',
    '</tbody></table>',
    '</main>',
  ].join('\n')

  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: '3.6 富文本公式回归', parentId: null, body: richHtml },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.goto('/')
    await page.getByRole('button', { name: '3.6 富文本公式回归', exact: true }).click()
    await expect(page.locator('.snapshot .katex-display')).toHaveCount(2)

    // 1. Open rich editor: all formulas render as atomic .katex nodes with no raw delimiters and no dirty state
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()

    const atoms = field.locator('.rich-math-atom')
    await expect(atoms).toHaveCount(6)
    await expect(field.locator('.rich-math-atom .katex')).toHaveCount(6)
    await expect(field.locator('#eq-shift-361 .rich-math-atom.display .katex-display')).toBeVisible()
    await expect(field.locator('#eq-shift-362 .rich-math-atom.display .katex-display')).toBeVisible()
    await expect(field.locator('table .rich-math-atom .katex')).toHaveCount(2)

    const editorText = await field.innerText()
    expect(editorText).not.toContain('\\(')
    expect(editorText).not.toContain('\\[')
    expect(editorText).not.toContain('\\begin{aligned}')
    expect(editorText).toContain('(3.6.1)')
    expect(editorText).toContain('(3.6.2)')

    // Initial open must NOT trigger dirty state: Cancel closes immediately without confirm dialog
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await expect(page.locator('.snapshot')).toBeVisible()

    // 2. Re-open, click a table formula and a display formula to edit, verify lossless HTML source & save
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
    const tableAtom = field.locator('table .rich-math-atom').first()
    await tableAtom.click()
    await expect(tableAtom).toHaveClass(/rich-math-selected/)
    const panel = page.locator('.formula-panel')
    await expect(panel).toBeVisible()
    await expect(panel.getByLabel('LaTeX 公式')).toHaveValue('p(\\mathbf{x})')
    await panel.getByLabel('LaTeX 公式').fill('p_T(\\mathbf{x})')
    await panel.getByRole('button', { name: '替换公式' }).click()
    await expect(tableAtom).toHaveAttribute('data-tex', 'p_T(\\mathbf{x})')
    await expect(tableAtom.locator('.katex')).toBeVisible()

    // Also edit the multiline aligned display formula without <br> corruption
    const alignedAtom = field.locator('#eq-shift-362 .rich-math-atom.display')
    await alignedAtom.click()
    await expect(panel.getByLabel('LaTeX 公式')).toHaveValue(/\\begin\{aligned\}/)
    const updatedAligned = '\\begin{aligned}\nR_T[f] &= \\mathbb{E}[l(f(\\mathbf{x}), y)] \\\\\n&= \\mathbb{E}[\\beta(\\mathbf{x}) l]\n\\end{aligned}\n\\tag{3.6.2}'
    await panel.getByLabel('LaTeX 公式').fill(updatedAligned)
    await panel.getByRole('button', { name: '替换公式' }).click()
    await expect(alignedAtom.locator('.katex-display')).toBeVisible()
    await expect(alignedAtom.locator('br')).toHaveCount(0)

    // Switch to HTML source: lossless delimiters, anchor ids preserved, zero KaTeX DOM leaked
    await page.getByRole('button', { name: '编辑 HTML 源码' }).click()
    const htmlArea = page.getByLabel('章节正文（HTML）')
    const rawHtml = await htmlArea.inputValue()
    expect(rawHtml).toContain('id="eq-shift-361"')
    expect(rawHtml).toContain('\\(p_T(\\mathbf{x})\\)')
    expect(rawHtml).toContain('\\tag{3.6.1}\\]')
    expect(rawHtml).not.toContain('katex')
    expect(rawHtml).not.toContain('rich-math-atom')
    await page.getByRole('button', { name: '编辑 HTML 源码' }).click()
    await expect(field.locator('.rich-math-atom .katex')).toHaveCount(6)

    // Save chapter and verify reading mode renders cleanly
    await page.getByRole('button', { name: '保存章节' }).click()
    await expect(page.locator('.snapshot .katex-display')).toHaveCount(2)
    await expect(page.locator('.snapshot table .katex')).toHaveCount(2)

    // 3. Switch from Rich Text to Markdown mode and verify display math is NOT double-wrapped as $$\n\[...\]\n$$
    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
    await page.getByRole('group', { name: '写作模式' }).getByRole('button', { name: 'Markdown', exact: true }).click()
    const confirmBtn = page.getByRole('alertdialog').getByRole('button', { name: '切换查看/编辑' })
    if (await confirmBtn.isVisible()) {
      await confirmBtn.click()
    }
    const mdBody = page.getByLabel('章节正文', { exact: true })
    await expect(mdBody).toBeVisible()
    const mdText = await mdBody.innerText()
    expect(mdText).toContain('$$')
    expect(mdText).toContain('\\tag{3.6.1}')
    expect(mdText).not.toMatch(/\$\$\s*\\\[/)
    expect(mdText).not.toMatch(/\\\]\s*\$\$/)
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})

test('rich editor formula popover opens in-place with zero scroll jump, stays clamped in viewport, and top toolbar button inserts formulas', async ({ page, request }) => {
  const filler = Array.from(
    { length: 22 },
    (_, i) =>
      `<p>第 ${i + 1} 段背景说明：在真实机器学习系统中，训练分布与测试分布往往并不一致，因此需要系统地刻画协变量偏移、标签偏移以及概念偏移对泛化误差的影响。</p>`,
  ).join('\n')

  const richHtml = [
    '<main class="content">',
    '<h2>3.6 环境与分布偏移</h2>',
    '<p>本节首先写出联合分布的两种等价分解：<span class="math inline">\\(p_S(\\mathbf{x}, y)\\)</span>。</p>',
    '<p><span id="eq-shift-361"><span class="math display">\\[p(\\mathbf{x}, y) = p(\\mathbf{x})\\, p(y \\mid \\mathbf{x}) = p(y)\\, p(\\mathbf{x} \\mid y). \\tag{3.6.1}\\]</span></span></p>',
    filler,
    '<h3>3.6.2 中部推导</h3>',
    '<p>中部行内公式 <span class="math inline">\\(\\beta_i = \\frac{p_T(\\mathbf{x}^{(i)})}{p_S(\\mathbf{x}^{(i)})}\\)</span> 用于重要性加权。</p>',
    filler,
    '</main>',
  ].join('\n')

  const created = await request.post('/api/library/d2l-zh/chapters', {
    data: { title: '3.6 悬浮公式回归', parentId: null, body: richHtml },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  const chapterUrl = `/api/library/d2l-zh/chapters/${encodeURIComponent(id)}`

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/')
    await page.getByRole('button', { name: '3.6 悬浮公式回归', exact: true }).click()
    await expect(page.locator('.snapshot .katex-display')).toBeVisible()

    await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
    const field = page.getByRole('textbox', { name: '章节正文', exact: true })
    await expect(field).toBeVisible()

    // Bottom inline formula trigger must be removed in rich text mode; top toolbar button is present
    await expect(page.locator('.rich-editor-wrap .formula-trigger')).toHaveCount(0)
    const toolbarFormulaBtn = page.locator('.editor-toolbar').getByRole('button', { name: '插入公式' })
    await expect(toolbarFormulaBtn).toBeVisible()

    const stage = page.locator('.center-stage')
    // Ensure page is genuinely scrollable
    const scrollInfo = await stage.evaluate(el => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }))
    expect(scrollInfo.scrollHeight).toBeGreaterThan(scrollInfo.clientHeight + 400)

    // 1. Wait for editor layout transition to settle, then scroll middle formula (3.6.2) into center of viewport
    await page.waitForTimeout(350)
    const midAtom = field.locator('p').filter({ hasText: '中部行内公式' }).locator('.rich-math-atom').first()
    await expect(midAtom).toBeVisible()
    await midAtom.evaluate(el => el.scrollIntoView({ block: 'center' }))
    const scrollBeforeOpen = await stage.evaluate(el => el.scrollTop)
    expect(scrollBeforeOpen).toBeGreaterThan(200)

    await midAtom.click()
    const panel = page.locator('.formula-panel.formula-panel-floating')
    await expect(panel).toBeVisible()
    await expect(midAtom).toHaveClass(/rich-math-selected/)

    const scrollAfterOpen = await stage.evaluate(el => el.scrollTop)
    expect(scrollAfterOpen - scrollBeforeOpen).toBe(0)

    const geom = await page.evaluate(() => {
      const atomRect = document.querySelector('.rich-math-atom.rich-math-selected')!.getBoundingClientRect()
      const panelRect = document.querySelector('.formula-panel.formula-panel-floating')!.getBoundingClientRect()
      return {
        atomRect: { top: atomRect.top, bottom: atomRect.bottom, left: atomRect.left, right: atomRect.right },
        panelRect: { top: panelRect.top, bottom: panelRect.bottom, left: panelRect.left, right: panelRect.right },
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      }
    })
    expect(geom.panelRect.top).toBeGreaterThanOrEqual(56)
    expect(geom.panelRect.bottom).toBeLessThanOrEqual(geom.innerHeight - 8)
    expect(geom.panelRect.left).toBeGreaterThanOrEqual(8)
    expect(geom.panelRect.right).toBeLessThanOrEqual(geom.innerWidth - 8)
    // Must sit adjacent to the formula (either below or above) without covering it
    const belowGap = geom.panelRect.top - geom.atomRect.bottom
    const aboveGap = geom.atomRect.top - geom.panelRect.bottom
    expect(belowGap >= 6 || aboveGap >= 6).toBeTruthy()
    expect(Math.min(Math.abs(belowGap - 10), Math.abs(aboveGap - 10))).toBeLessThanOrEqual(4)

    // 2. Modify formula and click 替换公式: updates in place, closes popover, 0px scroll jump
    await panel.getByLabel('LaTeX 公式').fill('\\beta_i = \\frac{p_T(x)}{p_S(x)}')
    await panel.getByRole('button', { name: '替换公式' }).click()
    await expect(panel).toHaveCount(0)
    await expect(midAtom).toHaveAttribute('data-tex', '\\beta_i = \\frac{p_T(x)}{p_S(x)}')
    const scrollAfterReplace = await stage.evaluate(el => el.scrollTop)
    expect(scrollAfterReplace - scrollBeforeOpen).toBe(0)

    // 3. Click outside closes popover cleanly without scroll jump
    await midAtom.click()
    await expect(panel).toBeVisible()
    await field.locator('h3').first().click()
    await expect(panel).toHaveCount(0)
    await expect(midAtom).not.toHaveClass(/rich-math-selected/)
    expect((await stage.evaluate(el => el.scrollTop)) - scrollBeforeOpen).toBe(0)

    // 4. Top toolbar 插入公式 button opens floating popover in-place and inserts a new formula
    const midPara = field.locator('p').filter({ hasText: '中部行内公式' }).first()
    await midPara.click()
    const scrollBeforeToolbar = await stage.evaluate(el => el.scrollTop)
    await toolbarFormulaBtn.click()
    await expect(panel).toBeVisible()
    const scrollAfterToolbar = await stage.evaluate(el => el.scrollTop)
    expect(scrollAfterToolbar - scrollBeforeToolbar).toBe(0)

    await panel.getByLabel('LaTeX 公式').fill('\\alpha + \\beta')
    await panel.getByRole('button', { name: '插入到光标处' }).click()
    await expect(panel).toHaveCount(0)
    const allTex = await field.locator('.rich-math-atom').evaluateAll(els => els.map(e => e.getAttribute('data-tex')))
    expect(allTex).toContain('\\alpha + \\beta')
  } finally {
    await request.delete(chapterUrl, { data: {} }).catch(() => null)
  }
})
