import { test, expect } from '@playwright/test'

test('a login pause shows completed chapters even when the first progress update was missed', async ({ page }) => {
  const sourceId = 'pause'
  let waiting = false
  let reads = 0
  await page.route('**/api/sources', route => route.fulfill({ json: [
    { id: sourceId, name: '导入中', homepage: 'https://example.org/catalog', enabled: true },
  ] }))
  await page.route('**/api/import', route => route.fulfill({ json: [{
    id: 'paused', sourceId, status: waiting ? 'waiting_login' : 'running',
    progress: waiting ? 20 : 0, message: waiting ? '请在导入浏览器中登录' : '正在抓取资料源',
  }] }))
  await page.route('**/api/library/pause/chapters', route => {
    reads++
    return route.fulfill({ json: {
      pages: waiting ? [{
        id: 'one', title: '已保存的一章', sourceId, localPath: 'one.html', pageType: 'article', order: 0,
      }] : [], trash: [],
    } })
  })
  await page.route('**/content/pause/one.html', route => route.fulfill({ body: '<article>第一章内容</article>' }))
  await page.goto('/')
  await expect(page.locator('.reading-main .import-status')).toContainText('正在抓取资料源')
  await expect.poll(() => reads).toBeGreaterThan(0)
  waiting = true
  await expect(page.locator('.reading-main .import-status')).toContainText('等待登录或验证')
  await expect(page.locator('.snapshot')).toContainText('第一章内容')
  await expect(page.locator('.tree-title')).toHaveText('已保存的一章')
})

test('browser import prompts for login, cancels, retries and shows the rendered chapter', async ({ page, request }) => {
  test.setTimeout(55_000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const sourceName = '会话导入测试'
  await page.goto('/')
  await button('资料管理').click()
  const addBtn = button('添加资料')
  await addBtn.click()
  if ((await addBtn.getAttribute('aria-haspopup')) === 'menu') {
    await page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ }).click()
  }
  await page.getByLabel('资料源名称').fill(sourceName)
  await page.getByLabel(/在线地址/).fill(new URL('/import-fixture/catalog', page.url()).href)
  await page.getByText('抓取高级设置').click()
  await page.getByRole('combobox', { name: '导入方式' }).click()
  await page.getByRole('option', { name: '浏览器会话' }).click()
  await button('保存资料源').click()
  await expect(page.locator('.source.active .source-card-title')).toHaveText(sourceName)
  await button('返回阅读').click()
  await expect(page.getByText(/在线预览失败/)).toContainText('完成登录或验证', { timeout: 10_000 })
  await button('开始在线导入').click()
  const readerStatus = page.locator('.reading-main .import-status')
  await expect(readerStatus).toContainText('等待登录或验证', { timeout: 10_000 })
  await expect(readerStatus).toContainText('我已登录，继续导入')
  await expect(readerStatus).toContainText('最多等待')
  await expect(readerStatus).toContainText('5 分钟')
  const cached = await page.evaluate(() => JSON.parse(localStorage.getItem('learning-library:import-tasks') || '[]'))
  expect(cached.find((task: { status: string }) => task.status === 'waiting_login')).not.toHaveProperty('source')
  const waiting = await request.get('/api/import')
  const etag = waiting.headers().etag
  expect(etag).toBeTruthy()
  const unchanged = await request.get('/api/import', { headers: { 'If-None-Match': etag } })
  expect(unchanged.status()).toBe(304)
  await page.reload()
  await expect(page.locator('.reading-main .import-status')).toContainText('等待登录或验证')
  await readerStatus.getByRole('button', { name: '取消导入' }).click()
  await button('资料管理').click()
  await page.getByRole('tab', { name: /导入任务/ }).click()
  const record = page.locator('.task-card').filter({ hasText: sourceName })
  await expect(record).toContainText('已取消', { timeout: 8_000 })
  const cancelled = await request.get('/api/import', { headers: { 'If-None-Match': etag } })
  expect(cancelled.status()).toBe(200)
  expect(cancelled.headers().etag).not.toBe(etag)
  const delta = await request.get('/api/import', { headers: { 'If-None-Match': etag, 'X-Import-Delta': '1' } })
  expect(delta.headers().etag).toBe(cancelled.headers().etag)
  const changes = await delta.json()
  expect(changes.updated).toHaveLength(1)
  expect(changes.updated[0].status).toBe('cancelled')
  expect(changes.removed).toEqual([])
  await record.getByRole('button', { name: '重试' }).click()
  await expect(record).toContainText('等待登录或验证', { timeout: 10_000 })
  await expect(record.getByRole('button', { name: '删除记录' })).toHaveCount(0)
  await expect(record.getByRole('button', { name: '取消导入' })).toBeVisible()
  await request.get('/import-fixture/verify')
  await expect(record).toContainText('导入完成', { timeout: 10_000 })
  await expect(record).toContainText('100%')
  await button('返回阅读').click()
  await expect(page.locator('.snapshot')).toContainText('异步正文已加载')
  await expect(page.locator('.tree-title')).toHaveText('会话测试章节')
  await expect(readerStatus).toHaveCount(0)
})

test('another window can remove history and resume an import during incremental polling', async ({ page }) => {
  const original = { id: 'old', sourceId: 'd2l-zh', status: 'failed', message: '过期记录', progress: 0 }
  const active = { id: 'new', sourceId: 'd2l-zh', status: 'running', message: '读取目录', progress: 5 }
  const unrelated = { id: 'other', sourceId: 'other', status: 'succeeded', message: '其他资料已完成', progress: 100 }
  let changed = false
  await page.route('**/api/import', route => {
    const headers = route.request().headers()
    if (!changed) return route.fulfill({ json: [active, original, unrelated], headers: { ETag: '"first"' } })
    if (headers['if-none-match'] === '"second"') return route.fulfill({ status: 304 })
    if (headers['if-none-match'] !== '"first"' || headers['x-import-delta'] !== '1') return route.fulfill({ status: 400 })
    return route.fulfill({
      json: { updated: [{ ...active, status: 'waiting_login', message: '等待作者验证' }], removed: [original.id] },
      headers: { ETag: '"second"' },
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  await page.getByRole('tab', { name: /导入任务/ }).click()
  const tasks = page.locator('.task-list')
  await expect(tasks).toContainText('过期记录')
  changed = true
  await expect(tasks).toContainText('等待作者验证')
  await expect(tasks).not.toContainText('过期记录')
  await expect(tasks).toContainText('其他资料已完成')
  await expect(tasks.locator('.task-card')).toHaveCount(2)
})

test('the source card resumes the latest interrupted task and keeps a fresh import available', async ({ page }) => {
  const source = { id: 'interrupted', name: '断点续传', homepage: 'https://example.org/', enabled: true }
  const task = { id: 'current', sourceId: source.id, status: 'needs_reimport', progress: 5, message: '等待登录超时' }
  const earlier = { ...task, id: 'older', status: 'cancelled' }
  const requests: string[] = []
  await page.route('**/api/sources', route => route.fulfill({ json: [source] }))
  await page.route('**/api/library/interrupted/chapters', route => route.fulfill({ json: { pages: [], trash: [] } }))
  await page.route('**/api/sources/interrupted/live-preview', route => route.fulfill({ status: 502, json: { error: '请登录' } }))
  await page.route('**/api/import**', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: [task, earlier] })
    requests.push(request.method() + ' ' + new URL(request.url()).pathname)
    Object.assign(task, { status: 'running', message: '正在校验已保存的章节' })
    return route.fulfill({ status: 202, json: task })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '资料管理' }).click()
  const card = page.locator('.source-card').filter({ hasText: source.name })
  await expect(card.getByRole('button', { name: '继续导入' })).toBeVisible()
  await card.getByRole('button', { name: '更多操作' }).click()
  await expect(page.getByRole('menuitem', { name: /重新导入/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await card.getByRole('button', { name: '继续导入' }).click()
  await expect(page.locator('.task-list')).toContainText('正在校验已保存的章节')
  expect(requests).toEqual(['PUT /api/import/current/retry'])
})

test('live preview sanitizes captured markup and reports a dependency error in the reader', async ({ page }) => {
  await page.route('**/api/sources', route => route.fulfill({ json: [
    { id: 'preview', name: '预览', kind: 'website', homepage: 'https://example.org/', enabled: true },
  ] }))
  await page.route('**/api/library/preview/chapters', route => route.fulfill({ json: { pages: [], trash: [] } }))
  await page.route('**/api/sources/preview/live-preview', route => route.fulfill({ json: {
    title: '预览', html: '<main onclick="alert(1)"><p>预览正文</p><iframe src="/"></iframe></main>',
  } }))
  await page.route('**/api/import', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 503, json: { error: '浏览器导入需要 Chromium' } })
    : route.fulfill({ json: [] }))
  await page.goto('/')
  await expect(page.locator('.snapshot')).toContainText('预览正文')
  await expect(page.locator('.snapshot iframe, .snapshot [onclick]')).toHaveCount(0)
  await page.getByRole('button', { name: '导入到本地' }).click()
  await expect(page.locator('.reading-main [role=alert]')).toContainText('浏览器导入需要 Chromium')
})

test('switching sources cancels a pending Chromium preview on the server', async ({ page, request, baseURL }) => {
  const homepage = new URL('/import-fixture/slow', baseURL).href
  const source = { id: 'slow-preview', name: '慢速预览', homepage, importMode: 'browser', timeout: 15 }
  const saved = await request.post('/api/sources', { data: { source } })
  expect(saved.ok()).toBeTruthy()
  const active = async () => {
    const response = await request.get('/import-fixture/preview-active')
    return (await response.json()).active
  }
  await page.goto('/')
  await page.getByRole('button', { name: '切换资料源' }).click()
  await page.getByRole('menuitemradio', { name: /慢速预览/ }).click()
  await expect.poll(active).toBe(true)
  await page.getByRole('button', { name: '切换资料源' }).click()
  await page.getByRole('menuitemradio', { name: /动手学深度学习/ }).click()
  await expect.poll(active, { timeout: 5_000 }).toBe(false)
  await expect(page.locator('.snapshot')).toContainText('一段选文')
})

test('retrying a failed article preview keeps the article URL and switching sources clears it', async ({ page }) => {
  const home = 'https://blog.csdn.net/author/category_12.html'
  const target = 'https://writer.blog.csdn.net/article/details/34'
  const attempts: string[] = []
  await page.route('**/api/sources', route => route.fulfill({ json: [
    { id: 'column', name: '专栏预览', kind: 'website', homepage: home, enabled: true },
    { id: 'other', name: '另一个资料源', kind: 'website', homepage: 'https://example.org/', enabled: true },
  ] }))
  await page.route('**/api/library/*/chapters', route => route.fulfill({ json: { pages: [], trash: [] } }))
  await page.route('**/api/sources/column/live-preview*', route => {
    const url = new URL(route.request().url()).searchParams.get('url')
    if (!url) return route.fulfill({ json: {
      title: '专栏目录', url: home, html: '<a href="' + target + '">阅读文章</a>', previewLinks: [target],
    } })
    attempts.push(url)
    if (attempts.length === 1) return route.fulfill({ status: 502, json: { error: '文章暂时不可用' } })
    return route.fulfill({ json: { title: '文章', url, html: '<article>正文已经恢复</article>' } })
  })
  await page.route('**/api/sources/other/live-preview', route =>
    route.fulfill({ json: { title: '新资料', html: '<article>新资料的内容</article>' } }))
  await page.goto('/')
  await page.getByRole('link', { name: '阅读文章' }).click()
  await expect(page.getByText('文章暂时不可用')).toBeVisible()
  await expect(page.getByRole('link', { name: '浏览器打开原文' })).toHaveAttribute('href', target)
  await page.getByRole('button', { name: '重试预览' }).click()
  await expect(page.locator('.snapshot')).toContainText('正文已经恢复')
  expect(attempts).toEqual([target, target])
  await page.getByRole('button', { name: '切换资料源' }).click()
  await page.getByRole('menuitemradio', { name: /另一个资料源/ }).click()
  await expect(page.locator('.snapshot')).toContainText('新资料的内容')
  await expect(page.getByRole('link', { name: '原网页' })).toHaveAttribute('href', 'https://example.org/')
})
