import { expect, test } from '@playwright/test'

test.describe('Note code block syntax highlighting, language badge & copy button', () => {
  test('sticky note sheet, page note preview, auto-detect, copy without edit, and compact card', async ({
    page,
    context,
    request,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {})

    const suffix = Date.now().toString(36)
    const srcId = `note-code-hl-${suffix}`

    const stickyNoteContent = [
      '带语言标记的 C++ 代码块：',
      '',
      '```cpp',
      '#include <iostream>',
      'template <typename T>',
      'int add_value(const T& a, const T& b) {',
      '  // 演示语法着色',
      '  return static_cast<int>(a + b);',
      '}',
      '```',
      '',
      '无语言标记的 C++ 代码块（自动检测）：',
      '',
      '```',
      '#include <vector>',
      'std::vector<int> build_vec(int n) {',
      '  std::vector<int> out;',
      '  for (int i = 0; i < n; ++i) {',
      '    out.push_back(i * 2);',
      '  }',
      '  return out;',
      '}',
      '```',
    ].join('\n')

    const pageNoteContent = [
      '## 章节代码示例',
      '',
      '```cpp',
      'struct Vec3 { float x, y, z; };',
      'float dot(const Vec3& a, const Vec3& b) {',
      '  return a.x * b.x + a.y * b.y + a.z * b.z;',
      '}',
      '```',
    ].join('\n')

    try {
      const resSrc = await request.post('/api/sources', {
        data: {
          source: {
            id: srcId,
            name: `代码高亮验收书 ${suffix}`,
            homepage: '',
            description: '验证便利贴与学习笔记代码块语法高亮与复制按钮',
            kind: 'book',
          },
        },
      })
      expect(resSrc.ok()).toBeTruthy()

      const resCh = await request.post(`/api/library/${srcId}/chapters`, {
        data: {
          title: '第一章 代码块高亮测试',
          body: '<p>这里有一段用于挂载原文便利贴的示例正文，测试代码块着色与复制交互。</p>',
        },
      })
      expect(resCh.ok()).toBeTruthy()
      const { id: pageId } = (await resCh.json()) as { id: string }

      const resState = await request.put(`/api/library/${srcId}/chapters/${pageId}/state`, {
        data: { note: pageNoteContent, progress: 40 },
      })
      expect(resState.ok()).toBeTruthy()

      const noteId = `note-code-${suffix}`
      const resNote = await request.post('/api/notes', {
        data: {
          note: {
            id: noteId,
            source_id: srcId,
            page_id: pageId,
            page_title: '第一章 代码块高亮测试',
            quote: '挂载原文便利贴的示例正文',
            content: stickyNoteContent,
            color: 'amber',
            style: 'highlight',
            tags: ['代码'],
            cloze: false,
            anchor: {
              start: 0,
              exact: '挂载原文便利贴的示例正文',
              prefix: '这里有一段用于',
              suffix: '，测试代码块着色与复制交互。',
            },
          },
        },
      })
      expect(resNote.ok()).toBeTruthy()

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/')
      await expect(page.locator('.app-bar')).toBeVisible()

      // Switch to our seeded book
      await page.locator('.source-trigger').click()
      await page.locator('.source-option', { hasText: `代码高亮验收书 ${suffix}` }).click()
      await expect(page.locator('.reader h1')).toContainText('第一章 代码块高亮测试')

      // 1. Switch to 标注 tab in companion rail -> compact summary card must NOT show copy button
      await page.getByRole('tab', { name: /标注/ }).click()
      const compactCard = page.locator('.note-content-compact').first()
      await expect(compactCard).toBeVisible()
      await expect(compactCard.locator('.code-copy-button')).toHaveCount(0)

      // 2. Open sticky note floating paper sheet by clicking marker
      await page.getByRole('button', { name: '展开原文便利贴' }).first().click()
      const noteView = page.locator('.passage-note-view')
      await expect(noteView).toBeVisible()

      const scaffolds = noteView.locator('.code-copy-outer-scaffold')
      await expect(scaffolds).toHaveCount(2)

      // Verify both labeled (`cpp`) and unlabeled (auto-detected `cpp`) code blocks
      for (const idx of [0, 1]) {
        const scaffold = scaffolds.nth(idx)
        const pre = scaffold.locator('pre')
        const kw = scaffold.locator('.hljs-keyword').first()
        const copyBtn = scaffold.locator('.code-copy-button')

        await expect(kw).toBeVisible()
        await expect(copyBtn).toBeVisible()

        const styles = await scaffold.evaluate(el => {
          const preEl = el.querySelector('pre')!
          const kwEl = el.querySelector('.hljs-keyword')!
          const preColor = getComputedStyle(preEl).color
          const kwColor = getComputedStyle(kwEl).color
          const badgeContent = getComputedStyle(el, '::before').content
          const prePadTop = parseFloat(getComputedStyle(preEl).paddingTop)
          return {
            dataLang: el.getAttribute('data-lang'),
            preColor,
            kwColor,
            badgeContent,
            prePadTop,
          }
        })

        expect(styles.dataLang).toBe('C++')
        expect(styles.badgeContent).toContain('C++')
        expect(styles.kwColor).not.toBe(styles.preColor)
        expect(styles.prePadTop).toBeGreaterThanOrEqual(28)
      }

      // Click copy button in sticky note -> shows "已复制" and stays in reading mode
      const firstCopyBtn = scaffolds.first().locator('.code-copy-button')
      await firstCopyBtn.click()
      await expect(firstCopyBtn).toHaveAttribute('data-feedback', '已复制')
      await expect(noteView).toBeVisible()
      await expect(page.getByRole('textbox', { name: '便利贴内容' })).toHaveCount(0)

      // Double-click copy button must NOT enter edit mode either
      await firstCopyBtn.dblclick()
      await expect(noteView).toBeVisible()
      await expect(page.getByRole('textbox', { name: '便利贴内容' })).toHaveCount(0)

      // Close sticky note sheet
      await page.keyboard.press('Escape')
      await expect(noteView).toHaveCount(0)

      // 3. Switch to 笔记 tab and open "我的学习笔记" floating preview sheet
      await page.getByRole('tab', { name: /笔记/ }).click()
      await page.getByRole('button', { name: '展开编辑学习笔记' }).click()
      const pagePreview = page.locator('.page-note-preview-content')
      await expect(pagePreview).toBeVisible()
      const previewScaffold = pagePreview.locator('.code-copy-outer-scaffold').first()
      await expect(previewScaffold).toBeVisible()
      await expect(previewScaffold.locator('.hljs-keyword').first()).toBeVisible()

      const previewCopyBtn = previewScaffold.locator('.code-copy-button')
      await expect(previewCopyBtn).toBeVisible()
      await previewCopyBtn.click()
      await expect(previewCopyBtn).toHaveAttribute('data-feedback', '已复制')
      // Still in preview mode (editor pane not rendered)
      await expect(page.locator('.page-note-editor-pane')).toHaveCount(0)

      // Double-click copy button in page note preview must NOT switch to edit mode
      await previewCopyBtn.dblclick()
      await expect(page.locator('.page-note-editor-pane')).toHaveCount(0)
    } finally {
      await request.delete(`/api/sources/${srcId}`).catch(() => {})
    }
  })
})
