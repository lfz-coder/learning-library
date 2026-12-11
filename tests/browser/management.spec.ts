import { test, expect, type Page } from '@playwright/test'

async function confirmDialog(page: Page, accept = true) {
  const dlg = page.getByRole('alertdialog')
  await expect(dlg).toBeVisible()
  if (accept) {
    await dlg.locator('.confirm-actions button').last().click()
  } else {
    await dlg.getByRole('button', { name: '取消' }).click()
  }
}

test('manage local sources, quick source switching, chapter hierarchy, dirty guard, reading notes and trash through the UI', async ({ page }) => {
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })

  await button('资料管理').click()
  await button('添加资料源').click()
  await page.getByLabel('资料源名称').fill('我的资料')
  await button('保存资料源').click()
  await expect(page.locator('.source.active .source-card-title')).toHaveText('我的资料')

  await page.locator('.source.active').getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: /编辑资料源/ }).click()
  await page.getByLabel('资料源名称').fill('个人笔记本')
  await button('保存资料源').click()
  await expect(page.locator('.source.active .source-card-title')).toHaveText('个人笔记本')
  await button('返回阅读').click()

  async function create(title: string, body: string, parent?: string) {
    await page.locator('.rail-search-row').getByRole('button', { name: '新增章节' }).click()
    await page.getByLabel('章节标题').fill(title)
    await page.getByLabel('章节正文', { exact: true }).fill(body)
    if (parent) {
      await page.getByRole('combobox', { name: '上级目录' }).click()
      await page.getByRole('option', { name: parent, exact: true }).click()
    }
    await button('保存章节').click()
    await expect(page.locator('.snapshot')).toContainText(body)
  }

  await create('第一章', '原创内容')
  await create('子章节', '之前的内容', '第一章')

  // Edit chapter and verify dirty-draft cancel guard
  await page.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  await page.getByLabel('章节正文', { exact: true }).fill('修改的正文')
  await button('取消').click()
  await confirmDialog(page, false) // keep draft
  await expect(page.getByLabel('章节正文', { exact: true })).toContainText('修改的正文')
  await button('保存章节').click()
  await expect(page.locator('.snapshot')).toContainText('修改的正文')

  // Page note in Right Companion
  await page.getByRole('tab', { name: '笔记' }).click()
  const saved = page.waitForResponse(r => r.url().endsWith('/state') && r.request().method() === 'PUT' && r.ok())
  await page.getByPlaceholder('记录自己的理解、疑问和行动').fill('独立笔记')
  await saved

  // Delete chapter via tree hover action
  await page.locator('.tree-row').filter({ hasText: '第一章' }).hover()
  await page.getByRole('button', { name: '删除「第一章」' }).click()
  await confirmDialog(page, true)
  await expect(page.locator('.tree-title')).toHaveCount(1)
  await expect(page.locator('.snapshot')).toContainText('修改的正文')

  // Restore chapter via Trash tab in manager
  await button('资料管理').click()
  await page.getByRole('tab', { name: /回收站/ }).click()
  await button('恢复章节').click()
  await expect(page.locator('.tree-title')).toHaveCount(2)

  // Archive & restore source
  await page.getByRole('tab', { name: /资料源/ }).click()
  await page.locator('.source.active').getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: /删除资料源/ }).click()
  await confirmDialog(page, true)
  await expect(page.locator('.source').filter({ hasText: '个人笔记本' })).toHaveCount(0)

  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await button('资料管理').click()
  await page.getByRole('tab', { name: /回收站/ }).click()
  await button('恢复资料源').click()
  await button('返回阅读').click()

  // Quick source switcher check
  await page.getByRole('button', { name: '切换资料源' }).click()
  await expect(page.getByRole('menu', { name: '资料源列表' })).toContainText('个人笔记本')
  await page.getByRole('menuitemradio', { name: /个人笔记本/ }).click()

  await button('子章节').click()
  await expect(page.locator('.snapshot')).toContainText('修改的正文')
  await page.getByRole('tab', { name: '笔记' }).click()
  await expect(page.getByPlaceholder('记录自己的理解、疑问和行动')).toHaveValue('独立笔记')

  await button('清空本页笔记').click()
  await confirmDialog(page, true)
  await expect(page.getByPlaceholder('记录自己的理解、疑问和行动')).toHaveValue('')

  await page.reload()
  await button('子章节').click()
  await page.getByRole('tab', { name: '笔记' }).click()
  await expect(page.getByPlaceholder('记录自己的理解、疑问和行动')).toHaveValue('')
})

test('failed source save retains the draft and displays the service error', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  await page.getByRole('button', { name: '添加资料源' }).click()
  await page.getByLabel('资料源名称').fill('保留草稿')
  await page.route('**/api/sources', route =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 409, json: { error: '资料源保存冲突' } })
      : route.continue(),
  )
  await page.getByRole('button', { name: '保存资料源' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '资料源保存冲突' })).toBeVisible()
  await expect(page.getByLabel('资料源名称')).toHaveValue('保留草稿')
})

test('edits to imported chapters survive reload and stale writes retain their drafts', async ({ page, context }) => {
  const sourceName = '动手学深度学习'
  async function editChapter(p: typeof page) {
    await p.goto('/')
    await p.getByRole('button', { name: '切换资料源' }).click()
    await p.getByRole('menuitemradio', { name: new RegExp(sourceName) }).click()
    await p.getByRole('button', { name: '选区检查', exact: true }).click()
    await p.locator('.app-bar').getByRole('button', { name: '编辑章节' }).click()
  }
  const second = await context.newPage()
  await editChapter(page)
  await editChapter(second)
  await page.getByRole('textbox', { name: '章节正文', exact: true }).fill('修改导入正文')
  await page.getByRole('button', { name: '保存章节', exact: true }).click()
  await expect(page.locator('.snapshot')).toHaveText('修改导入正文')

  await second.getByRole('textbox', { name: '章节正文', exact: true }).fill('另一个窗口的草稿')
  await second.getByRole('button', { name: '保存章节', exact: true }).click()
  await expect(second.getByRole('alert').filter({ hasText: '其他窗口修改' })).toBeVisible()
  await expect(second.getByRole('textbox', { name: '章节正文', exact: true })).toHaveText('另一个窗口的草稿')

  await page.reload()
  await expect(page.locator('.snapshot')).toHaveText('修改导入正文')
})

test('remove an import history entry without removing the chapter catalog', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  await page.getByRole('tab', { name: /导入任务/ }).click()
  const record = page.locator('.task').filter({ hasText: '历史导入测试' })

  await record.getByRole('button', { name: '删除记录' }).click()
  await confirmDialog(page, false)
  await expect(record).toBeVisible()

  await record.getByRole('button', { name: '删除记录' }).click()
  await confirmDialog(page, true)
  await expect(record).toHaveCount(0)

  await page.reload()
  await expect(page.locator('.tree-title')).toHaveCount(2)
  await page.getByRole('button', { name: '资料管理' }).click()
  await page.getByRole('tab', { name: /导入任务/ }).click()
  await expect(record).toHaveCount(0)
})
