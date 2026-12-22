import { test, expect, type Page } from '@playwright/test'

// Minimal valid 1x1 PNG (transparent pixel)
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

async function createBlankSource(page: Page, name: string) {
  await page.getByRole('button', { name: '资料管理' }).click()
  const addBtn = page.getByRole('button', { name: '添加资料', exact: true })
  await addBtn.click()
  if ((await addBtn.getAttribute('aria-haspopup')) === 'menu') {
    await page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ }).click()
  }
  await page.getByLabel('资料源名称').fill(name)
  await page.getByRole('button', { name: '保存资料源', exact: true }).click()
  await expect(page.locator('.source.active .source-card-title')).toHaveText(name)
  await page.getByRole('button', { name: '返回阅读', exact: true }).click()
}

test('empty source dual actions and sidebar + menu import local documents as chapters', async ({ page }) => {
  await page.goto('/')
  await createBlankSource(page, '章节导入隔离源')

  // Empty source guide shows side-by-side dual action buttons
  const emptyStage = page.locator('.empty-stage')
  await expect(emptyStage.getByRole('button', { name: '新建空白章节' })).toBeVisible()
  await expect(emptyStage.getByRole('button', { name: '导入本地文档' })).toBeVisible()

  // 1) Import an HTML document with an inline PNG via the empty-stage button
  const htmlDoc = [
    '<!doctype html><html><head><title>网页标题</title></head>',
    '<body><h1>首篇导入章节</h1><p>来自空资料源引导页的本地 HTML 内容。</p>',
    `<img src="data:image/png;base64,${SAMPLE_PNG_BASE64}" alt="示意小图"></body></html>`,
  ].join('')

  const [firstChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    emptyStage.getByRole('button', { name: '导入本地文档' }).click(),
  ])
  await firstChooser.setFiles({
    name: 'first-guide.html',
    mimeType: 'text/html',
    buffer: Buffer.from(htmlDoc, 'utf-8'),
  })

  await expect(page.locator('.reader > h1')).toHaveText('首篇导入章节')
  await expect(page.locator('.snapshot')).toContainText('来自空资料源引导页的本地 HTML 内容。')
  await expect(page.locator('.snapshot img')).toBeVisible()
  const imgNaturalWidth = await page.locator('.snapshot img').evaluate(
    (img: HTMLImageElement) => img.naturalWidth,
  )
  expect(imgNaturalWidth).toBeGreaterThan(0)
  await expect(page.locator('.toast-stack')).toContainText('已导入 1 篇章节')

  // 2) Open the left sidebar + menu and batch-import 2 local documents (.md + .html)
  const addChapterBtn = page.locator('.rail-search-row').getByRole('button', { name: '新增章节' })
  await addChapterBtn.click()
  const menu = page.getByRole('menu', { name: '新增章节' })
  await expect(menu.getByRole('menuitem', { name: /新建空白章节/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /导入本地文档\/视频为章节/ })).toBeVisible()

  const mdDoc = '# 批量导入 Markdown\n\n这是从左侧菜单批量导入的 Markdown 章节正文。\n'
  const secondHtml = '<!doctype html><html><body><h1>批量导入 HTML</h1><p>第二篇批量导入内容。</p></body></html>'

  const [batchChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    menu.getByRole('menuitem', { name: /导入本地文档\/视频为章节/ }).click(),
  ])
  await batchChooser.setFiles([
    { name: 'batch-one.md', mimeType: 'text/markdown', buffer: Buffer.from(mdDoc, 'utf-8') },
    { name: 'batch-two.html', mimeType: 'text/html', buffer: Buffer.from(secondHtml, 'utf-8') },
  ])

  // Automatically navigates to the first newly imported chapter and refreshes the catalog
  await expect(page.locator('.reader > h1')).toHaveText('批量导入 Markdown')
  await expect(page.locator('.snapshot')).toContainText('这是从左侧菜单批量导入的 Markdown 章节正文。')
  await expect(page.locator('.tree-title')).toHaveCount(3)
  await expect(page.locator('.toast-stack')).toContainText('已导入 2 篇章节')

  // Verify the second imported chapter is also readable
  await page.locator('.tree-row').filter({ hasText: '批量导入 HTML' }).click()
  await expect(page.locator('.reader > h1')).toHaveText('批量导入 HTML')
  await expect(page.locator('.snapshot')).toContainText('第二篇批量导入内容。')
})
