import { test, expect } from '@playwright/test'

test.describe('v0.9.0 Media Selector, yt-dlp Status, and Public Audio Playback', () => {
  test('desktop: multi-stream selector, yt-dlp read-only status, and public audio chapter without layout shift', async ({ page }) => {
    const sourceId = 'audio-podcast-demo'
    await page.route('**/api/sources', route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          json: [{ id: sourceId, name: '公开播客课程', homepage: 'https://podcast.example.com/ep1', enabled: true }],
        })
      }
      return route.fulfill({ status: 201, json: { id: 'saved-stream', name: 'saved', enabled: true } })
    })
    await page.route('**/api/import', route => route.fulfill({ json: [] }))
    await page.route('**/api/media/tools-status', route => route.fulfill({
      json: { ytDlp: { available: true, version: '2025.09.26' }, ffmpeg: { available: true } },
    }))
    await page.route(`**/api/library/${sourceId}/chapters`, route => route.fulfill({
      json: {
        pages: [{
          id: 'ep1',
          title: '第 1 期：深度学习播客',
          sourceId,
          localPath: 'pages/ep1.html',
          pageType: 'article',
          order: 1,
        }],
        trash: [],
      },
    }))
    await page.route(`**/content/${sourceId}/pages/ep1.html`, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
        <article>
          <h1>第 1 期：深度学习播客</h1>
          <audio controls preload="metadata" src="/content/${sourceId}/assets/ep1.mp3"></audio>
          <p class="import-meta">来源：<a href="https://podcast.example.com/ep1">https://podcast.example.com/ep1</a></p>
        </article>
      `,
    }))
    await page.route('**/api/media/inspect', async route => {
      const body = route.request().postDataJSON() as { url?: string }
      if (body?.url?.includes('multi')) {
        return route.fulfill({
          json: {
            url: body.url,
            finalUrl: body.url,
            kind: 'video',
            title: '多流课程页',
            platform: 'html5',
            canHostLocally: true,
            candidates: [
              {
                kind: 'video',
                url: 'https://cdn.example.com/lecture-main.mp4',
                ext: '.mp4',
                label: '页面视频 (MP4)',
                streamType: 'direct',
                sourceHint: '页面媒体',
                confidence: 94,
              },
              {
                kind: 'audio',
                url: 'https://cdn.example.com/lecture-podcast.m4a',
                ext: '.m4a',
                label: '音频播客版 (M4A)',
                streamType: 'direct',
                sourceHint: '音频链接',
                confidence: 84,
              },
              {
                kind: 'video',
                url: 'https://cdn.example.com/ads/preroll.mp4',
                ext: '.mp4',
                label: '页面视频 (MP4)',
                streamType: 'direct',
                sourceHint: '疑似片段',
                confidence: 39,
              },
            ],
            videoProbe: null,
            reason: '已在页面中探测到 3 条可用媒体流',
          },
        })
      }
      return route.fulfill({
        json: {
          url: body?.url || '',
          kind: 'audio',
          title: '单源音频',
          platform: 'direct',
          canHostLocally: true,
          candidates: [
            { kind: 'audio', url: 'https://cdn.example.com/single.mp3', ext: '.mp3', label: '直链音频 (MP3)', streamType: 'direct' },
          ],
          videoProbe: null,
          reason: '已识别为音频直链（MP3）',
        },
      })
    })

    await page.goto('/')

    // 1. Public audio chapter renders cleanly in reader
    const audioEl = page.locator('.snapshot audio[controls]')
    await expect(audioEl).toBeVisible()

    // 2. ReadingSettings displays read-only yt-dlp status without layout jump
    await page.getByRole('button', { name: '阅读设置', exact: true }).click()
    const statusRow = page.getByTestId('ytdlp-status-row')
    await expect(statusRow).toBeVisible()
    await expect(statusRow).toContainText('已就绪（2025.09.26）')
    await page.keyboard.press('Escape')

    // 3. SourceForm hides multi-stream selector for single source, shows it for multi-stream
    await page.getByRole('button', { name: '资料管理', exact: true }).click()
    const addBtn = page.getByRole('button', { name: '添加资料', exact: true })
    await addBtn.click()
    if ((await addBtn.getAttribute('aria-haspopup')) === 'menu') {
      await page.getByRole('menuitem', { name: /新建在线 \/ 空白资料源/ }).click()
    }

    const urlInput = page.getByLabel(/在线地址/)
    await urlInput.fill('https://cdn.example.com/single.mp3')
    await page.getByRole('button', { name: /智能识别/ }).click()
    await expect(page.getByTestId('media-stream-selector')).toHaveCount(0)
    await expect(page.locator('.source-form .media-inspect-banner')).toHaveCount(1)
    await expect(page.locator('.source-form .video-probe-note')).toHaveCount(0)

    await urlInput.fill('https://course.example.com/multi')
    await page.getByRole('button', { name: /智能识别/ }).click()
    const selector = page.getByTestId('media-stream-selector')
    await expect(selector).toBeVisible()
    // Detected stream hint must appear exactly once (no duplicate banner or video-probe-note)
    await expect(page.locator('.source-form .media-inspect-banner')).toHaveCount(0)
    await expect(page.locator('.source-form .video-probe-note')).toHaveCount(0)
    const formText = (await page.locator('.source-form').textContent()) ?? ''
    expect(formText.match(/已在页面中探测到 3 条可用媒体流/g)).toHaveLength(1)
    const radios = selector.getByRole('radio')
    await expect(radios).toHaveCount(3)
    await expect(radios.nth(0)).toHaveAttribute('aria-checked', 'true')
    await radios.nth(1).click()
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true')
    await expect(radios.nth(1)).toContainText('音频')
    await expect(radios.nth(2)).toContainText('疑似片段')

    const audioUrl = 'https://soundcloud.com/example/track'
    await page.route('**/api/media/inspect', route => route.fulfill({ json: {
      url: audioUrl, kind: 'audio', platform: 'soundcloud', title: '音频格式',
      candidates: ['mp3', 'm4a'].map(formatId => ({
        kind: 'audio', url: audioUrl, streamType: 'ytdlp', formatId, label: formatId,
      })),
    } }))
    await urlInput.fill(audioUrl)
    await page.getByRole('button', { name: /智能识别/ }).click()
    await expect(radios).toHaveCount(2)
    await radios.nth(1).click()
    await expect(radios.nth(0)).toHaveAttribute('aria-checked', 'false')
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true')
  })

  test('mobile viewport (390x844): audio player and multi-stream selector have zero horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const sourceId = 'audio-mobile-demo'
    await page.route('**/api/sources', route => route.fulfill({
      json: [{ id: sourceId, name: '移动端播客', homepage: 'https://podcast.example.com/m1', enabled: true }],
    }))
    await page.route('**/api/import', route => route.fulfill({ json: [] }))
    await page.route('**/api/media/tools-status', route => route.fulfill({
      json: { ytDlp: { available: false, version: '' }, ffmpeg: { available: false } },
    }))
    await page.route(`**/api/library/${sourceId}/chapters`, route => route.fulfill({
      json: {
        pages: [{
          id: 'm1',
          title: '移动端播客章节',
          sourceId,
          localPath: 'pages/m1.html',
          pageType: 'article',
          order: 1,
        }],
        trash: [],
      },
    }))
    await page.route(`**/content/${sourceId}/pages/m1.html`, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
        <article>
          <h1>移动端播客章节</h1>
          <audio controls preload="metadata" src="/content/${sourceId}/assets/m1.mp3"></audio>
        </article>
      `,
    }))

    await page.goto('/')
    const audioEl = page.locator('.snapshot audio[controls]')
    await expect(audioEl).toBeVisible()
    const box = await audioEl.boundingBox()
    expect(box).not.toBeNull()
    expect(box?.width ?? 999).toBeLessThanOrEqual(390)

    const reason = '已在页面中探测到 2 条可用媒体流'
    await page.route('**/api/media/inspect', route => route.fulfill({ json: {
      kind: 'video', platform: 'html5', reason, canHostLocally: true,
      candidates: [1, 2].map(n => ({ kind: 'video', url: `https://cdn.example.com/${n}.mp4`, label: `视频 ${n}`, streamType: 'direct' })),
    } }))
    await page.locator('.mobile-bottom-nav').getByRole('button', { name: '资料' }).click()
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await page.getByRole('menuitem', { name: /新建在线/ }).click()
    await page.getByLabel(/在线地址/).fill('https://course.example.com/multi')
    await page.getByRole('button', { name: /智能识别/ }).click()
    await expect(page.getByText(reason, { exact: true })).toHaveCount(1)
    const selector = page.getByTestId('media-stream-selector')
    await expect(selector.getByRole('radio')).toHaveCount(2)
    expect(await selector.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true)
  })
})
