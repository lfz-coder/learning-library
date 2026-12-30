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

async function openNewChapterEditor(page: Page) {
  const btn = page.locator('.rail-search-row').getByRole('button', { name: '新增章节' })
  await btn.click()
  if ((await btn.getAttribute('aria-haspopup')) === 'menu') {
    await page.getByRole('menuitem', { name: /新建空白章节/ }).click()
  }
}

async function openNewSourceForm(page: Page) {
  const addBtn = page.getByRole('button', { name: '添加资料', exact: true })
  await addBtn.click()
  if ((await addBtn.getAttribute('aria-haspopup')) === 'menu') {
    await page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ }).click()
  }
}

test('manage local sources, quick source switching, chapter hierarchy, dirty guard, reading notes and trash through the UI', async ({ page }) => {
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })

  await button('资料管理').click()
  await openNewSourceForm(page)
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
    await openNewChapterEditor(page)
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
  await openNewSourceForm(page)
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
    await p.getByRole('button', { name: '下一节', exact: true }).click()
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
  await expect(page.locator('.tree-title').first()).toBeVisible()
  const before = await page.locator('.tree-title').allTextContents()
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
  await expect(page.locator('.tree-title')).toHaveText(before)
  await page.getByRole('button', { name: '资料管理' }).click()
  await page.getByRole('tab', { name: /导入任务/ }).click()
  await expect(record).toHaveCount(0)
})

test('single desktop manager entry, unified naming, backup menu restore warning/counts, and direct add when converter unavailable', async ({ page }) => {
  await page.route('**/api/convert/formats', route =>
    route.fulfill({ json: { enabled: false, sources: [], targets: [], pairs: {} } }),
  )
  await page.goto('/')

  // Desktop with left rail open: only rail footer shows 资料管理, top bar has none
  await expect(page.locator('.rail-footer').getByRole('button', { name: '资料管理' })).toBeVisible()
  await expect(page.locator('.app-bar').getByRole('button', { name: '资料管理' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '资料管理' })).toHaveCount(1)

  // Source switcher footer uses unified 资料管理 naming
  await page.getByRole('button', { name: '切换资料源' }).click()
  await expect(page.getByRole('menu', { name: '资料源列表' })).toContainText('资料管理…')
  await page.keyboard.press('Escape')

  // Collapsing left rail reveals top-bar 资料管理 entry without duplication
  await page.getByRole('button', { name: '章节目录' }).click()
  await expect(page.locator('.app-bar').getByRole('button', { name: '资料管理' })).toBeVisible()
  await expect(page.locator('.rail-footer').getByRole('button', { name: '资料管理' })).toBeHidden()

  // Open dialog and verify unified title + direct add button when converter disabled
  await page.locator('.app-bar').getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog.locator('.dialog-header h2')).toHaveText('资料管理')
  const addBtn = dialog.getByRole('button', { name: '添加资料', exact: true })
  await expect(addBtn).not.toHaveAttribute('aria-haspopup', 'menu')
  await addBtn.click()
  await expect(dialog.getByLabel('资料源名称')).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()

  // Backup dropdown menu displays both JSON actions with clear descriptions
  await dialog.getByRole('button', { name: '数据备份', exact: true }).click()
  const exportItem = page.getByRole('menuitem', { name: /导出轻量元数据 \(JSON\)/ })
  const restoreItem = page.getByRole('menuitem', { name: /从备份恢复/ })
  await expect(exportItem).toContainText('仅含资料源配置、书架分组、自建章节、进度与便利贴')
  await expect(restoreItem).toContainText('自动识别完整 .zip 备份或轻量 .json 备份文件')
  await page.keyboard.press('Escape')

  // Restoring JSON backup shows overwrite warning + archivedSources count and reports states in toast
  await page.route('**/api/backup/restore', route =>
    route.fulfill({ json: { restored: { sources: 2, chapters: 1, states: 3, notes: 4 } } }),
  )
  const payload = {
    sources: [{ id: 's1', name: '示例书' }],
    archivedSources: [{ id: 's2', name: '回收站书' }],
    chapterEdits: [{ source_id: 's1', id: 'c1', title: '第一章' }],
    readingStates: [{ source_id: 's1', page_id: 'c1', note: '笔记', progress: 80 }],
    notes: [{ id: 'n1', source_id: 's1', page_id: 'c1', quote: '引用', content: '批注' }],
  }
  await dialog.locator('input[type="file"][accept*="json"]').setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(payload)),
  })
  const alertDlg = page.getByRole('alertdialog')
  await expect(alertDlg).toContainText('1 个资料源、1 个回收站资料源、1 篇章节改动、1 条笔记与进度、1 条原文便利贴')
  await expect(alertDlg).toContainText('同 ID 的资料源、章节改动、笔记与进度会被备份内容覆盖')
  await alertDlg.getByRole('button', { name: '确认恢复' }).click()
  await expect(page.locator('.toast-item')).toContainText('恢复成功：2 个资料源、1 篇章节、3 条笔记与进度、4 条便利贴')
})

test('library manager dialog and tab bar keep identical height and top position across all five tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()

  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  const tabBar = dialog.locator('.dialog-tabs')

  const tabPatterns = [/资料源/, /导入任务/, /回收站/, /运行诊断/, /MCP 服务/]
  const measurements: Array<{
    dialogHeight: number
    dialogTop: number
    tabBarHeight: number
    tabBarTop: number
    tabWidths: number[]
    tabHeights: number[]
    tabTops: number[]
  }> = []

  for (const pattern of tabPatterns) {
    const tabBtn = dialog.getByRole('tab', { name: pattern })
    await tabBtn.click()
    await expect(tabBtn).toHaveAttribute('aria-selected', 'true')

    const rect = await dialog.evaluate(el => {
      const dlg = el.getBoundingClientRect()
      const bar = el.querySelector('.dialog-tabs')!.getBoundingClientRect()
      const tabs = Array.from(el.querySelectorAll<HTMLElement>('.dialog-tab')).map(t => t.getBoundingClientRect())
      return {
        dialogHeight: Math.round(dlg.height * 100) / 100,
        dialogTop: Math.round(dlg.top * 100) / 100,
        tabBarHeight: Math.round(bar.height * 100) / 100,
        tabBarTop: Math.round(bar.top * 100) / 100,
        tabWidths: tabs.map(r => r.width),
        tabHeights: tabs.map(r => Math.round(r.height * 100) / 100),
        tabTops: tabs.map(r => Math.round(r.top * 100) / 100),
      }
    })
    measurements.push(rect)
  }

  const baseline = measurements[0]
  expect(baseline.tabBarHeight).toBeGreaterThan(0)
  expect(baseline.dialogHeight).toBeGreaterThan(0)
  for (const m of measurements) {
    expect(m.dialogHeight).toBe(baseline.dialogHeight)
    expect(m.dialogTop).toBe(baseline.dialogTop)
    expect(m.tabBarHeight).toBe(baseline.tabBarHeight)
    expect(m.tabBarTop).toBe(baseline.tabBarTop)
    expect(m.tabWidths).toEqual(baseline.tabWidths)
    for (const h of m.tabHeights) expect(h).toBe(m.tabHeights[0])
    for (const t of m.tabTops) expect(t).toBe(m.tabTops[0])
  }

  // Verify keyboard navigation across tabs
  const firstTab = dialog.getByRole('tab', { name: /资料源/ })
  await firstTab.click()
  await firstTab.focus()
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByRole('tab', { name: /导入任务/ })).toHaveAttribute('aria-selected', 'true')
})

test('diagnostics distinguish automatic browser fallback from errors and preserve collapsible details', async ({ page }) => {
  const url = 'https://example.org/' + 'path/'.repeat(80)
  const entries = [
    { id: 1, level: 'info', code: 'browser_fallback', message: 'HTTP 521：' + url, created_at: '2026-01-01T00:00:00Z' },
    { id: 2, level: 'error', code: 'unexpected_code', message: '原始错误信息', created_at: '2026-01-03T00:00:00Z' },
    { id: 3, level: 'warning', code: 'fetch_retry', message: 'timeout', created_at: '2026-01-02T00:00:00Z' },
  ]
  const tasks = [
    { id: 'done-task', sourceId: 'd2l-zh', status: 'succeeded', progress: 100, updatedAt: '2026-01-02T00:00:00Z' },
    { id: 'active-task', sourceId: 'running-source', status: 'running', progress: 62, updatedAt: '2026-01-03T00:00:00Z' },
  ]
  await page.route('**/api/diagnostics', route => route.fulfill({ json: entries }))
  await page.route('**/api/metrics', route => route.fulfill({ json: { queueDepth: 1, workers: 2, errors: 0, tasks: 2 } }))
  await page.route('**/api/import', route => route.fulfill({ json: tasks }))
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const open = () => page.getByRole('tab', { name: /运行诊断/ }).click()
  await open()

  const panel = page.locator('.admin-panel')
  await expect(panel.locator('.overview')).toContainText('导入进行中')
  await expect(panel.locator('.overview-metrics')).toContainText('排队中')
  await expect(panel.locator('.overview-metrics')).toContainText('并发上限')
  await expect(panel.locator('.overview-metrics')).toContainText('历史错误')
  await expect(panel.locator('.overview-metrics')).toContainText('任务总数')

  // Completed task hides 100% progress bar; non-completed task shows slender progress bar + percentage
  const doneTask = panel.locator('.task-item').filter({ hasText: '动手学深度学习' })
  await expect(doneTask).toBeVisible()
  await expect(doneTask.locator('[role="progressbar"]')).toHaveCount(0)
  await expect(doneTask).not.toContainText('100%')

  const activeTask = panel.locator('.task-item').filter({ hasText: 'running-source' })
  await expect(activeTask.locator('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '62')
  await expect(activeTask).toContainText('62%')

  // Diagnostic records are sorted newest-first and collapse advice/URL/raw details by default
  const records = panel.locator('.diag-entry')
  await expect(records.locator('.diag-title')).toHaveText(['发生未识别的错误', '请求遇阻，已安排重试', '已自动切换到浏览器'])
  await expect(records.first().locator('.diag-raw')).toBeHidden()
  await expect(records.last().locator('.diag-advice')).toBeHidden()
  await expect(records.last().locator('.diag-url')).toBeHidden()

  // Clicking summary expands explanation, URL, and raw error details
  await records.first().locator('summary').click()
  await expect(records.first().getByText('unexpected_code · 原始错误信息')).toBeVisible()

  await records.last().locator('summary').click()
  await expect(records.last().locator('.diag-advice')).toBeVisible()
  await expect(records.last().locator('.diag-url')).toHaveAttribute('title', url)
  await expect(records.last().locator('.diag-url')).toHaveText(url)

  // Segmented filter capsule switches between all and warnings/errors only
  await panel.getByRole('button', { name: /仅告警与错误/ }).click()
  await expect(records).toHaveCount(2)
  await panel.getByRole('button', { name: /全部/ }).click()
  await expect(records).toHaveCount(3)

  // When only browser_fallback info remains and all tasks succeeded, overview reports healthy
  tasks.splice(1)
  entries.splice(1)
  await page.route('**/api/metrics', route => route.fulfill({ json: { queueDepth: 0, workers: 2, errors: 0, tasks: 1 } }))
  await page.getByRole('tab', { name: /资料源/ }).click()
  await open()
  await expect(panel.locator('.overview')).toContainText('当前无需处理')
  await panel.getByRole('button', { name: /仅告警与错误/ }).click()
  await expect(panel).toContainText('最近记录中没有告警或错误')

  entries.length = 0
  await page.getByRole('tab', { name: /资料源/ }).click()
  await open()
  await expect(panel).toContainText('暂无诊断记录')
})

test('diagnostics adapt across all 12 themes with borderless soft cards and independent scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const themes = ['light', 'eink', 'paper', 'mist', 'sage', 'rose', 'sepia', 'forest', 'dark', 'mocha', 'midnight', 'dusk']
  const manyTasks = Array.from({ length: 10 }, (_, i) => ({
    id: `t-${i}`,
    sourceId: i === 0 ? 'running-src' : `source-${i}`,
    status: i === 0 ? 'running' : i === 1 ? 'failed' : 'succeeded',
    progress: i === 0 ? 45 : i === 1 ? 20 : 100,
    updatedAt: `2026-01-${String(10 + i).padStart(2, '0')}T08:00:00Z`,
  }))
  const manyEntries = Array.from({ length: 18 }, (_, i) => ({
    id: i + 1,
    level: i % 4 === 0 ? 'error' : i % 3 === 0 ? 'warning' : 'info',
    code: i % 4 === 0 ? 'page_failed' : i % 3 === 0 ? 'fetch_retry' : 'browser_fallback',
    message: `detail ${i + 1} https://example.org/doc/${i + 1}`,
    created_at: `2026-01-${String(10 + i).padStart(2, '0')}T09:00:00Z`,
  }))
  await page.route('**/api/import', route => route.fulfill({ json: manyTasks }))
  await page.route('**/api/diagnostics', route => route.fulfill({ json: manyEntries }))
  await page.route('**/api/metrics', route => route.fulfill({ json: { queueDepth: 1, workers: 2, errors: 3, tasks: manyTasks.length } }))

  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await dialog.getByRole('tab', { name: /运行诊断/ }).click()
  await expect(dialog.locator('.diag-entry')).toHaveCount(18)

  for (const theme of themes) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t }, theme)
    const styles = await dialog.evaluate(el => {
      const overview = getComputedStyle(el.querySelector('.overview')!)
      const card = getComputedStyle(el.querySelector('.diag-card')!)
      const scroll = el.querySelectorAll<HTMLElement>('.diag-scroll')[1]
      const scrollStyle = getComputedStyle(scroll)
      return {
        overviewBorder: overview.borderTopWidth,
        cardBorder: card.borderTopWidth,
        cardBg: card.backgroundColor,
        overflowY: scrollStyle.overflowY,
        canScroll: scroll.scrollHeight > scroll.clientHeight,
      }
    })
    expect(styles.overviewBorder, `theme ${theme} overview border`).toBe('0px')
    expect(styles.cardBorder, `theme ${theme} card border`).toBe('0px')
    expect(styles.cardBg, `theme ${theme} card bg`).not.toBe('rgba(0, 0, 0, 0)')
    expect(styles.overflowY, `theme ${theme} scroll`).toBe('auto')
    expect(styles.canScroll, `theme ${theme} independent scroll`).toBe(true)
  }
})

test('diagnostics prioritize the latest task for each source over past failures', async ({ page }) => {
  const failed = { id: 'old', sourceId: 'd2l-zh', status: 'failed', progress: 10 }
  const tasks = [failed]
  await page.route('**/api/import', route => route.fulfill({ json: tasks }))
  await page.route('**/api/diagnostics', route => route.fulfill({ json: [] }))
  await page.route('**/api/metrics', route => route.fulfill({ json: { queueDepth: 0, workers: 2, errors: 1, tasks: tasks.length } }))
  const check = async (status: string) => {
    await page.goto('/')
    await page.getByRole('button', { name: '资料管理' }).click()
    await page.getByRole('tab', { name: /运行诊断/ }).click()
    await expect(page.locator('.admin-panel .overview')).toContainText(status)
  }
  await check('1 项导入待处理')
  tasks.unshift({ ...failed, id: 'new', status: 'waiting_login' })
  await check('等待验证')
  tasks[0].status = 'succeeded'
  await check('有历史错误')
})

test('source cards keep uniform fixed height, progressive fade mask only on overflow, and fixed toolbar over scrolling grid', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const longTitle = 'PixCake-AllQT 客户端架构全景指南（渲染管线与插件系统详解）'
  const longDesc =
    '全面梳理 PixCake-AllQT 桌面客户端的整体分层架构、跨平台 Qt/QML 渲染管线、AI 修图算子调度队列、多进程 IPC 通信协议、内存与显存生命周期管理，以及离线缓存、插件热加载与崩溃诊断体系的工程实践总结。'
  const mockSources = [
    {
      id: 'd2l-zh',
      name: '动手学深度学习',
      kind: 'book',
      description: '交互式深度学习教材与代码实践。',
      homepage: 'https://zh.d2l.ai/',
      imported: true,
    },
    {
      id: 'pixcake-long',
      name: longTitle,
      kind: 'book',
      description: longDesc,
      homepage: 'https://docs.example.com/pixcake-allqt/architecture/overview',
      imported: true,
    },
    {
      id: 'short-card',
      name: 'Rust 速查手册',
      kind: 'website',
      description: '',
      homepage: 'https://cheats.rs/',
      imported: false,
    },
    ...Array.from({ length: 9 }, (_, i) => ({
      id: `extra-src-${i}`,
      name: `扩展资料源 ${i + 1}`,
      kind: i % 2 === 0 ? 'course' : 'file',
      description: i % 3 === 0 ? longDesc : '简短说明文本。',
      homepage: `https://example.org/extra/${i + 1}`,
      imported: i % 2 === 0,
    })),
  ]

  await page.route('**/api/sources', route =>
    route.request().method() === 'GET' ? route.fulfill({ json: mockSources }) : route.continue(),
  )

  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.source-card')).toHaveCount(mockSources.length)

  // Verify uniform fixed height and aligned footers across cards in the first row
  const metrics = await dialog.evaluate(el => {
    const cards = Array.from(el.querySelectorAll<HTMLElement>('.source-card'))
    return cards.slice(0, 3).map(card => {
      const rect = card.getBoundingClientRect()
      const content = card.querySelector<HTMLElement>('.source-card-content')!
      const head = card.querySelector<HTMLElement>('.source-card-head')!
      const title = card.querySelector<HTMLElement>('.source-card-title')!
      const desc = card.querySelector<HTMLElement>('.source-card-desc')
      const badges = card.querySelector<HTMLElement>('.source-card-badges')!
      const footer = card.querySelector<HTMLElement>('.source-card-footer')!
      const contentStyle = getComputedStyle(content)
      const mask = contentStyle.maskImage !== 'none' ? contentStyle.maskImage : contentStyle.webkitMaskImage
      return {
        height: Math.round(rect.height * 100) / 100,
        top: Math.round(rect.top * 100) / 100,
        footerBottom: Math.round(footer.getBoundingClientRect().bottom * 100) / 100,
        overflowing: content.classList.contains('is-overflowing'),
        mask,
        titleAttr: title.getAttribute('title'),
        descAttr: desc?.getAttribute('title') ?? null,
        badgesRight: Math.round(badges.getBoundingClientRect().right * 100) / 100,
        headRight: Math.round(head.getBoundingClientRect().right * 100) / 100,
        badgesLeft: Math.round(badges.getBoundingClientRect().left * 100) / 100,
        titleRight: Math.round(title.getBoundingClientRect().right * 100) / 100,
        badgesWidth: Math.round(badges.getBoundingClientRect().width * 100) / 100,
      }
    })
  })

  // All three cards in row 1 have identical height and aligned footers
  expect(metrics[0].height).toBeGreaterThanOrEqual(190)
  expect(metrics[0].height).toBeLessThanOrEqual(220)
  expect(metrics[1].height).toBe(metrics[0].height)
  expect(metrics[2].height).toBe(metrics[0].height)
  expect(metrics[1].top).toBe(metrics[0].top)
  expect(metrics[2].top).toBe(metrics[0].top)
  expect(metrics[1].footerBottom).toBe(metrics[0].footerBottom)
  expect(metrics[2].footerBottom).toBe(metrics[0].footerBottom)

  // Long card gets progressive transparent fade mask; short cards stay crisp without mask
  expect(metrics[1].overflowing).toBe(true)
  expect(metrics[1].mask).toContain('linear-gradient')
  expect(metrics[0].overflowing).toBe(false)
  expect(metrics[0].mask).toBe('none')
  expect(metrics[2].overflowing).toBe(false)
  expect(metrics[2].mask).toBe('none')

  // Long title & description preserve full title attributes and badges are never squished
  expect(metrics[1].titleAttr).toBe(longTitle)
  expect(metrics[1].descAttr).toBe(longDesc)
  expect(metrics[1].badgesWidth).toBeGreaterThan(80)
  expect(metrics[1].badgesLeft).toBeGreaterThanOrEqual(metrics[1].titleRight - 1)
  expect(metrics[1].badgesRight).toBeLessThanOrEqual(metrics[1].headRight + 1)

  // Toolbar stays fixed while the card grid scrolls independently
  const scrollCheck = await dialog.evaluate(el => {
    const toolbar = el.querySelector<HTMLElement>('.source-toolbar')!
    const scroller = el.querySelector<HTMLElement>('.source-scroll')!
    const firstCard = el.querySelector<HTMLElement>('.source-card')!
    const toolbarTopBefore = Math.round(toolbar.getBoundingClientRect().top * 100) / 100
    const cardTopBefore = Math.round(firstCard.getBoundingClientRect().top * 100) / 100
    const canScroll = scroller.scrollHeight > scroller.clientHeight
    scroller.scrollTo({ top: 180, behavior: 'instant' })
    const toolbarTopAfter = Math.round(toolbar.getBoundingClientRect().top * 100) / 100
    const cardTopAfter = Math.round(firstCard.getBoundingClientRect().top * 100) / 100
    return { canScroll, toolbarTopBefore, toolbarTopAfter, cardTopBefore, cardTopAfter }
  })
  expect(scrollCheck.canScroll).toBe(true)
  expect(scrollCheck.toolbarTopAfter).toBe(scrollCheck.toolbarTopBefore)
  expect(scrollCheck.cardTopAfter).toBeLessThan(scrollCheck.cardTopBefore - 100)

  // Verify uniform height and mask across all 12 themes
  const themes = ['light', 'eink', 'paper', 'mist', 'sage', 'rose', 'sepia', 'forest', 'dark', 'mocha', 'midnight', 'dusk']
  for (const theme of themes) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t }, theme)
    const themeHeights = await dialog.evaluate(el =>
      Array.from(el.querySelectorAll<HTMLElement>('.source-card')).slice(0, 3).map(c => Math.round(c.getBoundingClientRect().height)),
    )
    expect(themeHeights, `theme ${theme}`).toEqual([themeHeights[0], themeHeights[0], themeHeights[0]])
  }
})

test('diagnostics manual clear uses inline confirmation, updates top status to healthy green, hides clear buttons, and stays synced with tasks tab', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  let tasks = [
    { id: 'done-1', sourceId: 'd2l-zh', status: 'succeeded', progress: 100, message: '导入完成', updatedAt: '2026-12-18T10:00:00Z' },
    { id: 'fail-1', sourceId: 'failed-src', status: 'failed', progress: 25, message: '导入失败', error: 'HTTP 502', updatedAt: '2026-12-18T11:00:00Z' },
  ]
  let entries = [
    { id: 101, level: 'error', code: 'import_failed', message: 'HTTP 502', created_at: '2026-12-18T11:00:00Z' },
    { id: 102, level: 'warning', code: 'fetch_retry', message: 'timeout', created_at: '2026-12-18T10:30:00Z' },
  ]

  await page.route('**/api/import', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: tasks })
    return route.continue()
  })
  await page.route('**/api/import/history', route => {
    if (route.request().method() === 'DELETE') {
      const removedIds = tasks.filter(t => !['queued', 'running', 'waiting_login', 'cancelling'].includes(t.status)).map(t => t.id)
      tasks = tasks.filter(t => ['queued', 'running', 'waiting_login', 'cancelling'].includes(t.status))
      return route.fulfill({ json: { cleared: removedIds.length, removedIds, remaining: tasks.length } })
    }
    return route.continue()
  })
  await page.route('**/api/diagnostics*', route => {
    if (route.request().method() === 'DELETE') {
      const cleared = entries.length
      entries = []
      return route.fulfill({ json: { cleared } })
    }
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: entries })
    }
    return route.continue()
  })
  await page.route('**/api/metrics', route =>
    route.fulfill({
      json: {
        queueDepth: 0,
        workers: 2,
        errors: entries.filter(e => e.level === 'error').length,
        warnings: entries.filter(e => e.level === 'warning').length,
        tasks: tasks.length,
        retentionDays: 7,
      },
    }),
  )

  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await dialog.getByRole('tab', { name: /运行诊断/ }).click()

  const panel = dialog.locator('.admin-panel')
  await expect(panel.locator('.overview')).toContainText('1 项导入待处理')
  await expect(panel.locator('.task-item')).toHaveCount(2)
  await expect(panel.locator('.diag-entry')).toHaveCount(2)
  await expect(dialog.getByRole('tab', { name: /导入任务/ }).locator('.dialog-tab-badge')).toHaveText('2')

  // Card headers remain single-line and uncluttered
  const headerHeights = await panel.evaluate(el =>
    Array.from(el.querySelectorAll<HTMLElement>('.diag-card-head')).map(h => Math.round(h.getBoundingClientRect().height)),
  )
  expect(headerHeights[0]).toBeLessThanOrEqual(56)
  expect(headerHeights[1]).toBeLessThanOrEqual(56)

  // Inline confirmation for clearing finished tasks: cancel keeps items intact, no alertdialog
  await panel.getByRole('button', { name: '清除已完成' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(panel.getByRole('button', { name: '确认清除' })).toBeVisible()
  await panel.getByRole('button', { name: '取消' }).click()
  await expect(panel.locator('.task-item')).toHaveCount(2)

  // Confirm clearing finished tasks
  await panel.getByRole('button', { name: '清除已完成' }).click()
  await panel.getByRole('button', { name: '确认清除' }).click()
  await expect(panel.locator('.task-item')).toHaveCount(0)
  await expect(panel).toContainText('暂无最近任务')
  await expect(panel).toContainText('7 天后自动清理')
  await expect(panel.getByRole('button', { name: '清除已完成' })).toHaveCount(0)
  // Tasks tab badge immediately reflects 0 with no ghost count
  await expect(dialog.getByRole('tab', { name: /导入任务/ }).locator('.dialog-tab-badge')).toHaveText('0')
  // Still warning because diagnostics errors remain
  await expect(panel.locator('.overview')).toContainText('有历史错误')

  // Inline confirmation for clearing diagnostics: cancel keeps entries intact
  await panel.getByRole('button', { name: '清空记录' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(panel.getByRole('button', { name: '确认清空' })).toBeVisible()
  await panel.getByRole('button', { name: '取消' }).click()
  await expect(panel.locator('.diag-entry')).toHaveCount(2)

  // Confirm clearing diagnostics -> top status immediately turns soft green '运行正常'
  await panel.getByRole('button', { name: '清空记录' }).click()
  await panel.getByRole('button', { name: '确认清空' }).click()
  await expect(panel.locator('.diag-entry')).toHaveCount(0)
  await expect(panel).toContainText('暂无诊断记录')
  await expect(panel.getByRole('button', { name: '清空记录' })).toHaveCount(0)
  await expect(panel.locator('.overview .soft-dot.is-overview')).toHaveAttribute('data-level', 'success')
  await expect(panel.locator('.overview')).toContainText('运行正常')
  await expect(panel.locator('.overview')).toContainText('当前无需处理')
  const metricValues = await panel.locator('.overview-metric-value').allTextContents()
  expect(metricValues).toEqual(['0', '2', '0', '0'])

  // Switching to Import Tasks tab shows consistent empty state
  await dialog.getByRole('tab', { name: /导入任务/ }).click()
  await expect(dialog).toContainText('暂无导入任务记录')

  // Verify 0px jump across all 5 tabs after clearing
  const tabPatterns = [/资料源/, /导入任务/, /回收站/, /运行诊断/, /MCP 服务/]
  const tops: number[] = []
  for (const pattern of tabPatterns) {
    await dialog.getByRole('tab', { name: pattern }).click()
    const top = await dialog.evaluate(el => Math.round(el.getBoundingClientRect().top * 100) / 100)
    tops.push(top)
  }
  for (const top of tops) expect(top).toBe(tops[0])
})

test('shelf groups CRUD, pin/unpin, move to shelf, source switcher grouping & cross-shelf search, 204px cards, 12 themes and 5-tab 0px jump', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')

  // Fail immediately if any native browser dialog (alert/confirm/prompt) ever opens
  let nativeDialogTriggered = false
  page.on('dialog', async dlg => {
    nativeDialogTriggered = true
    await dlg.dismiss()
  })

  // Open Library Manager and create two extra local books
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  const sidebar = dialog.locator('.shelf-sidebar')
  const baseCount = Number(await sidebar.locator('.shelf-item', { hasText: '全部资料' }).locator('.shelf-item-count').textContent())
  const totalCount = baseCount + 2

  await openNewSourceForm(page)
  await dialog.getByLabel('资料源名称').fill('PyTorch 源码精读与底层调度架构设计长标题测试')
  await dialog.getByRole('button', { name: '保存资料源', exact: true }).click()
  await expect(dialog.locator('.source-card', { hasText: 'PyTorch 源码精读' })).toBeVisible()

  await openNewSourceForm(page)
  await dialog.getByLabel('资料源名称').fill('Rust 异步运行时笔记')
  await dialog.getByRole('button', { name: '保存资料源', exact: true }).click()
  await expect(dialog.locator('.source-card', { hasText: 'Rust 异步运行时笔记' })).toBeVisible()

  await expect(sidebar.locator('.shelf-item', { hasText: '全部资料' }).locator('.shelf-item-count')).toHaveText(String(totalCount))
  await expect(sidebar.locator('.shelf-item', { hasText: '置顶常读' }).locator('.shelf-item-count')).toHaveText('0')
  await expect(sidebar.locator('.shelf-item', { hasText: '未分组' }).locator('.shelf-item-count')).toHaveText(String(totalCount))

  // Create shelf inline (no window.prompt)
  await sidebar.getByRole('button', { name: '新建书架' }).click()
  await sidebar.getByLabel('新书架名称').fill('深度学习')
  await sidebar.getByRole('button', { name: '创建', exact: true }).click()
  await expect(sidebar.locator('.shelf-row', { hasText: '深度学习' })).toBeVisible()
  // Newly created shelf is auto-selected and empty
  await expect(dialog.locator('.source-empty-state')).toContainText('这个书架还没有资料')

  // Create a second shelf
  await sidebar.getByRole('button', { name: '新建书架' }).click()
  await sidebar.getByLabel('新书架名称').fill('系统编程')
  await sidebar.getByRole('button', { name: '创建', exact: true }).click()
  await expect(sidebar.locator('.shelf-row', { hasText: '系统编程' })).toBeVisible()

  // Rename shelf inline (guard against v-for array ref focus TypeError)
  const renameErrors: string[] = []
  const onPageError = (err: Error) => renameErrors.push(err.message)
  page.on('pageerror', onPageError)
  const sysRow = sidebar.locator('.shelf-row', { hasText: '系统编程' })
  await sysRow.hover()
  await sysRow.getByRole('button', { name: '重命名「系统编程」' }).click()
  const renameInput = sidebar.getByLabel('重命名书架')
  await expect(renameInput).toBeFocused()
  expect(renameErrors).toEqual([])
  page.off('pageerror', onPageError)
  await renameInput.fill('系统与工程')
  await sidebar.getByRole('button', { name: '保存', exact: true }).click()
  await expect(sidebar.locator('.shelf-row', { hasText: '系统与工程' })).toBeVisible()

  // Switch back to 全部资料
  await sidebar.locator('.shelf-item', { hasText: '全部资料' }).click()
  await expect(dialog.locator('.source-card')).toHaveCount(totalCount)

  // Move 'PyTorch 源码精读...' to '深度学习' via card '...' menu
  const pytorchCard = dialog.locator('.source-card', { hasText: 'PyTorch 源码精读' })
  await pytorchCard.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: '深度学习' }).click()
  await expect(pytorchCard.locator('.source-card-shelf-tag')).toHaveText('深度学习')
  await expect(sidebar.locator('.shelf-row', { hasText: '深度学习' }).locator('.shelf-item-count')).toHaveText('1')
  await expect(sidebar.locator('.shelf-item', { hasText: '未分组' }).locator('.shelf-item-count')).toHaveText(String(totalCount - 1))

  // Move 'Rust 异步运行时笔记' to '系统与工程'
  const rustCard = dialog.locator('.source-card', { hasText: 'Rust 异步运行时笔记' })
  await rustCard.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: '系统与工程' }).click()
  await expect(rustCard.locator('.source-card-shelf-tag')).toHaveText('系统与工程')
  await expect(sidebar.locator('.shelf-item', { hasText: '未分组' }).locator('.shelf-item-count')).toHaveText(String(totalCount - 2))

  // Pin '动手学深度学习'
  const d2lCard = dialog.locator('.source-card', { hasText: '动手学深度学习' })
  await d2lCard.getByRole('button', { name: '置顶常读' }).click()
  await expect(d2lCard.getByRole('button', { name: '取消置顶' })).toHaveAttribute('aria-pressed', 'true')
  await expect(sidebar.locator('.shelf-item', { hasText: '置顶常读' }).locator('.shelf-item-count')).toHaveText('1')

  // Filter by 置顶常读
  await sidebar.locator('.shelf-item', { hasText: '置顶常读' }).click()
  await expect(dialog.locator('.source-card')).toHaveCount(1)
  await expect(dialog.locator('.source-card').first()).toContainText('动手学深度学习')

  // Filter by 深度学习 shelf
  await sidebar.locator('.shelf-item', { hasText: '深度学习' }).click()
  await expect(dialog.locator('.source-card')).toHaveCount(1)
  await expect(dialog.locator('.source-card').first()).toContainText('PyTorch 源码精读')

  // Back to 全部资料 and verify uniform 204px card height across all 12 themes
  await sidebar.locator('.shelf-item', { hasText: '全部资料' }).click()
  await expect(dialog.locator('.source-card')).toHaveCount(totalCount)

  const themes = ['light', 'eink', 'paper', 'mist', 'sage', 'rose', 'sepia', 'forest', 'dark', 'mocha', 'midnight', 'dusk']
  for (const theme of themes) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t }, theme)
    const check = await dialog.evaluate(el => {
      const side = getComputedStyle(el.querySelector('.shelf-sidebar')!)
      const heights = Array.from(el.querySelectorAll<HTMLElement>('.source-card')).map(c => Math.round(c.getBoundingClientRect().height))
      return { sideBorder: side.borderTopWidth, sideBg: side.backgroundColor, heights }
    })
    expect(check.sideBorder, `theme ${theme} sidebar borderless`).toBe('0px')
    expect(check.sideBg, `theme ${theme} sidebar soft bg`).not.toBe('rgba(0, 0, 0, 0)')
    expect(check.heights, `theme ${theme} uniform 204px cards`).toEqual(Array(totalCount).fill(204))
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'paper' })

  // Verify 0px jump across all 5 tabs with shelf sidebar active
  const tabPatterns = [/资料源/, /导入任务/, /回收站/, /运行诊断/, /MCP 服务/]
  const tabRects: Array<{ height: number; top: number }> = []
  for (const pattern of tabPatterns) {
    await dialog.getByRole('tab', { name: pattern }).click()
    tabRects.push(
      await dialog.evaluate(el => {
        const r = el.getBoundingClientRect()
        return { height: Math.round(r.height * 100) / 100, top: Math.round(r.top * 100) / 100 }
      }),
    )
  }
  for (const r of tabRects) {
    expect(r.height).toBe(tabRects[0].height)
    expect(r.top).toBe(tabRects[0].top)
  }

  // Close manager and verify SourceSwitcher dropdown grouping, pinning, collapse/expand, cross-shelf search, and width clamping
  await dialog.getByRole('button', { name: '返回阅读' }).click()
  await page.getByRole('button', { name: '切换资料源' }).click()
  const menu = page.getByRole('menu', { name: '资料源列表' })
  await expect(menu).toBeVisible()

  // Pinned section at top
  await expect(menu.locator('.source-dropdown-section.is-pinned')).toContainText('置顶常读')
  await expect(menu.locator('.source-dropdown-section.is-pinned')).toContainText('动手学深度学习')

  // Custom shelf sections exist and can collapse/expand
  const dlSection = menu.locator('.source-dropdown-section[data-group-id]', { hasText: '深度学习' })
  await expect(dlSection).toContainText('PyTorch 源码精读')
  await dlSection.locator('.source-dropdown-heading.is-collapsible').click()
  await expect(dlSection.getByRole('menuitemradio')).toHaveCount(0)

  // Cross-shelf search auto-expands collapsed group and finds the book
  await menu.getByLabel('筛选资料源').fill('PyTorch')
  await expect(menu.getByRole('menuitemradio', { name: /PyTorch 源码精读/ })).toBeVisible()
  await menu.getByLabel('筛选资料源').fill('')

  // Dropdown width never overflows its container and long title ellipsizes
  const overflowCheck = await menu.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const options = Array.from(el.querySelectorAll<HTMLElement>('.source-option'))
    return {
      overflowsX: el.scrollWidth > el.clientWidth + 1,
      allOptionsContained: options.every(o => o.getBoundingClientRect().right <= rect.right + 1),
    }
  })
  expect(overflowCheck.overflowsX).toBe(false)
  expect(overflowCheck.allOptionsContained).toBe(true)
  await page.keyboard.press('Escape')

  // Reopen manager: delete shelf '深度学习' via inline confirm -> book stays and returns to 未分组
  await page.getByRole('button', { name: '资料管理' }).click()
  await expect(dialog).toBeVisible()
  const dlRow = sidebar.locator('.shelf-row', { hasText: '深度学习' })
  await dlRow.hover()
  await dlRow.getByRole('button', { name: '删除「深度学习」' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(sidebar.locator('.shelf-delete-confirm')).toContainText('仅移除书架，书籍归回未分组')
  await sidebar.locator('.shelf-delete-confirm').getByRole('button', { name: '确认删除' }).click()
  await expect(sidebar.locator('.shelf-row', { hasText: '深度学习' })).toHaveCount(0)
  await expect(dialog.locator('.source-card', { hasText: 'PyTorch 源码精读' })).toBeVisible()
  await expect(dialog.locator('.source-card', { hasText: 'PyTorch 源码精读' }).locator('.source-card-shelf-tag')).toHaveCount(0)

  // Move 'Rust 异步运行时笔记' out of group via '...' menu
  await rustCard.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: /移出分组/ }).click()
  await expect(rustCard.locator('.source-card-shelf-tag')).toHaveCount(0)

  // Unpin '动手学深度学习'
  await d2lCard.getByRole('button', { name: '取消置顶' }).click()
  await expect(d2lCard.getByRole('button', { name: '置顶常读' })).toHaveAttribute('aria-pressed', 'false')
  await expect(sidebar.locator('.shelf-item', { hasText: '置顶常读' }).locator('.shelf-item-count')).toHaveText('0')

  expect(nativeDialogTriggered).toBe(false)
})

test('source kind dropdown lists 9 canonical kinds, auto-infers from URL/probe with manual lock, and preserves unknown kind', async ({ page }) => {
  await page.route('**/api/media/inspect', async route => {
    const body = route.request().postDataJSON() as { url?: string } | null
    const url = body?.url || ''
    if (url.includes('bilibili.com/video/BV1multi')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          url,
          kind: 'video',
          title: '合集课程示例',
          platform: 'bilibili',
          candidates: [],
          canHostLocally: true,
          videoProbe: {
            supported: true,
            platform: 'bilibili',
            url,
            title: '合集课程示例',
            isMultiPart: true,
            qualities: [{ qn: 64, label: '720P', shortLabel: '720P', width: 1280, height: 720, access: 'available', accessLabel: '可用', hasAudio: true, recommended: true }],
            episodes: [
              { id: 'ep1', index: 1, title: 'P1', duration: 60, url: `${url}?p=1`, isCurrent: true },
              { id: 'ep2', index: 2, title: 'P2', duration: 60, url: `${url}?p=2` },
            ],
          },
        }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        url,
        kind: 'article',
        title: '文章示例',
        platform: 'web',
        candidates: [],
        canHostLocally: false,
      }),
    })
  })

  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()

  await openNewSourceForm(page)
  const kindCombo = dialog.getByRole('combobox', { name: '类型' })
  await expect(kindCombo).toHaveText('笔记')

  // Open dropdown and verify all 9 canonical options
  await kindCombo.click()
  const options = page.getByRole('option')
  await expect(options).toHaveCount(9)
  for (const label of ['书籍', '课程', '论文', '文档', '文章', '视频', '音频', '笔记', '网站']) {
    await expect(page.getByRole('option', { name: new RegExp(label) })).toBeVisible()
  }
  await page.keyboard.press('Escape')

  // Sync URL inference: CSDN -> 文章, clearing -> 笔记
  const urlInput = dialog.getByLabel('在线地址')
  await urlInput.fill('https://blog.csdn.net/demo/category_1.html')
  await expect(kindCombo).toHaveText('文章')
  await urlInput.fill('')
  await expect(kindCombo).toHaveText('笔记')

  // Multi-episode video URL -> sync 视频 then async probe upgrades to 课程
  await urlInput.fill('https://www.bilibili.com/video/BV1multi')
  await expect(kindCombo).toHaveText('视频')
  await expect(kindCombo).toHaveText('课程', { timeout: 5000 })

  // Manual choice locks against subsequent URL edits
  await kindCombo.click()
  await page.getByRole('option', { name: /论文/ }).click()
  await expect(kindCombo).toHaveText('论文')
  await urlInput.fill('https://blog.csdn.net/demo/category_2.html')
  await expect(kindCombo).toHaveText('论文')

  await dialog.getByRole('button', { name: '取消', exact: true }).click()

  // Seed an unknown external kind ('thesis') via backend API and verify editing preserves it
  const createdResp = await page.request.post('/api/sources', {
    data: {
      source: {
        id: 'ext-thesis-src',
        name: '外部类型资料',
        homepage: '',
        description: '初版',
        kind: 'thesis',
        crawlPattern: '',
        enabled: true,
      },
    },
  })
  expect(createdResp.ok()).toBe(true)

  await page.reload()
  await page.getByRole('button', { name: '资料管理' }).click()
  const thesisCard = dialog.locator('.source-card', { hasText: '外部类型资料' })
  await expect(thesisCard).toBeVisible()
  await thesisCard.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: /编辑资料源/ }).click()
  await expect(dialog.getByRole('combobox', { name: '类型' })).toHaveText('thesis')
  await dialog.getByLabel('简介').fill('仅修改简介')
  await dialog.getByRole('button', { name: '保存资料源', exact: true }).click()
  await expect(dialog.locator('.source-form')).toBeHidden()
  await expect(thesisCard.locator('.source-card-desc')).toHaveText('仅修改简介')

  const sourcesResp = await page.request.get('/api/sources')
  const sourcesJson = (await sourcesResp.json()) as Array<{ id: string; kind: string; description: string }>
  const savedThesis = sourcesJson.find(s => s.id === 'ext-thesis-src')
  expect(savedThesis?.kind).toBe('thesis')
  expect(savedThesis?.description).toBe('仅修改简介')

  // Verify non-blank kind badge for unknown 'thesis' and search matching by Chinese kind name
  await expect(thesisCard.locator('.kind-tag')).toHaveText('thesis')
  const paperResp = await page.request.post('/api/sources', {
    data: {
      source: {
        id: 'paper-search-demo',
        name: 'Transformer 原始论文',
        homepage: '',
        description: '注意力机制',
        kind: 'paper',
        crawlPattern: '',
        enabled: true,
      },
    },
  })
  expect(paperResp.ok()).toBe(true)
  await page.reload()
  await page.getByRole('button', { name: '资料管理' }).click()
  const paperCard = dialog.locator('.source-card', { hasText: 'Transformer 原始论文' })
  await expect(paperCard.locator('.kind-tag')).toHaveText('论文')
  await dialog.getByLabel('搜索资料源').fill('论文')
  await expect(paperCard).toBeVisible()
  await expect(dialog.locator('.source-card', { hasText: '外部类型资料' })).toHaveCount(0)

  // Verify SourceSwitcher renders kind badge and filters by Chinese kind keyword
  await dialog.getByRole('button', { name: '返回阅读' }).click()
  await page.getByRole('button', { name: '切换资料源' }).click()
  const switcherMenu = page.getByRole('menu', { name: '资料源列表' })
  await expect(switcherMenu).toBeVisible()
  await switcherMenu.getByLabel('筛选资料源').fill('论文')
  const switcherPaper = switcherMenu.getByRole('menuitemradio', { name: /Transformer 原始论文/ })
  await expect(switcherPaper).toBeVisible()
  await expect(switcherPaper.locator('.kind-tag')).toHaveText('论文')
  await expect(switcherMenu.getByRole('menuitemradio', { name: /外部类型资料/ })).toHaveCount(0)
  await page.keyboard.press('Escape')

  // Verify mobile AppSelect bottom sheet renders 9 kind options with icons
  await page.getByRole('button', { name: '资料管理' }).click()
  await expect(dialog).toBeVisible()
  await openNewSourceForm(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await dialog.getByRole('combobox', { name: '类型' }).click()
  const sheet = page.getByTestId('app-select-sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('option')).toHaveCount(9)
  await expect(sheet.locator('.app-select-option-icon')).toHaveCount(9)
  await sheet.getByRole('option', { name: /音频/ }).click()
  await expect(dialog.getByRole('combobox', { name: '类型' })).toHaveText('音频')
})

test('failed non-active upload task with semantic kind triggers source list refresh', async ({ page }) => {
  let allowFail = false
  let taskFailed = false
  let refreshedAfterFail = false
  const uploadSource = {
    id: 'upload-fail-ghost',
    name: '上传失败文档',
    homepage: '',
    description: '',
    kind: 'docs',
    sourceOrigin: 'upload',
    crawlPattern: '',
    enabled: true,
    imported: false,
    createdAt: '2026-12-29T00:00:00Z',
    updatedAt: '2026-12-29T00:00:00Z',
  }
  const activeBook = {
    id: 'd2l-zh',
    name: '动手学深度学习',
    homepage: 'https://zh.d2l.ai/',
    description: '',
    kind: 'book',
    crawlPattern: '',
    enabled: true,
    imported: true,
    createdAt: '2026-12-29T00:00:00Z',
    updatedAt: '2026-12-29T00:00:00Z',
  }

  await page.route('**/api/sources', async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    if (taskFailed) refreshedAfterFail = true
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(taskFailed ? [activeBook] : [activeBook, uploadSource]),
    })
  })
  await page.route('**/api/import', async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    if (allowFail) taskFailed = true
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        taskFailed
          ? { id: 'task-fail-1', sourceId: uploadSource.id, status: 'failed', progress: 30, message: '文件导入失败', error: '坏文件' }
          : { id: 'task-fail-1', sourceId: uploadSource.id, status: 'running', progress: 30, message: '转换中' },
      ]),
    })
  })

  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const dialog = page.getByRole('dialog', { name: '资料管理' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.source-card', { hasText: '上传失败文档' })).toBeVisible()
  // Trigger running -> failed while dialog is already open and active source is d2l-zh
  refreshedAfterFail = false
  allowFail = true
  await expect.poll(() => refreshedAfterFail, { timeout: 6000 }).toBe(true)
  await expect(dialog.locator('.source-card', { hasText: '上传失败文档' })).toHaveCount(0)
})
