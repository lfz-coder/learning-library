import { fetchMobileRemoteMedia } from '../src/lib/backend/mobileMediaInspect.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { strToU8 } from 'fflate'

import { runMigrations } from '../src/lib/backend/migrations.ts'
import { LocalBackendRouter } from '../src/lib/backend/localRouter.ts'
import {
  classifyBilibiliQualities,
  evaluateQualityDecision,
  extractBilibiliEpisodes,
  parseBilibiliUrl,
} from '../src/lib/backend/mobileVideoImport.ts'
import { extractArticleFromHtml } from '../src/lib/backend/mobileWebImport.ts'

class NodeSqliteExecutor {
  constructor() {
    this.db = new DatabaseSync(':memory:')
    this.inTx = false
  }
  async execute(sql) {
    this.db.exec(sql)
  }
  async run(sql, params = []) {
    const res = this.db.prepare(sql).run(...params)
    return {
      changes: Number(res.changes ?? 0),
      lastId: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
    }
  }
  async query(sql, params = []) {
    return this.db.prepare(sql).all(...params)
  }
  async transaction(fn) {
    if (this.inTx) return fn()
    this.inTx = true
    this.db.exec('BEGIN')
    try {
      const r = await fn()
      this.db.exec('COMMIT')
      return r
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    } finally {
      this.inTx = false
    }
  }
}

class MemoryFileStore {
  constructor() {
    this.files = new Map()
  }
  async writeText(relPath, content) {
    this.files.set(relPath, strToU8(content))
  }
  async writeBytes(relPath, data) {
    this.files.set(relPath, new Uint8Array(data))
  }
  async readText(relPath) {
    const buf = this.files.get(relPath)
    return buf ? new TextDecoder().decode(buf) : null
  }
  async readBytes(relPath) {
    return this.files.get(relPath) ?? null
  }
  async exists(relPath) {
    return this.files.has(relPath)
  }
  async deletePath(relPath) {
    for (const k of Array.from(this.files.keys())) {
      if (k === relPath || k.startsWith(relPath + '/')) this.files.delete(k)
    }
  }
  toPublicUrl(relPath) {
    return `https://localhost/_capacitor_file_/content/${relPath}`
  }
}

function makeMockBiliScraper(fs, state = {}) {
  const calls = {
    loginDialogs: 0,
    foregroundStarts: 0,
    foregroundStops: 0,
    cancelledTasks: [],
    muxCalls: [],
    renderCalls: 0,
  }
  const cookies = { ...(state.cookies || {}) }

  const scraper = {
    calls,
    cookies,
    async getCookies() {
      return {
        cookieHeader: Object.entries(cookies)
          .map(([k, v]) => `${k}=${v}`)
          .join('; '),
        cookies: { ...cookies },
      }
    },
    async openLoginDialog(opts) {
      calls.loginDialogs++
      if (state.onLoginDialog) {
        return state.onLoginDialog(opts, cookies)
      }
      // By default return cancelled so caller tests banner actions (confirm-login / fallback-quality / cancel)
      return { confirmed: false, cancelled: true, cookieHeader: '', cookies: {} }
    },
    async httpGet(opts) {
      if (state.onHttpGet) {
        const custom = await state.onHttpGet(opts, cookies)
        if (custom) return custom
      }
      const url = opts.url
      if (url.includes('/x/web-interface/nav')) {
        const loggedIn = Boolean(cookies.SESSDATA)
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          bytes: 120,
          body: JSON.stringify({
            code: 0,
            data: {
              isLogin: loggedIn,
              vipStatus: state.isVip ? 1 : 0,
              uname: loggedIn ? 'tester' : '',
            },
          }),
        }
      }
      if (url.includes('/x/web-interface/view')) {
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          bytes: 300,
          body: JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV1Ha4y1v7Kp',
              aid: 123456,
              cid: 1001,
              title: '测试多P教程',
              desc: '视频简介内容',
              duration: 120,
              pic: 'http://i0.hdslb.com/bfs/archive/cover.jpg',
              owner: { name: 'UP主' },
              pages: state.multiPart
                ? [
                    { page: 1, cid: 1001, part: '第一讲 基础', duration: 60 },
                    { page: 2, cid: 1002, part: '第二讲 进阶', duration: 90 },
                  ]
                : [{ page: 1, cid: 1001, part: '正片', duration: 120 }],
            },
          }),
        }
      }
      if (url.includes('/x/player/playurl')) {
        const loggedIn = Boolean(cookies.SESSDATA)
        const dashVideos = [
          { id: 32, width: 854, height: 480, bandwidth: 900000, codecs: 'avc1.64001e', baseUrl: 'https://cdn.example/v480.m4s' },
        ]
        if (loggedIn) {
          dashVideos.unshift({
            id: 80,
            width: 1920,
            height: 1080,
            bandwidth: 3200000,
            codecs: 'avc1.640028',
            baseUrl: 'https://cdn.example/v1080.m4s',
          })
        }
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          bytes: 500,
          body: JSON.stringify({
            code: 0,
            data: {
              accept_quality: [120, 80, 64, 32, 16],
              accept_description: ['4K 超清', '1080P 高清', '720P 高清', '480P 清晰', '360P 流畅'],
              dash: {
                video: dashVideos,
                audio: [{ id: 30280, bandwidth: 128000, codecs: 'mp4a.40.2', baseUrl: 'https://cdn.example/a128.m4s' }],
              },
            },
          }),
        }
      }
      if (url.includes('/x/player/wbi/v2') || url.includes('/x/player/v2')) {
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          bytes: 200,
          body: JSON.stringify({
            code: 0,
            data: {
              subtitle: {
                subtitles: [
                  { lan: 'zh-CN', lan_doc: '中文（简体）', subtitle_url: '//aisub.example/sub.json' },
                ],
              },
            },
          }),
        }
      }
      if (url.includes('aisub.example/sub.json')) {
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          bytes: 180,
          body: JSON.stringify({
            body: [
              { from: 12.5, to: 16.0, content: '这里讲解反向传播的核心梯度公式' },
              { from: 20.0, to: 24.5, content: '接下来演示代码实现' },
            ],
          }),
        }
      }
      if (opts.responseType === 'file' && opts.destRelPath) {
        const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
        await fs.writeBytes(opts.destRelPath, fakePng)
        return {
          status: 200,
          finalUrl: url,
          contentType: 'image/png',
          bytes: fakePng.byteLength,
          relPath: opts.destRelPath,
        }
      }
      if (url.includes('cdn.example.com/') && /\.(?:mp4|webm|mov|m4v)(\?|$)/i.test(url)) {
        return {
          status: 200,
          finalUrl: url,
          contentType: 'video/mp4',
          bytes: 0,
          body: '',
        }
      }
      return { status: 404, finalUrl: url, contentType: 'text/plain', bytes: 0, body: '' }
    },
    async renderPage(opts) {
      calls.renderCalls++
      if (state.onRenderPage) return state.onRenderPage(opts)
      return {
        title: '渲染页标题',
        finalUrl: opts.url,
        html: '<article><h1>渲染页标题</h1><p>这是一段通过静音 WebView 渲染出来的完整技术文章正文，字数超过六十个字符用于验证提取逻辑。</p></article>',
      }
    },
    async downloadAndMuxMedia(opts) {
      calls.muxCalls.push(opts)
      if (state.onDownloadAndMux) {
        return state.onDownloadAndMux(opts, fs)
      }
      const fakeMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
      await fs.writeBytes(opts.destRelPath, fakeMp4)
      return { relPath: opts.destRelPath, bytes: fakeMp4.byteLength, muxed: Boolean(opts.audioUrl) }
    },
    async downloadHlsToMp4(opts) {
      calls.hlsCalls = calls.hlsCalls || []
      calls.hlsCalls.push(opts)
      if (state.onDownloadHls) {
        return state.onDownloadHls(opts, fs)
      }
      const fakeMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
      await fs.writeBytes(opts.destRelPath, fakeMp4)
      return { relPath: opts.destRelPath, bytes: fakeMp4.byteLength, muxed: true }
    },
    async downloadDashToMp4(opts) {
      calls.dashCalls = calls.dashCalls || []
      calls.dashCalls.push(opts)
      if (state.onDownloadDash) {
        return state.onDownloadDash(opts, fs)
      }
      const fakeMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
      await fs.writeBytes(opts.destRelPath, fakeMp4)
      return { relPath: opts.destRelPath, bytes: fakeMp4.byteLength, muxed: true }
    },
    async cancelTask({ taskId }) {
      calls.cancelledTasks.push(taskId)
      return { cancelled: true }
    },
    async startForeground() {
      calls.foregroundStarts++
    },
    async updateForeground() {},
    async stopForeground() {
      calls.foregroundStops++
    },
  }
  return scraper
}

test('bilibili url parsing, quality classification, episodes, and decision engine', () => {
  assert.deepEqual(parseBilibiliUrl('https://www.bilibili.com/video/BV1Ha4y1v7Kp/?p=2'), {
    bvid: 'BV1Ha4y1v7Kp',
    aid: null,
    page: 2,
  })
  assert.deepEqual(parseBilibiliUrl('https://example.com/article'), {
    bvid: null,
    aid: null,
    page: 1,
  })

  const playurl = {
    accept_quality: [120, 80, 64, 32, 16],
    accept_description: ['4K 超清', '1080P 高清', '720P 高清', '480P 清晰', '360P 流畅'],
    dash: {
      video: [{ id: 32, width: 854, height: 480, bandwidth: 900000, codecs: 'avc1.64001e' }],
      audio: [{ id: 30280, bandwidth: 128000, codecs: 'mp4a.40.2' }],
    },
  }

  const anon = classifyBilibiliQualities(playurl, { durationSec: 100, loggedIn: false, isVip: false, muxerAvailable: true })
  assert.equal(anon.maxAvailableQn, 32)
  assert.equal(anon.recommendedQn, 32)
  assert.equal(anon.qualities.find(q => q.qn === 80)?.access, 'login_required')
  assert.equal(anon.qualities.find(q => q.qn === 120)?.access, 'vip_required')
  assert.equal(anon.qualities.find(q => q.qn === 32)?.hasAudio, true)

  const probeAnon = { supported: true, platform: 'bilibili', url: 'https://www.bilibili.com/video/BV1Ha4y1v7Kp/', loggedIn: false, isVip: false, ...anon }
  const d1080 = evaluateQualityDecision(probeAnon, 80)
  assert.equal(d1080.action, 'need_login')
  assert.equal(d1080.actionHint, 'video_quality_login')
  assert.equal(d1080.fallbackQn, 32)

  const logged = classifyBilibiliQualities(playurl, { durationSec: 100, loggedIn: true, isVip: false, muxerAvailable: true })
  const probeLogged = { supported: true, platform: 'bilibili', url: 'https://www.bilibili.com/video/BV1Ha4y1v7Kp/', loggedIn: true, isVip: false, ...logged }
  assert.equal(evaluateQualityDecision(probeLogged, 80).action, 'download')
  const d4k = evaluateQualityDecision(probeLogged, 120)
  assert.equal(d4k.action, 'need_vip_or_downgrade')
  assert.equal(d4k.actionHint, 'video_vip_downgrade')
  assert.equal(d4k.fallbackQn, 80)

  const epInfo = extractBilibiliEpisodes(
    {
      bvid: 'BV1Ha4y1v7Kp',
      title: '多P课程',
      pages: [
        { page: 1, cid: 11, part: '导论', duration: 65 },
        { page: 2, cid: 12, part: '实战', duration: 130 },
      ],
    },
    { currentBvid: 'BV1Ha4y1v7Kp', currentPage: 2 },
  )
  assert.equal(epInfo.isMultiPart, true)
  assert.equal(epInfo.episodes.length, 2)
  assert.equal(epInfo.episodes[1].isCurrent, true)
})

test('probe-video + Bilibili login unlock + MediaMuxer + CC subtitle FTS5 search', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const scraper = makeMockBiliScraper(fs, {
    multiPart: true,
    onLoginDialog(_opts, cookies) {
      // Simulate user logging in inside MutedLoginDialog and clicking "我已登录，继续"
      cookies.SESSDATA = 'mock-sessdata-123'
      return {
        confirmed: true,
        cancelled: false,
        cookieHeader: 'SESSDATA=mock-sessdata-123',
        cookies: { SESSDATA: 'mock-sessdata-123' },
      }
    },
  })
  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  // 1. Probe anonymous
  const probe = await router.handle('/api/import/probe-video', 'POST', {
    url: 'https://www.bilibili.com/video/BV1Ha4y1v7Kp/',
  })
  assert.equal(probe.supported, true)
  assert.equal(probe.platform, 'bilibili')
  assert.equal(probe.isMultiPart, true)
  assert.equal(probe.episodes.length, 2)
  assert.equal(probe.qualities.find(q => q.qn === 80)?.access, 'login_required')

  // 2. Start import requesting 1080P (80) and both episodes
  const now = new Date().toISOString()
  const task = await router.handle('/api/import', 'POST', {
    source: {
      id: 'bili-src-1',
      name: '测试多P教程',
      homepage: 'https://www.bilibili.com/video/BV1Ha4y1v7Kp/',
      description: '',
      kind: 'course',
      crawlPattern: '',
      enabled: true,
      videoQuality: '80',
      selectedEpisodes: ['BV1Ha4y1v7Kp:p1', 'BV1Ha4y1v7Kp:p2'],
      createdAt: now,
      updatedAt: now,
    },
  })
  const settled = await router.importQueue.waitForTask(task.id)
  assert.equal(settled.status, 'succeeded')
  assert.equal(scraper.calls.loginDialogs, 1)
  assert.equal(scraper.calls.muxCalls.length, 2)
  assert.equal(scraper.calls.muxCalls[0].videoUrl, 'https://cdn.example/v1080.m4s')
  assert.equal(scraper.calls.muxCalls[0].audioUrl, 'https://cdn.example/a128.m4s')
  assert.equal(scraper.calls.foregroundStarts, 1)
  assert.equal(scraper.calls.foregroundStops, 1)

  // 3. Verify 2 chapters imported and FTS5 hits subtitle cue text
  const pages = await db.query('SELECT id, title FROM imported_pages WHERE source_id = ? ORDER BY catalog_order', ['bili-src-1'])
  assert.equal(pages.length, 2)
  assert.equal(pages[0].title, '第一讲 基础')
  assert.equal(pages[1].title, '第二讲 进阶')

  const searchRes = await router.handle('/api/search?q=' + encodeURIComponent('反向传播'), 'GET')
  assert.ok(searchRes.items.length >= 1)
  assert.equal(searchRes.items[0].sourceId, 'bili-src-1')
  assert.ok(typeof searchRes.items[0].videoTimestamp === 'number' && searchRes.items[0].videoTimestamp >= 12)
})

test('Bilibili VIP quality fallback-quality downgrades cleanly and stops foreground service', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const scraper = makeMockBiliScraper(fs, {
    cookies: { SESSDATA: 'non-vip-cookie' },
    isVip: false,
  })
  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  const now = new Date().toISOString()
  const task = await router.handle('/api/import', 'POST', {
    source: {
      id: 'bili-vip-1',
      name: 'VIP画质降级测试',
      homepage: 'https://www.bilibili.com/video/BV1Ha4y1v7Kp/',
      description: '',
      kind: 'course',
      crawlPattern: '',
      enabled: true,
      videoQuality: '120', // 4K VIP
      createdAt: now,
      updatedAt: now,
    },
  })

  // Wait briefly for task to hit waiting_login
  for (let i = 0; i < 30; i++) {
    const list = await router.handle('/api/import', 'GET')
    if (list[0]?.status === 'waiting_login') break
    await new Promise(r => setTimeout(r, 10))
  }
  const waiting = (await router.handle('/api/import', 'GET'))[0]
  assert.equal(waiting.status, 'waiting_login')
  assert.equal(waiting.actionHint, 'video_vip_downgrade')

  // Trigger one-click downgrade
  await router.handle(`/api/import/${encodeURIComponent(task.id)}/fallback-quality`, 'POST')
  const settled = await router.importQueue.waitForTask(task.id)
  assert.equal(settled.status, 'succeeded')
  assert.equal(scraper.calls.muxCalls.length, 1)
  assert.equal(scraper.calls.muxCalls[0].videoUrl, 'https://cdn.example/v1080.m4s')
  assert.equal(scraper.calls.foregroundStops, 1)
})

test('webpage & CSDN article extraction, image rewrite, XSS sanitization, and login flow', async () => {
  const rawCsdn = `
    <html><head><title>深入理解 Transformer - CSDN博客</title></head>
    <body>
      <nav>导航栏</nav>
      <div id="content_views" class="markdown_views">
        <h1>深入理解 Transformer</h1>
        <p>自注意力机制是 Transformer 架构的核心思想，能够并行建模长距离依赖关系，并在自然语言处理、计算机视觉与多模态学习任务中取得突破性效果。通过多头注意力与残差连接，模型能够高效捕捉全局语义上下文。</p>
        <img data-src="https://img-blog.csdnimg.cn/diagram.png" alt="架构图" />
        <script>alert('xss')</script>
      </div>
    </body></html>
  `
  const extracted = extractArticleFromHtml(rawCsdn, 'https://blog.csdn.net/demo/article/details/123')
  assert.equal(extracted.title, '深入理解 Transformer')
  assert.equal(extracted.needsLogin, false)
  assert.equal(extracted.imageUrls.length, 1)
  assert.ok(!extracted.html.includes('<script>'))

  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const scraper = makeMockBiliScraper(fs, {
    async onHttpGet(opts) {
      if (opts.url === 'https://blog.csdn.net/demo/article/details/123') {
        return { status: 200, finalUrl: opts.url, contentType: 'text/html', bytes: rawCsdn.length, body: rawCsdn }
      }
      return null
    },
  })
  const router = new LocalBackendRouter(db, fs, undefined, scraper)
  const now = new Date().toISOString()
  const task = await router.handle('/api/import', 'POST', {
    source: {
      id: 'web-csdn-1',
      name: 'CSDN 文章',
      homepage: 'https://blog.csdn.net/demo/article/details/123',
      description: '',
      kind: 'website',
      crawlPattern: '',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
  })
  const settled = await router.importQueue.waitForTask(task.id)
  assert.equal(settled.status, 'succeeded')

  const pages = await db.query('SELECT id, local_path FROM imported_pages WHERE source_id = ?', ['web-csdn-1'])
  assert.equal(pages.length, 1)
  const savedHtml = await fs.readText(`web-csdn-1/${pages[0].local_path}`)
  assert.ok(savedHtml.includes('/content/web-csdn-1/assets/img-'))
  assert.ok(!savedHtml.includes('https://img-blog.csdnimg.cn/diagram.png'))
  assert.ok(!savedHtml.includes('<script>'))

  const hit = await router.handle('/api/search?q=' + encodeURIComponent('自注意力机制'), 'GET')
  assert.ok(hit.items.length >= 1)
})

test('cancel and failure roll back uncommitted assets, DB rows, and stop foreground service', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()

  let releaseDownload
  const downloadStarted = new Promise(resolve => {
    releaseDownload = resolve
  })

  const scraper = makeMockBiliScraper(fs, {
    async onDownloadAndMux(opts, memFs) {
      // Simulate partial file written before failure/cancel
      await memFs.writeBytes(opts.destRelPath, new Uint8Array([1, 2, 3]))
      releaseDownload()
      await new Promise(r => setTimeout(r, 80))
      throw new Error('导入已取消')
    },
  })
  const router = new LocalBackendRouter(db, fs, undefined, scraper)
  const now = new Date().toISOString()
  const task = await router.handle('/api/import', 'POST', {
    source: {
      id: 'bili-cancel-1',
      name: '取消回滚测试',
      homepage: 'https://www.bilibili.com/video/BV1Ha4y1v7Kp/',
      description: '',
      kind: 'course',
      crawlPattern: '',
      enabled: true,
      videoQuality: '32',
      createdAt: now,
      updatedAt: now,
    },
  })

  await downloadStarted
  await router.handle(`/api/import/${encodeURIComponent(task.id)}`, 'DELETE')
  const settled = await router.importQueue.waitForTask(task.id)
  assert.equal(settled.status, 'cancelled')
  assert.ok(scraper.calls.cancelledTasks.includes(task.id))
  assert.equal(scraper.calls.foregroundStops, 1)
  assert.equal(fs.files.size, 0)
  const pages = await db.query('SELECT id FROM imported_pages WHERE source_id = ?', ['bili-cancel-1'])
  assert.equal(pages.length, 0)
})

test('mobile unified /api/media/inspect, WebView sniffedMedia, /assets/upload dedup, and /assets/fetch-url', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const scraper = makeMockBiliScraper(fs, {
    onRenderPage: async (opts) => ({
      title: 'SPA 视频课程页',
      finalUrl: opts.url,
      html: '<div id="app"></div>',
      sniffedMedia: [
        { url: 'https://cdn.example.com/lesson-01.mp4', kind: 'video', streamType: 'direct', referer: opts.url },
      ],
    }),
  })
  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  // Create source first
  const src = await router.handle('/api/sources', 'POST', {
    source: {
      id: 'mobile-media-test',
      name: '移动端媒体测试',
      homepage: '',
      kind: 'website',
    },
  })

  // 1. Direct URL inspection
  const imgInspect = await router.handle('/api/media/inspect', 'POST', { url: 'https://cdn.example.com/diagram.png' })
  assert.equal(imgInspect.kind, 'image')
  assert.equal(imgInspect.canHostLocally, true)

  const audInspect = await router.handle('/api/media/inspect', 'POST', { url: 'https://cdn.example.com/talk.mp3' })
  assert.equal(audInspect.kind, 'audio')

  // 2. SPA page -> WebView shouldInterceptRequest sniffedMedia
  const spaInspect = await router.handle('/api/media/inspect', 'POST', { url: 'https://spa.example.com/watch/1' })
  assert.equal(spaInspect.kind, 'video')
  assert.equal(spaInspect.candidates[0].url, 'https://cdn.example.com/lesson-01.mp4')

  // 3. Source asset upload with SHA-256 deduplication
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const up1 = await router.handle(`/api/sources/${encodeURIComponent(src.id)}/assets/upload`, 'POST', {
    filename: 'chart.png',
    contentType: 'image/png',
    bytes: pngBytes,
  })
  const up2 = await router.handle(`/api/sources/${encodeURIComponent(src.id)}/assets/upload`, 'POST', {
    filename: 'chart-copy.png',
    contentType: 'image/png',
    bytes: pngBytes,
  })
  assert.equal(up1.kind, 'image')
  assert.equal(up1.url, up2.url)
  assert.ok(fs.files.has(up1.url.replace(/^\/content\//, '')))

  // 4. Remote media fetch-url for source & note
  const fetchedSrc = await router.handle(`/api/sources/${encodeURIComponent(src.id)}/assets/fetch-url`, 'POST', {
    url: 'https://spa.example.com/watch/1',
  })
  assert.equal(fetchedSrc.kind, 'video')
  assert.ok(fetchedSrc.url.startsWith(`/content/${src.id}/assets/`))
  assert.ok(fs.files.has(fetchedSrc.url.replace(/^\/content\//, '')))

  const fetchedNote = await router.handle('/api/media/fetch-url', 'POST', {
    url: 'https://cdn.example.com/diagram.png',
  })
  assert.equal(fetchedNote.kind, 'image')
  assert.ok(fetchedNote.url.startsWith('/content/_media/'))
  assert.ok(fs.files.has(fetchedNote.url.replace(/^\/content\//, '')))
})

test('mobile video poster extraction works for Bilibili, local video import, upload, and fetch-url', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()
  const baseScraper = makeMockBiliScraper(fs, {
    onRenderPage: async (opts) => ({
      title: '演示视频',
      finalUrl: opts.url,
      html: '<div id="app"></div>',
      sniffedMedia: [
        { url: 'https://cdn.example.com/clip.mp4', kind: 'video', streamType: 'direct', referer: opts.url },
      ],
    }),
  })
  const posterCalls = []
  const scraper = {
    ...baseScraper,
    async extractVideoPoster(opts) {
      posterCalls.push(opts)
      const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
      await fs.writeBytes(opts.posterRelPath, jpg)
      return { ok: true, relPath: opts.posterRelPath, bytes: jpg.byteLength, width: 640, height: 360 }
    },
  }
  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  const src = await router.handle('/api/sources', 'POST', {
    source: { id: 'poster-mobile', name: '封面测试源', homepage: '', kind: 'website' },
  })

  // 1. Source video upload returns posterUrl via extractVideoPoster
  const upVid = await router.handle(`/api/sources/${encodeURIComponent(src.id)}/assets/upload`, 'POST', {
    filename: 'lesson.mp4',
    contentType: 'video/mp4',
    bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
  })
  assert.equal(upVid.kind, 'video')
  assert.ok(upVid.posterUrl && upVid.posterUrl.endsWith('-poster.jpg'))
  assert.ok(fs.files.has(upVid.posterUrl.replace(/^\/content\//, '')))

  // 2. Remote video fetch-url returns posterUrl via extractVideoPoster
  const fetchedVid = await router.handle(`/api/sources/${encodeURIComponent(src.id)}/assets/fetch-url`, 'POST', {
    url: 'https://spa.example.com/watch/2',
  })
  assert.equal(fetchedVid.kind, 'video')
  assert.ok(fetchedVid.posterUrl && fetchedVid.posterUrl.endsWith('-poster.jpg'))
  assert.ok(fs.files.has(fetchedVid.posterUrl.replace(/^\/content\//, '')))

  // 3. Local video file import embeds poster="..." in chapter HTML
  const localRes = await router.importLocalFile(
    new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
    'demo-clip.mp4',
  )
  assert.equal(localRes.format, 'video')
  const pages = await db.query('SELECT local_path FROM imported_pages WHERE source_id = ?', [localRes.sourceId])
  assert.equal(pages.length, 1)
  const html = await fs.readText(`${localRes.sourceId}/${pages[0].local_path}`)
  assert.match(html, /<video[^>]+poster="\/content\/[^"]+-poster|poster-[^"]+\.jpg"/)
  assert.ok(posterCalls.length >= 3)
})

test('mobile media signals (>300 chars), 2-level iframe, 403 protected card degradation, and HLS remux/encryption rejection', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()

  const longBody = '这是一段超过三百字的页面正文与推荐列表内容。'.repeat(25)
  const scraper = makeMockBiliScraper(fs, {
    onHttpGet: async (opts) => {
      if (opts.url === 'https://video-blog.example.com/nested') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 1200,
          body: `<html><body><article><h1>嵌套播放页</h1><p>${longBody}</p><iframe src="https://embed.example.com/l1" width="640" height="360" allowfullscreen></iframe></article></body></html>`,
        }
      }
      if (opts.url === 'https://embed.example.com/l1') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 200,
          body: '<html><body><iframe src="https://embed.example.com/l2" allowfullscreen></iframe></body></html>',
        }
      }
      if (opts.url === 'https://embed.example.com/l2') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 200,
          body: '<html><body><video><source src="https://cdn.example.com/nested-clip.mp4" type="video/mp4"></video></body></html>',
        }
      }
      if (opts.url === 'https://protected.example.com/watch') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 1200,
          body: `<html><body><article><h1>受保护视频页</h1><p>${longBody}</p><iframe src="https://player.protected.example.com/v/1" title="受保护演示视频" allowfullscreen></iframe></article></body></html>`,
        }
      }
      if (opts.url === 'https://player.protected.example.com/v/1') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 120,
          body: '<html><body><video src="https://cdn.protected.example.com/locked.mp4"></video></body></html>',
        }
      }
      if (opts.url === 'https://cdn.protected.example.com/locked.mp4') {
        return { status: 403, finalUrl: opts.url, contentType: 'application/xml', bytes: 0, body: '' }
      }
      if (opts.url === 'https://hls.example.com/public-page') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 300,
          body: '<html><body><h1>公开 HLS</h1><script>var src="https://hls.example.com/live/index.m3u8";</script></body></html>',
        }
      }
      if (opts.url === 'https://hls.example.com/live/index.m3u8') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'application/vnd.apple.mpegurl',
          bytes: 120,
          body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n',
        }
      }
      if (opts.url === 'https://hls.example.com/enc-page') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 300,
          body: '<html><body><h1>加密 HLS</h1><script>var src="https://hls.example.com/enc/index.m3u8";</script></body></html>',
        }
      }
      if (opts.url === 'https://hls.example.com/enc/index.m3u8') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'application/vnd.apple.mpegurl',
          bytes: 160,
          body: '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://hls.example.com/key"\n#EXTINF:6.0,\nseg0.ts\n',
        }
      }
      return null
    },
    onRenderPage: async (opts) => ({
      title: '受保护视频页',
      finalUrl: opts.url,
      html: '',
      sniffedMedia: [
        { url: 'https://cdn.protected.example.com/locked.mp4', kind: 'video', streamType: 'direct', referer: opts.url },
      ],
    }),
  })

  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  // 1. 2-level iframe recursion on >300 char page finds public mp4
  const nestedRes = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://video-blog.example.com/nested',
    allowBrowserSniff: false,
  })
  assert.equal(nestedRes.kind, 'video')
  assert.equal(nestedRes.candidates[0].url, 'https://cdn.example.com/nested-clip.mp4')
  assert.equal(nestedRes.candidates[0].referer, 'https://embed.example.com/l2')

  // 2. 403 protected stream on >300 char page triggers sniff, fails preflight, returns protectedMedia=true
  const prevRenders = scraper.calls.renderCalls
  const protRes = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://protected.example.com/watch',
    allowBrowserSniff: true,
  })
  assert.equal(scraper.calls.renderCalls, prevRenders + 1)
  assert.equal(protRes.kind, 'article')
  assert.equal(protRes.protectedMedia, true)
  assert.equal(protRes.canHostLocally, false)
  assert.match(protRes.reason || '', /受站点保护/)

  // 3. Article extraction preserves Koma video link card instead of silently deleting iframe
  const extracted = extractArticleFromHtml(
    `<html><body><article><h1>受保护视频页</h1><p>${longBody}</p><iframe src="https://player.protected.example.com/v/1" title="受保护演示视频"></iframe></article></body></html>`,
    'https://protected.example.com/watch',
  )
  assert.ok(!/<iframe/i.test(extracted.html), 'raw iframe must be replaced')
  assert.match(extracted.html, /koma-video-link-card/)
  assert.match(extracted.html, /https:\/\/player\.protected\.example\.com\/v\/1/)
  assert.match(extracted.html, /https:\/\/protected\.example\.com\/watch/)

  // 4. Public non-encrypted HLS passes preflight and uses downloadHlsToMp4
  const hlsRes = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://hls.example.com/public-page',
    allowBrowserSniff: false,
  })
  assert.equal(hlsRes.kind, 'video')
  assert.equal(hlsRes.platform, 'hls')
  assert.equal(hlsRes.canHostLocally, true)

  const src = await router.handle('/api/sources', 'POST', {
    source: { id: 'hls-mobile-src', name: 'HLS 测试', homepage: '', kind: 'website' },
  })
  const fetchedHls = await router.handle(`/api/sources/${encodeURIComponent(src.id)}/assets/fetch-url`, 'POST', {
    url: 'https://hls.example.com/public-page',
  })
  assert.equal(fetchedHls.kind, 'video')
  assert.ok(scraper.calls.hlsCalls && scraper.calls.hlsCalls.length >= 1)

  // 5. Encrypted HLS (EXT-X-KEY METHOD=AES-128) is cleanly rejected as protected
  const encRes = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://hls.example.com/enc-page',
    allowBrowserSniff: false,
  })
  assert.equal(encRes.kind, 'article')
  assert.equal(encRes.protectedMedia, true)
  assert.match(encRes.reason || '', /加密/)
})

test('mobile v0.9.0: multi-stream ranking, DASH (.mpd) detection & ContentProtection rejection, and public audio/podcast import', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()

  const scraper = makeMockBiliScraper(fs, {
    onHttpGet: async (opts) => {
      if (opts.url === 'https://media.example.com/multi') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'text/html',
          bytes: 500,
          body:
            '<html><body><h1>多流演示</h1>' +
            '<video><source src="https://media.example.com/ads/preroll.mp4" type="video/mp4"></video>' +
            '<video><source src="https://media.example.com/main.mp4" type="video/mp4"></video>' +
            '<a href="https://media.example.com/episode1.m4a">下载播客音频</a>' +
            '</body></html>',
        }
      }
      if (opts.url === 'https://media.example.com/ads/preroll.mp4' || opts.url === 'https://media.example.com/main.mp4') {
        return { status: 200, finalUrl: opts.url, contentType: 'video/mp4', bytes: 128, body: '' }
      }
      if (opts.url === 'https://media.example.com/episode1.m4a') {
        if (opts.responseType === 'file' && opts.destRelPath) {
          const fakeAudio = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x10])
          await fs.writeBytes(opts.destRelPath, fakeAudio)
          return { status: 200, finalUrl: opts.url, contentType: 'audio/mp4', bytes: fakeAudio.byteLength, relPath: opts.destRelPath }
        }
        return { status: 200, finalUrl: opts.url, contentType: 'audio/mp4', bytes: 64, body: '' }
      }
      if (opts.url === 'https://dash.example.com/public.mpd') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'application/dash+xml',
          bytes: 300,
          body: '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1500000" width="1280" height="720"/></AdaptationSet></Period></MPD>',
        }
      }
      if (opts.url === 'https://dash.example.com/drm.mpd') {
        return {
          status: 200,
          finalUrl: opts.url,
          contentType: 'application/dash+xml',
          bytes: 340,
          body: '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/><Representation id="v1" bandwidth="1500000"/></AdaptationSet></Period></MPD>',
        }
      }
      return null
    },
  })

  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  // 1. Multi-stream ranking demotes /ads/preroll.mp4 and preserves public podcast audio
  const multi = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://media.example.com/multi',
    allowBrowserSniff: false,
  })
  assert.equal(multi.kind, 'video')
  assert.equal(multi.candidates.length, 3)
  assert.equal(multi.candidates[0].url, 'https://media.example.com/main.mp4')
  assert.equal(multi.candidates[2].url, 'https://media.example.com/ads/preroll.mp4')
  assert.equal(multi.candidates[2].sourceHint, '疑似片段')
  const audioCand = multi.candidates.find((c) => c.kind === 'audio')
  assert.ok(audioCand)
  assert.equal(audioCand.url, 'https://media.example.com/episode1.m4a')

  // 2. Public DASH (.mpd) detected and imported via downloadDashToMp4
  const dashPublic = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://dash.example.com/public.mpd',
    allowBrowserSniff: false,
  })
  assert.equal(dashPublic.kind, 'video')
  assert.equal(dashPublic.platform, 'dash')
  assert.equal(dashPublic.canHostLocally, true)

  const dashSource = {
    id: 'dash-pub-src',
    name: 'DASH 公开流',
    homepage: 'https://dash.example.com/public.mpd',
    description: '',
    kind: 'website',
    crawlPattern: '',
    enabled: true,
    adapter: 'media',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const dashTask = router.importQueue.startImport(dashSource)
  const dashDone = await router.importQueue.waitForTask(dashTask.id)
  assert.equal(dashDone.status, 'succeeded')
  assert.ok(scraper.calls.dashCalls && scraper.calls.dashCalls.length === 1)
  assert.equal(scraper.calls.dashCalls[0].manifestUrl, 'https://dash.example.com/public.mpd')

  const hosted = await fetchMobileRemoteMedia({ url: dashSource.homepage, scraper })
  assert.equal(scraper.calls.dashCalls.length, 2)
  assert.equal(hosted.mime, 'video/mp4')
  assert.ok(hosted.url.endsWith('.mp4'))

  // 3. Encrypted DASH (<ContentProtection>) is cleanly rejected as protected
  const dashDrm = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://dash.example.com/drm.mpd',
    allowBrowserSniff: false,
  })
  assert.equal(dashDrm.kind, 'article')
  assert.equal(dashDrm.protectedMedia, true)
  assert.match(dashDrm.reason || '', /加密/)

  // 4. Selecting public audio stream via selectedStreamUrl imports an <audio> chapter
  const audioSource = {
    id: 'podcast-pick-src',
    name: '精选播客',
    homepage: 'https://media.example.com/multi',
    description: '',
    kind: 'website',
    crawlPattern: '',
    enabled: true,
    adapter: 'media',
    selectedStreamUrl: 'https://media.example.com/episode1.m4a',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const audioTask = router.importQueue.startImport(audioSource)
  const audioDone = await router.importQueue.waitForTask(audioTask.id)
  assert.equal(audioDone.status, 'succeeded')
  const audioPages = await db.query('SELECT local_path FROM imported_pages WHERE source_id = ?', ['podcast-pick-src'])
  assert.equal(audioPages.length, 1)
  const audioHtml = await fs.readText(`podcast-pick-src/${audioPages[0].local_path}`)
  assert.match(audioHtml, /<audio\b[^>]+controls/)
  assert.match(audioHtml, /\.m4a/)
  const expired = router.importQueue.startImport({ ...audioSource, selectedStreamUrl: 'https://media.example.com/gone.m4a' })
  assert.equal((await router.importQueue.waitForTask(expired.id)).status, 'failed')
  assert.equal(await fs.readText(`podcast-pick-src/${audioPages[0].local_path}`), audioHtml)
})

test('mobile NewPipeExtractor inspects YouTube separated streams, muxes 1080P, attaches public subtitles, and supports SoundCloud audio & protected fallback', async () => {
  const db = new NodeSqliteExecutor()
  await runMigrations(db)
  const fs = new MemoryFileStore()

  let subFailMode = false
  const scraper = makeMockBiliScraper(fs, {
    async onHttpGet(opts) {
      if (opts.url === 'https://subs.example/zh.srt') {
        if (subFailMode) {
          return { status: 500, finalUrl: opts.url, contentType: 'text/plain', bytes: 0, body: '' }
        }
        const srt = '1\n00:00:01,000 --> 00:00:03,500\n你好，这是公开中文字幕\n\n2\n00:00:04,000 --> 00:00:06,000\n第二句字幕内容\n'
        return { status: 200, finalUrl: opts.url, contentType: 'text/plain', bytes: srt.length, body: srt }
      }
      if (opts.url === 'https://cdn.soundcloud.example/track.m4a' && opts.responseType === 'file') {
        await fs.writeBytes(opts.destRelPath, strToU8('FAKE_M4A_AUDIO'))
        return { status: 200, finalUrl: opts.url, contentType: 'audio/mp4', bytes: 14, relPath: opts.destRelPath }
      }
      if (opts.url.includes('peertube.fallback.example/w/fallback1')) {
        const html = '<!doctype html><html><head><title>PeerTube 回退页</title></head><body><video src="https://peertube.fallback.example/v.mp4"></video></body></html>'
        return { status: 200, finalUrl: opts.url, contentType: 'text/html', bytes: html.length, body: html }
      }
      if (opts.url === 'https://peertube.fallback.example/v.mp4') {
        return { status: 200, finalUrl: opts.url, contentType: 'video/mp4', bytes: 16, body: '' }
      }
      return null
    },
  })

  scraper.inspectPublicPlatformMedia = async ({ url }) => {
    if (url.includes('youtube.com/watch?v=pub1080')) {
      return {
        supported: true,
        protectedMedia: false,
        platform: 'youtube',
        mediaType: 'video',
        url,
        title: '公开深度学习讲座',
        author: 'OpenCourse',
        duration: 600,
        poster: '',
        reason: '已通过 YouTube 识别到 2 个可用清晰度',
        videoStreams: [
          {
            url: 'https://cdn.yt.example/1080-video.mp4',
            audioUrl: 'https://cdn.yt.example/128-audio.m4a',
            mime: 'video/mp4',
            ext: '.mp4',
            codec: 'H.264',
            width: 1920,
            height: 1080,
            fps: 30,
            videoOnly: true,
            hasAudio: true,
            label: '1080P (MP4)',
            shortLabel: '1080P',
          },
          {
            url: 'https://cdn.yt.example/360-prog.mp4',
            audioUrl: '',
            mime: 'video/mp4',
            ext: '.mp4',
            codec: 'H.264',
            width: 640,
            height: 360,
            fps: 30,
            videoOnly: false,
            hasAudio: true,
            label: '360P (MP4)',
            shortLabel: '360P',
          },
        ],
        audioStreams: [
          {
            url: 'https://cdn.yt.example/128-audio.m4a',
            mime: 'audio/mp4',
            ext: '.m4a',
            bitrate: 128,
            label: 'M4A 音频 (128 kbps)',
          },
        ],
        subtitles: [
          { url: 'https://subs.example/zh.srt', srclang: 'zh-Hans', label: '中文字幕', ext: '.srt', autoGenerated: false },
        ],
      }
    }
    if (url.includes('soundcloud.com/artist/open-podcast')) {
      return {
        supported: true,
        protectedMedia: false,
        platform: 'soundcloud',
        mediaType: 'audio',
        url,
        title: '开源技术播客 #1',
        author: 'AudioHost',
        duration: 180,
        reason: '已通过 SoundCloud 识别到 1 条公开音频流',
        videoStreams: [],
        audioStreams: [
          {
            url: 'https://cdn.soundcloud.example/track.m4a',
            mime: 'audio/mp4',
            ext: '.m4a',
            bitrate: 128,
            label: 'M4A 音频 (128 kbps)',
          },
        ],
        subtitles: [],
      }
    }
    if (url.includes('youtube.com/watch?v=ageRestricted')) {
      return {
        supported: false,
        protectedMedia: true,
        platform: 'youtube',
        mediaType: 'video',
        url,
        title: '受限视频',
        reason: '该内容受年龄限制，暂无法离线保存；将保留原链接外链卡片',
        videoStreams: [],
        audioStreams: [],
        subtitles: [],
      }
    }
    return {
      supported: false,
      protectedMedia: false,
      platform: 'peertube',
      mediaType: 'video',
      url,
      reason: '解析超时',
      videoStreams: [],
      audioStreams: [],
      subtitles: [],
    }
  }

  const router = new LocalBackendRouter(db, fs, undefined, scraper)

  // 1. Inspect YouTube public video -> maps qualities & subtitles
  const ytInspect = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://www.youtube.com/watch?v=pub1080',
    allowBrowserSniff: false,
  })
  assert.equal(ytInspect.kind, 'video')
  assert.equal(ytInspect.platform, 'youtube')
  assert.equal(ytInspect.videoProbe.qualities.length, 2)
  assert.equal(ytInspect.videoProbe.qualities[0].qn, 1080)
  assert.equal(ytInspect.candidates[0].audioUrl, 'https://cdn.yt.example/128-audio.m4a')
  assert.equal(ytInspect.subtitles.length, 1)

  // 2. Import YouTube 1080P -> dispatches separated video+audio muxing & attaches VTT subtitle
  const ytSource = {
    id: 'yt-1080-src',
    name: '公开深度学习讲座',
    homepage: 'https://www.youtube.com/watch?v=pub1080',
    description: '',
    kind: 'website',
    crawlPattern: '',
    enabled: true,
    adapter: 'auto',
    videoQuality: '1080',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const ytTask = router.importQueue.startImport(ytSource)
  const ytDone = await router.importQueue.waitForTask(ytTask.id)
  assert.equal(ytDone.status, 'succeeded')
  assert.equal(scraper.calls.muxCalls.length, 1)
  assert.equal(scraper.calls.muxCalls[0].videoUrl, 'https://cdn.yt.example/1080-video.mp4')
  assert.equal(scraper.calls.muxCalls[0].audioUrl, 'https://cdn.yt.example/128-audio.m4a')

  const ytPages = await db.query('SELECT id, local_path FROM imported_pages WHERE source_id = ?', ['yt-1080-src'])
  assert.equal(ytPages.length, 1)
  const ytHtml = await fs.readText(`yt-1080-src/${ytPages[0].local_path}`)
  assert.match(ytHtml, /<track kind="subtitles"/)
  assert.match(ytHtml, /srclang="zh-Hans"/)
  const ytSubs = await db.query('SELECT srclang, label, cues_json FROM chapter_subtitles WHERE source_id = ?', ['yt-1080-src'])
  assert.equal(ytSubs.length, 1)
  assert.equal(ytSubs[0].srclang, 'zh-Hans')
  assert.equal(JSON.parse(ytSubs[0].cues_json).length, 2)

  // 3. Subtitle fetch failure is isolated and does NOT fail video import
  subFailMode = true
  const ytSource2 = {
    ...ytSource,
    id: 'yt-subfail-src',
    videoQuality: '360',
  }
  const ytTask2 = router.importQueue.startImport(ytSource2)
  const ytDone2 = await router.importQueue.waitForTask(ytTask2.id)
  assert.equal(ytDone2.status, 'succeeded')
  assert.equal(scraper.calls.muxCalls[1].videoUrl, 'https://cdn.yt.example/360-prog.mp4')
  assert.equal(scraper.calls.muxCalls[1].audioUrl, undefined)

  // 4. SoundCloud public audio platform -> imports <audio controls> chapter
  const scInspect = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://soundcloud.com/artist/open-podcast',
    allowBrowserSniff: false,
  })
  assert.equal(scInspect.kind, 'audio')
  assert.equal(scInspect.platform, 'soundcloud')
  const scSource = {
    id: 'sc-audio-src',
    name: '开源技术播客 #1',
    homepage: 'https://soundcloud.com/artist/open-podcast',
    description: '',
    kind: 'website',
    crawlPattern: '',
    enabled: true,
    adapter: 'auto',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const scTask = router.importQueue.startImport(scSource)
  const scDone = await router.importQueue.waitForTask(scTask.id)
  assert.equal(scDone.status, 'succeeded')
  const scPages = await db.query('SELECT local_path FROM imported_pages WHERE source_id = ?', ['sc-audio-src'])
  assert.equal(scPages.length, 1)
  const scHtml = await fs.readText(`sc-audio-src/${scPages[0].local_path}`)
  assert.match(scHtml, /<audio\b[^>]+controls/)

  // 5. Age-restricted YouTube video -> graceful protectedMedia degradation
  const restricted = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://www.youtube.com/watch?v=ageRestricted',
    allowBrowserSniff: false,
  })
  assert.equal(restricted.kind, 'article')
  assert.equal(restricted.protectedMedia, true)
  assert.match(restricted.reason || '', /年龄限制/)

  const linkTask = router.importQueue.startImport({ ...scSource, id: 'restricted', homepage: restricted.url })
  assert.equal((await router.importQueue.waitForTask(linkTask.id)).status, 'succeeded')
  const [link] = await db.query('SELECT local_path FROM imported_pages WHERE source_id = ?', ['restricted'])
  const card = await fs.readText(`restricted/${link.local_path}`)
  assert.match(card, /koma-video-link-card/)
  assert.ok(card.includes(restricted.url))
  assert.doesNotMatch(card, /<video|<iframe/)

  // HLS-only audio URLs can have no .m3u8 suffix. Never store the playlist as audio.
  const originalInspect = scraper.inspectPublicPlatformMedia
  scraper.inspectPublicPlatformMedia = async (opts) => ({
    ...await originalInspect(opts),
    audioStreams: [{ url: 'https://cdn.example/playlist', hls: true, ext: '.mp3', mime: 'audio/mpeg' }],
  })
  const hlsAudio = await fetchMobileRemoteMedia({ url: scInspect.url, scraper })
  assert.equal(hlsAudio.mime, 'audio/mp4')
  assert.ok(hlsAudio.url.endsWith('.m4a'))
  assert.equal(scraper.calls.hlsCalls.at(-1).playlistUrl, 'https://cdn.example/playlist')
  scraper.inspectPublicPlatformMedia = originalInspect

  // 6. Non-protected NewPipeExtractor failure falls back cleanly to generic HTML5 inspect
  const fallback = await router.handle('/api/media/inspect', 'POST', {
    url: 'https://peertube.fallback.example/w/fallback1',
    allowBrowserSniff: false,
  })
  assert.equal(fallback.kind, 'video')
  assert.equal(fallback.candidates[0].url, 'https://peertube.fallback.example/v.mp4')
})
