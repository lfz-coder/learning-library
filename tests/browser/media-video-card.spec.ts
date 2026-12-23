import { test, expect } from '@playwright/test'

test.describe('Protected video inspect notice and Koma external video link card', () => {
  test('desktop: displays concise protected-video notice in SourceForm and renders Koma video link card in reader', async ({ page }) => {
    const sourceId = 'protected-card-demo'
    await page.route('**/api/sources', route => route.fulfill({
      json: [{ id: sourceId, name: '受保护视频文章', homepage: 'https://site.example.com/watch/1', enabled: true }],
    }))
    await page.route('**/api/import', route => route.fulfill({ json: [] }))
    await page.route(`**/api/library/${sourceId}/chapters`, route => route.fulfill({
      json: {
        pages: [{
          id: 'p1',
          title: '外链卡片章节',
          sourceId,
          localPath: 'pages/p1.html',
          pageType: 'article',
          order: 1,
        }],
        trash: [],
      },
    }))
    await page.route(`**/content/${sourceId}/pages/p1.html`, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
        <article>
          <h1>外链卡片章节</h1>
          <p>正文内容说明。</p>
          <div class="koma-video-link-card" data-video-card="true" role="region" aria-label="原视频外链">
            <div class="koma-video-link-card__body">
              <span class="koma-video-link-card__badge">原视频外链</span>
              <strong class="koma-video-link-card__title">示例受保护视频</strong>
              <span class="koma-video-link-card__host">site.example.com</span>
            </div>
            <div class="koma-video-link-card__actions">
              <a class="koma-video-link-card__action" href="https://player.example.com/v/1" target="_blank" rel="noopener noreferrer">打开原视频 ↗</a>
              <a class="koma-video-link-card__origin" href="https://site.example.com/watch/1" target="_blank" rel="noopener noreferrer">原页观看</a>
            </div>
          </div>
        </article>
      `,
    }))
    await page.route('**/api/media/inspect', route => route.fulfill({
      json: {
        url: 'https://site.example.com/watch/protected',
        finalUrl: 'https://site.example.com/watch/protected',
        kind: 'article',
        title: '受保护视频页',
        platform: 'web',
        candidates: [],
        videoProbe: null,
        canHostLocally: false,
        protectedMedia: true,
        embedUrl: 'https://player.example.com/v/1',
        reason: '该视频受站点保护，暂无法离线保存；将按网页导入并保留原视频外链卡片',
      },
    }))

    await page.goto('/')
    const card = page.locator('.snapshot .koma-video-link-card[data-video-card="true"]')
    await expect(card).toBeVisible()
    await expect(card.locator('.koma-video-link-card__badge')).toHaveText('原视频外链')
    await expect(card.locator('.koma-video-link-card__title')).toHaveText('示例受保护视频')
    await expect(card.locator('.koma-video-link-card__action')).toHaveAttribute('target', '_blank')
    await expect(card.locator('.koma-video-link-card__origin')).toHaveAttribute('href', 'https://site.example.com/watch/1')

    // Open SourceForm and inspect protected URL
    await page.getByRole('button', { name: '资料管理', exact: true }).click()
    const addBtn = page.getByRole('button', { name: '添加资料', exact: true })
    await addBtn.click()
    if ((await addBtn.getAttribute('aria-haspopup')) === 'menu') {
      await page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ }).click()
    }
    await page.getByLabel(/在线地址/).fill('https://site.example.com/watch/protected')
    await page.getByRole('button', { name: /智能识别/ }).click()

    const banner = page.locator('.media-inspect-banner[data-protected="true"]')
    await expect(banner).toBeVisible()
    await expect(banner.locator('.media-inspect-badge')).toHaveText('受保护视频')
    await expect(banner).toContainText('该视频受站点保护，暂无法离线保存')
  })

  test('mobile viewport (390x844): video link card renders cleanly without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const sourceId = 'protected-card-mobile'
    await page.route('**/api/sources', route => route.fulfill({
      json: [{ id: sourceId, name: '移动端外链卡片', homepage: 'https://site.example.com/m/1', enabled: true }],
    }))
    await page.route('**/api/import', route => route.fulfill({ json: [] }))
    await page.route(`**/api/library/${sourceId}/chapters`, route => route.fulfill({
      json: {
        pages: [{
          id: 'pm1',
          title: '移动端章节',
          sourceId,
          localPath: 'pages/pm1.html',
          pageType: 'article',
          order: 1,
        }],
        trash: [],
      },
    }))
    await page.route(`**/content/${sourceId}/pages/pm1.html`, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
        <article>
          <h1>移动端章节</h1>
          <div class="koma-video-link-card" data-video-card="true" role="region" aria-label="原视频外链">
            <div class="koma-video-link-card__body">
              <span class="koma-video-link-card__badge">原视频外链</span>
              <strong class="koma-video-link-card__title">超长标题测试视频用于验证移动端自适应折行与无横向溢出效果</strong>
              <span class="koma-video-link-card__host">site.example.com</span>
            </div>
            <div class="koma-video-link-card__actions">
              <a class="koma-video-link-card__action" href="https://player.example.com/m/1" target="_blank" rel="noopener noreferrer">打开原视频 ↗</a>
              <a class="koma-video-link-card__origin" href="https://site.example.com/m/1" target="_blank" rel="noopener noreferrer">原页观看</a>
            </div>
          </div>
        </article>
      `,
    }))

    await page.goto('/')
    const card = page.locator('.snapshot .koma-video-link-card[data-video-card="true"]')
    await expect(card).toBeVisible()
    const box = await card.boundingBox()
    expect(box).not.toBeNull()
    expect((box?.width ?? 999)).toBeLessThanOrEqual(390)
  })
})
