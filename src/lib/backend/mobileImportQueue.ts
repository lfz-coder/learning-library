import type { ImportMetrics, ImportTask, SourceConfig, VideoEpisodeOption } from '../../types/library'
import {
  evaluateQualityDecision,
  fetchBilibiliPlayurl,
  fetchBilibiliSubtitles,
  fetchBilibiliView,
  isBilibiliVideoUrl,
  isDirectVideoUrl,
  parseBilibiliUrl,
  parseQualityPreference,
  probeBilibiliVideo,
  probeHtml5Video,
  selectStreamsFromPlayurl,
} from './mobileVideoImport'
import { buildVideoLinkCardHtml, downloadAndRewriteArticleImages, extractArticleFromHtml } from './mobileWebImport'
import {
  inspectMobileMediaUrl,
  isDashUrl,
  isDirectAudioUrl,
  isDirectImageUrl,
  isHlsUrl,
  isPublicPlatformMediaUrl,
  normalizeMediaCandidateUrl,
  normalizeSubtitleTextToVtt,
  PROTECTED_MEDIA_REASON,
} from './mobileMediaInspect'
import { indexChapter } from './searchIndex'
import type { FileStore, SqlExecutor } from './types'
import type { DownloadProgressEvent, WebScraperBridge } from './webScraper'

type LoginWaitAction = 'confirm' | 'fallback' | 'skip' | 'cancel'

interface ActiveTaskControl {
  cancelled: boolean
  source: SourceConfig
  loginResolver: ((action: LoginWaitAction) => void) | null
  loginUrl: string
  loginTitle: string
  loginHint: string
  cookieUrl: string
}

function utcNow(): string {
  return new Date().toISOString()
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replaceAll('\n', '&#10;').replaceAll('\r', '&#13;')
}

function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function makeTaskId(): string {
  return `mob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

class TaskCancelledError extends Error {
  constructor() {
    super('导入已取消')
    this.name = 'TaskCancelledError'
  }
}

export class MobileImportQueue {
  private readonly db: SqlExecutor
  private readonly fs: FileStore
  private readonly scraper: WebScraperBridge
  private readonly tasks = new Map<string, ImportTask>()
  private readonly controls = new Map<string, ActiveTaskControl>()
  private readonly runningPromises = new Map<string, Promise<void>>()
  private metricsCounters = { requests: 0, pages: 0, assets: 0, errors: 0 }
  private progressUnsubscribe: (() => Promise<void>) | null = null

  constructor(db: SqlExecutor, fs: FileStore, scraper: WebScraperBridge) {
    this.db = db
    this.fs = fs
    this.scraper = scraper
    if (this.scraper.addProgressListener) {
      void this.scraper
        .addProgressListener((ev: DownloadProgressEvent) => this.handleNativeProgress(ev))
        .then(unsub => {
          this.progressUnsubscribe = unsub
        })
        .catch(() => {})
    }
  }

  async dispose(): Promise<void> {
    if (this.progressUnsubscribe) {
      await this.progressUnsubscribe().catch(() => {})
      this.progressUnsubscribe = null
    }
  }

  listTasks(): ImportTask[] {
    return Array.from(this.tasks.values()).sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')),
    )
  }

  getMetrics(): ImportMetrics {
    const all = Array.from(this.tasks.values())
    const active = all.filter(t => ['queued', 'running', 'waiting_login', 'cancelling'].includes(t.status))
    return {
      requests: this.metricsCounters.requests,
      pages: this.metricsCounters.pages,
      assets: this.metricsCounters.assets,
      errors: this.metricsCounters.errors,
      warnings: 0,
      workers: active.length,
      queueDepth: active.filter(t => t.status === 'queued').length,
      tasks: all.length,
    }
  }

  /** Wait for a specific task to settle (helper for tests). */
  async waitForTask(taskId: string): Promise<ImportTask | undefined> {
    const p = this.runningPromises.get(taskId)
    if (p) await p
    return this.tasks.get(taskId)
  }

  startImport(source: SourceConfig): ImportTask {
    const url = (source.homepage || '').trim()
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new Error('资料源缺少有效的 http(s) 在线地址')
    }
    // Prevent duplicate concurrent imports for the same source
    for (const existing of this.tasks.values()) {
      if (
        existing.sourceId === source.id &&
        ['queued', 'running', 'waiting_login', 'cancelling'].includes(existing.status)
      ) {
        return { ...existing }
      }
    }

    const now = utcNow()
    const id = makeTaskId()
    const task: ImportTask = {
      id,
      sourceId: source.id,
      status: 'running',
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      attempt: 1,
      progress: 2,
      message: '准备开始抓取…',
    }
    const ctrl: ActiveTaskControl = {
      cancelled: false,
      source: { ...source },
      loginResolver: null,
      loginUrl: url,
      loginTitle: '站点登录验证（已静音）',
      loginHint: '完成登录后点击「我已登录，继续」',
      cookieUrl: url,
    }
    this.tasks.set(id, task)
    this.controls.set(id, ctrl)

    const runner = this.runTask(id, ctrl).finally(() => {
      this.runningPromises.delete(id)
    })
    this.runningPromises.set(id, runner)
    return { ...task }
  }

  async cancelTask(taskId: string): Promise<ImportTask> {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('未找到导入任务')
    const ctrl = this.controls.get(taskId)
    if (ctrl) {
      ctrl.cancelled = true
      if (ctrl.loginResolver) {
        const resolve = ctrl.loginResolver
        ctrl.loginResolver = null
        resolve('cancel')
      }
    }
    if (['queued', 'running', 'waiting_login'].includes(task.status)) {
      this.updateTask(taskId, { status: 'cancelling', message: '正在取消并清理临时文件…' })
    }
    await this.scraper.cancelTask({ taskId }).catch(() => {})
    return { ...this.tasks.get(taskId)! }
  }

  async confirmLogin(taskId: string): Promise<ImportTask> {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('未找到导入任务')
    const ctrl = this.controls.get(taskId)
    if (task.status === 'waiting_login' && ctrl?.loginResolver) {
      const resolve = ctrl.loginResolver
      ctrl.loginResolver = null
      this.updateTask(taskId, { status: 'running', message: '正在验证登录态并继续抓取…', actionHint: undefined })
      resolve('confirm')
    }
    return { ...this.tasks.get(taskId)! }
  }

  async fallbackQuality(taskId: string): Promise<ImportTask> {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('未找到导入任务')
    const ctrl = this.controls.get(taskId)
    if (task.status === 'waiting_login' && ctrl?.loginResolver) {
      const resolve = ctrl.loginResolver
      ctrl.loginResolver = null
      this.updateTask(taskId, { status: 'running', message: '已切换为当前最高可用画质，继续下载…', actionHint: undefined })
      resolve('fallback')
    }
    return { ...this.tasks.get(taskId)! }
  }

  async skipPage(taskId: string): Promise<ImportTask> {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('未找到导入任务')
    const ctrl = this.controls.get(taskId)
    if (task.status === 'waiting_login' && ctrl?.loginResolver) {
      const resolve = ctrl.loginResolver
      ctrl.loginResolver = null
      this.updateTask(taskId, { status: 'running', message: '已跳过需登录页面…', actionHint: undefined })
      resolve('skip')
    }
    return { ...this.tasks.get(taskId)! }
  }

  retryTask(taskId: string): ImportTask {
    const prev = this.tasks.get(taskId)
    const ctrl = this.controls.get(taskId)
    if (!prev || !ctrl) throw new Error('未找到可重试的导入任务')
    return this.startImport(ctrl.source)
  }

  clearHistory(singleTaskId?: string): { cleared: number; removedIds: string[]; remaining: number } {
    const removedIds: string[] = []
    for (const [id, task] of Array.from(this.tasks.entries())) {
      if (singleTaskId && id !== singleTaskId) continue
      if (['succeeded', 'failed', 'cancelled'].includes(task.status)) {
        this.tasks.delete(id)
        this.controls.delete(id)
        removedIds.push(id)
      }
    }
    return { cleared: removedIds.length, removedIds, remaining: this.tasks.size }
  }

  // ==================== Task Execution Engine ====================

  private updateTask(taskId: string, patch: Partial<ImportTask>): void {
    const cur = this.tasks.get(taskId)
    if (!cur) return
    const next: ImportTask = {
      ...cur,
      ...patch,
      updatedAt: utcNow(),
    }
    this.tasks.set(taskId, next)
  }

  private handleNativeProgress(ev: DownloadProgressEvent): void {
    const task = this.tasks.get(ev.taskId)
    if (!task || task.status !== 'running') return
    const label =
      ev.phase === 'downloading_video'
        ? `正在下载视频轨 (${ev.percent}%)`
        : ev.phase === 'downloading_audio'
          ? `正在下载音频轨 (${ev.percent}%)`
          : ev.phase === 'muxing'
            ? '正在原生无损封装音视频…'
            : '视频封装完成'
    const mappedProgress = Math.max(task.progress, Math.min(95, Math.round(15 + ev.percent * 0.78)))
    this.updateTask(ev.taskId, { progress: mappedProgress, message: label })
  }

  private assertNotCancelled(ctrl: ActiveTaskControl): void {
    if (ctrl.cancelled) throw new TaskCancelledError()
  }

  private async waitForLoginOrDecision(
    taskId: string,
    ctrl: ActiveTaskControl,
    opts: {
      url: string
      cookieUrl: string
      title: string
      hint: string
      message: string
      actionHint?: string
      autoOpenDialog?: boolean
    },
  ): Promise<LoginWaitAction> {
    this.assertNotCancelled(ctrl)
    ctrl.loginUrl = opts.url
    ctrl.cookieUrl = opts.cookieUrl
    ctrl.loginTitle = opts.title
    ctrl.loginHint = opts.hint

    this.updateTask(taskId, {
      status: 'waiting_login',
      message: opts.message,
      actionHint: opts.actionHint,
    })

    return new Promise<LoginWaitAction>(resolve => {
      ctrl.loginResolver = resolve

      if (opts.autoOpenDialog !== false) {
        void this.scraper
          .openLoginDialog({
            url: opts.url,
            cookieUrl: opts.cookieUrl,
            title: opts.title,
            hint: opts.hint,
          })
          .then(res => {
            if (!ctrl.loginResolver) return
            if (ctrl.cancelled) {
              const r = ctrl.loginResolver
              ctrl.loginResolver = null
              r('cancel')
              return
            }
            if (res.confirmed) {
              const r = ctrl.loginResolver
              ctrl.loginResolver = null
              this.updateTask(taskId, {
                status: 'running',
                message: '已确认登录，正在复检权限并继续…',
                actionHint: undefined,
              })
              r('confirm')
            }
            // If user cancelled the native dialog, keep waiting_login open so the user
            // can tap "使用当前最高画质继续", "我已登录，继续导入", or "取消导入" in the banner.
          })
          .catch(() => {
            // If dialog failed to open, keep waiting_login so banner controls still work.
          })
      }
    })
  }

  private async runTask(taskId: string, ctrl: ActiveTaskControl): Promise<void> {
    const source = ctrl.source
    const url = source.homepage.trim()
    const writtenFiles: string[] = []
    const committedPageIds: string[] = []

    try {
      await this.scraper
        .startForeground({
          title: `正在导入：${source.name || '在线资料'}`,
          message: '准备抓取…',
          progress: 5,
        })
        .catch(() => {})

      await this.ensureSourceExists(source)
      this.assertNotCancelled(ctrl)

      if (isBilibiliVideoUrl(url)) {
        await this.runBilibiliImport(taskId, ctrl, writtenFiles, committedPageIds)
      } else if (isDirectImageUrl(url)) {
        await this.runDirectMediaImport(taskId, ctrl, 'image', writtenFiles, committedPageIds)
      } else if (
        isPublicPlatformMediaUrl(url) ||
        isDirectVideoUrl(url) ||
        isHlsUrl(url) ||
        isDashUrl(url) ||
        source.adapter === 'media' ||
        Boolean((source.videoQuality || '').trim()) ||
        Boolean(source.selectedFormatId) ||
        Boolean((source.selectedStreamUrl || '').trim())
      ) {
        await this.runHtml5VideoImport(taskId, ctrl, writtenFiles, committedPageIds)
      } else if (isDirectAudioUrl(url)) {
        await this.runDirectMediaImport(taskId, ctrl, 'audio', writtenFiles, committedPageIds)
      } else {
        // Check if page is a webpage/article (or HTML5 video / sniffed stream)
        await this.runWebArticleImport(taskId, ctrl, writtenFiles, committedPageIds)
      }

      this.assertNotCancelled(ctrl)
      if (committedPageIds.length > 0) {
        await this.markSourceImported(source.id)
      }
      this.updateTask(taskId, {
        status: 'succeeded',
        progress: 100,
        finishedAt: utcNow(),
        message: `导入完成（共 ${committedPageIds.length} 篇章节）`,
        error: undefined,
        actionHint: undefined,
      })
    } catch (err) {
      const isCancel = err instanceof TaskCancelledError || ctrl.cancelled
      if (isCancel) {
        await this.rollbackUncommitted(writtenFiles)
        this.updateTask(taskId, {
          status: 'cancelled',
          finishedAt: utcNow(),
          message: '导入已取消，已提交的章节已保留',
          error: undefined,
          actionHint: undefined,
        })
      } else {
        this.metricsCounters.errors++
        await this.rollbackUncommitted(writtenFiles)
        const msg = err instanceof Error ? err.message : '导入失败'
        this.updateTask(taskId, {
          status: 'failed',
          finishedAt: utcNow(),
          message: '导入失败',
          error: msg,
          actionHint: undefined,
        })
      }
    } finally {
      await this.scraper.stopForeground().catch(() => {})
    }
  }

  private async ensureSourceExists(source: SourceConfig): Promise<void> {
    const rows = await this.db.query<{ id: string }>('SELECT id FROM sources WHERE id = ?', [source.id])
    const now = utcNow()
    const payload = JSON.stringify({ ...source, enabled: true, updatedAt: now })
    if (!rows.length) {
      await this.db.run(
        `INSERT INTO sources(id, payload, archived, group_id, pinned, pinned_at, created_at, updated_at)
         VALUES (?, ?, 0, ?, ?, ?, ?, ?)`,
        [
          source.id,
          payload,
          source.groupId ?? null,
          source.pinned ? 1 : 0,
          source.pinnedAt ?? null,
          source.createdAt || now,
          now,
        ],
      )
    } else {
      await this.db.run('UPDATE sources SET payload = ?, updated_at = ? WHERE id = ?', [payload, now, source.id])
    }
  }

  private async markSourceImported(sourceId: string): Promise<void> {
    const rows = await this.db.query<{ payload: string }>('SELECT payload FROM sources WHERE id = ?', [sourceId])
    if (!rows.length) return
    try {
      const parsed = JSON.parse(rows[0].payload) as Record<string, unknown>
      const now = utcNow()
      parsed.imported = true
      parsed.updatedAt = now
      await this.db.run('UPDATE sources SET payload = ?, updated_at = ? WHERE id = ?', [
        JSON.stringify(parsed),
        now,
        sourceId,
      ])
    } catch {
      /* ignore */
    }
  }

  private async rollbackUncommitted(writtenFiles: string[]): Promise<void> {
    // A committed chapter owns its files. Only the current unpublished
    // generation is eligible for rollback.
    for (let i = writtenFiles.length - 1; i >= 0; i--) {
      try {
        await this.fs.deletePath(writtenFiles[i])
      } catch {
        /* best-effort */
      }
    }
  }

  // ==================== 1. Bilibili Single & Multi-P / Collection Import ====================

  private async runBilibiliImport(
    taskId: string,
    ctrl: ActiveTaskControl,
    writtenFiles: string[],
    committedPageIds: string[],
  ): Promise<void> {
    const source = ctrl.source
    const url = source.homepage.trim()
    let requestedQn = parseQualityPreference(source.videoQuality)

    this.updateTask(taskId, { progress: 6, message: '正在探测 B 站视频画质与分集…' })
    this.metricsCounters.requests++
    let probe = await probeBilibiliVideo(url, this.scraper, taskId)
    this.assertNotCancelled(ctrl)

    // Login / VIP quality decision loop
    let targetQn: number | null = null
    while (true) {
      const decision = evaluateQualityDecision(probe, requestedQn)
      if (decision.action === 'download') {
        targetQn = decision.targetQn
        break
      }
      const action = await this.waitForLoginOrDecision(taskId, ctrl, {
        url: 'https://passport.bilibili.com/login',
        cookieUrl: 'https://www.bilibili.com/',
        title: '登录 B 站解锁高画质（已静音）',
        hint: '登录后点击「我已登录，继续」',
        message: decision.message,
        actionHint: decision.actionHint,
        autoOpenDialog: decision.action === 'need_login',
      })
      if (action === 'cancel') {
        throw new TaskCancelledError()
      }
      if (action === 'fallback') {
        targetQn = decision.fallbackQn ?? probe.maxAvailableQn ?? 32
        requestedQn = targetQn
        break
      }
      if (action === 'skip') {
        throw new Error('已跳过当前视频')
      }
      // action === 'confirm': re-probe with updated CookieManager cookies
      this.updateTask(taskId, { progress: 10, message: '正在复检 B 站登录态与可用画质…' })
      this.metricsCounters.requests++
      probe = await probeBilibiliVideo(url, this.scraper, taskId)
      this.assertNotCancelled(ctrl)
    }

    const resolvedTargetQn = targetQn ?? probe.recommendedQn ?? probe.maxAvailableQn ?? 32

    // Determine episode list (selectedEpisodes or single episode)
    const allEpisodes = probe.episodes || []
    let targetEpisodes: VideoEpisodeOption[]
    if (allEpisodes.length > 1 && source.selectedEpisodes?.length) {
      const selectedSet = new Set(source.selectedEpisodes)
      targetEpisodes = allEpisodes.filter(ep => selectedSet.has(ep.id))
      if (!targetEpisodes.length) targetEpisodes = [allEpisodes[0]]
    } else if (allEpisodes.length > 1) {
      const current = allEpisodes.find(ep => ep.isCurrent) ?? allEpisodes[0]
      targetEpisodes = [current]
    } else {
      targetEpisodes = [
        {
          id: `${probe.bvid || `av${probe.aid}`}:p${probe.page || 1}`,
          index: 1,
          title: probe.title || source.name || 'B站视频',
          duration: probe.duration || 0,
          durationText: probe.durationText,
          bvid: probe.bvid,
          aid: probe.aid,
          cid: probe.cid,
          page: probe.page || 1,
          url: probe.url,
          isCurrent: true,
        },
      ]
    }

    const totalEps = targetEpisodes.length
    const existingCountRows = await this.db.query<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM imported_pages WHERE source_id = ?',
      [source.id],
    )
    const baseOrder = Number(existingCountRows[0]?.cnt || 0)

    for (let i = 0; i < totalEps; i++) {
      this.assertNotCancelled(ctrl)
      const ep = targetEpisodes[i]
      const epPrefix = totalEps > 1 ? `[${i + 1}/${totalEps}] ` : ''
      const pctBase = Math.round(12 + (i / totalEps) * 82)
      this.updateTask(taskId, {
        progress: pctBase,
        message: `${epPrefix}正在解析「${ep.title}」播放流…`,
      })
      await this.scraper
        .updateForeground({
          title: `正在导入：${source.name || ep.title}`,
          message: `${epPrefix}${ep.title}`,
          progress: pctBase,
        })
        .catch(() => {})

      let epCid = ep.cid || 0
      const epBvid = ep.bvid || probe.bvid || null
      const epAid = ep.aid || probe.aid || null
      if (!epCid && (epBvid || epAid)) {
        const epView = await fetchBilibiliView(this.scraper, epBvid, epAid, taskId)
        const epPages = (epView.pages as Record<string, unknown>[]) || []
        const epPart = epPages[(ep.page || 1) - 1] || epPages[0] || {}
        epCid = Number(epPart.cid || epView.cid || 0)
      }
      if (!epCid) {
        throw new Error(`无法获取分集「${ep.title}」的 cid`)
      }

      const referer = epBvid ? `https://www.bilibili.com/video/${epBvid}/` : ep.url
      this.metricsCounters.requests++
      const dashData = await fetchBilibiliPlayurl(this.scraper, {
        bvid: epBvid,
        aid: epAid,
        cid: epCid,
        qn: resolvedTargetQn,
        fnval: 4048,
        referer,
        loggedIn: probe.loggedIn,
        taskId,
      })
      let durlData: Record<string, unknown> | null = null
      try {
        durlData = await fetchBilibiliPlayurl(this.scraper, {
          bvid: epBvid,
          aid: epAid,
          cid: epCid,
          qn: resolvedTargetQn,
          fnval: 1,
          referer,
          loggedIn: probe.loggedIn,
          taskId,
        })
      } catch {
        durlData = null
      }

      const streams = selectStreamsFromPlayurl(dashData, durlData, resolvedTargetQn)
      const videoRel = `assets/bili-${taskId}-${shortHash(`${ep.id}:${epCid}:${streams.actualQn}`)}.mp4`
      const destRelPath = `${source.id}/${videoRel}`

      this.updateTask(taskId, {
        progress: Math.min(90, pctBase + 5),
        message: `${epPrefix}正在流式下载并无损封装（${streams.qualityLabel}）…`,
      })
      writtenFiles.push(destRelPath)
      const muxRes = await this.scraper.downloadAndMuxMedia({
        taskId,
        videoUrl: streams.videoUrl,
        audioUrl: streams.audioUrl || undefined,
        destRelPath,
        referer,
        title: `${epPrefix}${ep.title}`,
      })
      this.assertNotCancelled(ctrl)
      this.metricsCounters.assets++

      // Fetch CC / AI subtitles (best-effort)
      const subtitleTracks = await fetchBilibiliSubtitles(this.scraper, {
        bvid: epBvid,
        aid: epAid,
        cid: epCid,
        referer,
        taskId,
      }).catch(() => [])

      const pageId = `bili-${shortHash(ep.id)}`
      const publicVideoUrl = `/content/${encodeURIComponent(source.id)}/${videoRel}`
      const remotePoster = String((ep as { poster?: string }).poster || probe.poster || '').trim()
      const publicPosterUrl = await this.resolveVideoPosterUrl({
        sourceId: source.id,
        videoRel,
        remotePosterUrl: remotePoster,
        referer,
        taskId,
        writtenFiles,
      })
      const posterAttr = publicPosterUrl ? ` poster="${escapeAttr(publicPosterUrl)}"` : ''
      const subtitlePaths: string[] = []
      const trackTags: string[] = []
      const now = utcNow()

      for (let tIdx = 0; tIdx < subtitleTracks.length; tIdx++) {
        const tr = subtitleTracks[tIdx]
        const subRel = `assets/sub-${taskId}-${shortHash(`${ep.id}:${tr.srclang}:${tIdx}`)}.vtt`
        const subFullRel = `${source.id}/${subRel}`
        await this.fs.writeText(subFullRel, tr.vtt)
        writtenFiles.push(subFullRel)
        this.metricsCounters.assets++
        const publicSubUrl = `/content/${encodeURIComponent(source.id)}/${subRel}`
        const defAttr = tIdx === 0 ? ' default' : ''
        trackTags.push(
          `<track kind="subtitles" src="${escapeAttr(publicSubUrl)}" srclang="${escapeAttr(tr.srclang)}" label="${escapeAttr(tr.label)}"${defAttr} />`,
        )
        subtitlePaths.push(subRel)
      }

      const chapterHtml = [
        `<h1>${escapeHtml(ep.title)}</h1>`,
        `<video controls muted playsinline preload="metadata" src="${escapeAttr(publicVideoUrl)}"${posterAttr} data-quality-label="${escapeAttr(streams.qualityLabel)}" data-has-audio="${streams.hasAudio ? '1' : '0'}">`,
        `<source src="${escapeAttr(publicVideoUrl)}" type="video/mp4" />`,
        ...trackTags,
        `</video>`,
        probe.description && i === 0
          ? `<p>${escapeHtml(probe.description)}</p>`
          : '',
        `<p class="import-meta">画质：${escapeHtml(streams.qualityLabel)} · 大小：${Math.max(1, Math.round(muxRes.bytes / 1024))} KB · 来源：<a href="${escapeAttr(ep.url)}">${escapeHtml(ep.url)}</a></p>`,
      ]
        .filter(Boolean)
        .join('\n')

      const localPath = `pages/${pageId}-${taskId}.html`
      const pageFullRel = `${source.id}/${localPath}`
      await this.fs.writeText(pageFullRel, chapterHtml)
      writtenFiles.push(pageFullRel)

      await this.db.transaction(async (tx = this.db) => {
        await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [source.id, pageId])
        for (const [i, subRel] of subtitlePaths.entries()) {
          const tr = subtitleTracks[i]
          await tx.run(
            `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [source.id, pageId, subRel, tr.label, tr.srclang, JSON.stringify(tr.cues), now],
          )
        }
        await tx.run(
          `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
           VALUES (?, ?, NULL, ?, ?, 'article', ?, ?, ?, ?)`,
          [source.id, pageId, ep.title, pageId, ep.url, localPath, baseOrder + i + 1, now],
        )
        await indexChapter(tx, {
          sourceId: source.id,
          pageId,
          title: ep.title,
          html: chapterHtml,
          pageType: 'article',
          edited: false,
          now,
        })
      })
      writtenFiles.length = 0
      committedPageIds.push(pageId)
      this.metricsCounters.pages++
    }
  }

  // ==================== 2. Direct / HTML5 Video Import ====================

  private async runHtml5VideoImport(
    taskId: string,
    ctrl: ActiveTaskControl,
    writtenFiles: string[],
    committedPageIds: string[],
  ): Promise<void> {
    const source = ctrl.source
    const url = source.homepage.trim()
    this.updateTask(taskId, { progress: 10, message: '正在探测视频链接…' })
    const inspected = await inspectMobileMediaUrl(url, this.scraper, {
      allowBrowserSniff: source.importMode !== 'direct',
      taskId,
    })
    if (inspected.protectedMedia) {
      if (isPublicPlatformMediaUrl(url)) {
        const title = source.name || inspected.title || url
        const card = buildVideoLinkCardHtml(url, title, url)
        await this.saveWebChapter(taskId, ctrl, writtenFiles, committedPageIds, url, title, card)
        return
      }
      throw new Error(inspected.reason || PROTECTED_MEDIA_REASON)
    }
    const wantedStream = (source.selectedStreamUrl || '').trim()
    const wantedQn = (source.videoQuality || '').trim()
    let chosenCand = inspected.candidates[0]
    if (source.selectedFormatId) {
      const matched = inspected.candidates.find(c => c.formatId === source.selectedFormatId)
      if (!matched) throw new Error('所选媒体格式已失效，请重新识别并选择')
      chosenCand = matched
    } else if (wantedStream) {
      const normWanted = normalizeMediaCandidateUrl(wantedStream)
      const matched = inspected.candidates.find(c => normalizeMediaCandidateUrl(c.url) === normWanted)
      if (!matched) throw new Error('所选媒体流已失效，请重新识别并选择')
      chosenCand = matched
    } else if (wantedQn && inspected.candidates.length) {
      const matched = inspected.candidates.find(c => String(c.qn || '') === wantedQn)
      if (matched) chosenCand = matched
      else if (inspected.candidates.some(c => c.streamType === 'newpipe')) {
        throw new Error('所选清晰度已失效，请重新识别并选择')
      }
    }
    const chosenKind = chosenCand?.kind || (inspected.kind === 'audio' ? 'audio' : 'video')
    if (chosenKind === 'audio') {
      const audioUrl = chosenCand?.url || url
      const referer = chosenCand?.referer || inspected.finalUrl || url
      const headers = chosenCand?.headers
      const title = source.name || inspected.title || '在线音频'
      const pathPart = audioUrl.split('?')[0].split('#')[0]
      const dot = pathPart.lastIndexOf('.')
      const urlExt = dot >= 0 && pathPart.slice(dot).length <= 6 ? pathPart.slice(dot).toLowerCase() : ''
      const ext = chosenCand?.ext || urlExt || '.mp3'
      const assetRel = `assets/media-${taskId}-${shortHash(audioUrl)}${ext}`
      const destRelPath = `${source.id}/${assetRel}`
      writtenFiles.push(destRelPath)
      if (chosenCand?.streamType === 'hls') {
        if (!this.scraper.downloadHlsToMp4) throw new Error('当前环境暂不支持离线封装 HLS 音频流')
        await this.scraper.downloadHlsToMp4({ taskId, playlistUrl: audioUrl, destRelPath, headers, referer, title })
      } else {
        const res = await this.scraper.httpGet({
          url: audioUrl,
          referer,
          headers,
          responseType: 'file',
          destRelPath,
          timeoutMs: 30000,
          maxBytes: 100 * 1024 * 1024,
          taskId,
        })
        if (res.status >= 400 || res.bytes <= 0) {
          throw new Error(`下载音频失败（HTTP ${res.status}）`)
        }
      }
      this.assertNotCancelled(ctrl)
      this.metricsCounters.assets++
      const publicUrl = `/content/${encodeURIComponent(source.id)}/${assetRel}`
      const pageId = `audio-${shortHash(url)}`
      const attachedSub = await this.fetchAndSavePublicSubtitle({
        sourceId: source.id,
        pageId,
        taskId,
        subtitles: inspected.subtitles ?? [],
        referer,
        writtenFiles,
      })
      const html = [
        `<h1>${escapeHtml(title)}</h1>`,
        `<audio controls preload="metadata" src="${escapeAttr(publicUrl)}">`,
        attachedSub ? `<track kind="subtitles" src="${escapeAttr(attachedSub.publicSubUrl)}" srclang="${escapeAttr(attachedSub.srclang)}" label="${escapeAttr(attachedSub.label)}" default />` : '',
        '</audio>',
        `<p class="import-meta">来源：<a href="${escapeAttr(url)}">${escapeHtml(url)}</a></p>`,
      ].join('\n')
      const localPath = `pages/${pageId}-${taskId}.html`
      await this.fs.writeText(`${source.id}/${localPath}`, html)
      writtenFiles.push(`${source.id}/${localPath}`)
      this.assertNotCancelled(ctrl)
      const now = utcNow()
      await this.db.transaction(async (tx = this.db) => {
        if (attachedSub) {
          await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [source.id, pageId])
          await tx.run(
            `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [source.id, pageId, attachedSub.subRel, attachedSub.label, attachedSub.srclang, JSON.stringify(attachedSub.cues), now],
          )
        }
        await tx.run(
          `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
           VALUES (?, ?, NULL, ?, ?, 'article', ?, ?, 1, ?)`,
          [source.id, pageId, title, pageId, url, localPath, now],
        )
        await indexChapter(tx, {
          sourceId: source.id,
          pageId,
          title,
          html,
          pageType: 'article',
          edited: false,
          now,
        })
      })
      writtenFiles.length = 0
      committedPageIds.push(pageId)
      this.metricsCounters.pages++
      return
    }

    const probe = inspected.videoProbe ?? (await probeHtml5Video(url, this.scraper, taskId))
    const chosen = probe.qualities.find(q => String(q.qn) === wantedQn) ?? probe.qualities[0]
    const videoUrl = chosenCand?.url || chosen?.src || url
    const audioUrl = chosenCand?.audioUrl || undefined
    const isHls = chosenCand?.streamType === 'hls' || isHlsUrl(videoUrl)
    const isDash = chosenCand?.streamType === 'dash' || isDashUrl(videoUrl)
    const referer = chosenCand?.referer || inspected.finalUrl || url
    const headers = chosenCand?.headers
    const title = source.name || inspected.title || probe.title || '在线视频'
    const pageId = `vid-${shortHash(url)}`
    const videoRel = `assets/vid-${taskId}-${shortHash(`${videoUrl}:${audioUrl || ''}`)}.mp4`
    const destRelPath = `${source.id}/${videoRel}`

    writtenFiles.push(destRelPath)
    if (isDash) {
      if (typeof this.scraper.downloadDashToMp4 !== 'function') {
        throw new Error('当前环境暂不支持离线封装 DASH (.mpd) 视频流')
      }
      await this.scraper.downloadDashToMp4({
        taskId,
        manifestUrl: videoUrl,
        destRelPath,
        headers,
        referer,
        title,
      })
    } else if (isHls) {
      if (typeof this.scraper.downloadHlsToMp4 !== 'function') {
        throw new Error('当前环境暂不支持离线封装 HLS (.m3u8) 视频流')
      }
      await this.scraper.downloadHlsToMp4({
        taskId,
        playlistUrl: videoUrl,
        destRelPath,
        headers,
        referer,
        title,
      })
    } else {
      await this.scraper.downloadAndMuxMedia({
        taskId,
        videoUrl,
        audioUrl,
        destRelPath,
        headers,
        referer,
        title,
      })
    }
    this.assertNotCancelled(ctrl)
    this.metricsCounters.assets++

    const publicVideoUrl = `/content/${encodeURIComponent(source.id)}/${videoRel}`
    const publicPosterUrl = await this.resolveVideoPosterUrl({
      sourceId: source.id,
      videoRel,
      remotePosterUrl: String(probe.poster || '').trim(),
      referer,
      taskId,
      writtenFiles,
    })
    const attachedSub = await this.fetchAndSavePublicSubtitle({
      sourceId: source.id,
      pageId,
      taskId,
      subtitles: inspected.subtitles ?? [],
      referer,
      writtenFiles,
    })
    const posterAttr = publicPosterUrl ? ` poster="${escapeAttr(publicPosterUrl)}"` : ''
    const trackTag = attachedSub
      ? `<track kind="subtitles" src="${escapeAttr(attachedSub.publicSubUrl)}" srclang="${escapeAttr(attachedSub.srclang)}" label="${escapeAttr(attachedSub.label)}" default />`
      : ''
    const html = [
      `<h1>${escapeHtml(title)}</h1>`,
      `<video controls muted playsinline preload="metadata" src="${escapeAttr(publicVideoUrl)}"${posterAttr}><source src="${escapeAttr(publicVideoUrl)}" type="video/mp4" />${trackTag}</video>`,
    ].join('\n')

    const localPath = `pages/${pageId}-${taskId}.html`
    await this.fs.writeText(`${source.id}/${localPath}`, html)
    writtenFiles.push(`${source.id}/${localPath}`)
    this.assertNotCancelled(ctrl)

    const now = utcNow()
    await this.db.transaction(async (tx = this.db) => {
      if (attachedSub) {
        await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [source.id, pageId])
        await tx.run(
          `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [source.id, pageId, attachedSub.subRel, attachedSub.label, attachedSub.srclang, JSON.stringify(attachedSub.cues), now],
        )
      }
      await tx.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, NULL, ?, ?, 'article', ?, ?, 1, ?)`,
        [source.id, pageId, title, pageId, url, localPath, now],
      )
      await indexChapter(tx, {
        sourceId: source.id,
        pageId,
        title,
        html,
        pageType: 'article',
        edited: false,
        now,
      })
    })
    writtenFiles.length = 0
    committedPageIds.push(pageId)
    this.metricsCounters.pages++
  }

  private async fetchAndSavePublicSubtitle(params: {
    sourceId: string
    pageId: string
    taskId: string
    subtitles: Array<{ url: string; srclang: string; label: string; ext?: string }>
    referer: string
    writtenFiles: string[]
  }): Promise<{
    subRel: string
    publicSubUrl: string
    srclang: string
    label: string
    cues: Array<{ start: number; end: number; text: string }>
  } | null> {
    const list = (params.subtitles || []).filter(s => Boolean(s?.url))
    if (!list.length) return null
    for (const sub of list.slice(0, 3)) {
      try {
        const res = await this.scraper.httpGet({
          url: sub.url,
          referer: params.referer,
          timeoutMs: 12000,
          maxBytes: 2 * 1024 * 1024,
          taskId: params.taskId,
        })
        if (res.status >= 400 || !res.body) continue
        const normalized = normalizeSubtitleTextToVtt(res.body)
        if (!normalized || !normalized.cues.length) continue
        const subRel = `assets/sub-${params.taskId}-${shortHash(`${params.pageId}:${sub.srclang}`)}.vtt`
        const subFullRel = `${params.sourceId}/${subRel}`
        await this.fs.writeText(subFullRel, normalized.vtt)
        params.writtenFiles.push(subFullRel)
        this.metricsCounters.assets++
        return {
          subRel,
          publicSubUrl: `/content/${encodeURIComponent(params.sourceId)}/${subRel}`,
          srclang: sub.srclang || 'zh',
          label: sub.label || '字幕',
          cues: normalized.cues,
        }
      } catch {
        // Isolated: subtitle failure never affects main media import
      }
    }
    return null
  }

  private async resolveVideoPosterUrl(params: {
    sourceId: string
    videoRel: string
    remotePosterUrl?: string
    referer: string
    taskId: string
    writtenFiles: string[]
  }): Promise<string> {
    const { sourceId, videoRel, remotePosterUrl, referer, taskId, writtenFiles } = params
    const posterHash = shortHash(`${sourceId}:${videoRel}:${remotePosterUrl || ''}`)

    if (remotePosterUrl && /^https?:\/\//i.test(remotePosterUrl)) {
      const pathPart = remotePosterUrl.split('?')[0].split('#')[0]
      const m = pathPart.match(/\.(jpg|jpeg|png|webp)$/i)
      const ext = m ? (m[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${m[1].toLowerCase()}`) : '.jpg'
      const posterRel = `assets/poster-${posterHash}${ext}`
      const posterFullRel = `${sourceId}/${posterRel}`
      try {
        const res = await this.scraper.httpGet({
          url: remotePosterUrl,
          referer,
          responseType: 'file',
          destRelPath: posterFullRel,
          timeoutMs: 15000,
          maxBytes: 10 * 1024 * 1024,
          taskId,
        })
        const ct = String(res.contentType || '').toLowerCase()
        if (res.status < 400 && res.bytes > 0 && (!ct || ct.startsWith('image/'))) {
          writtenFiles.push(posterFullRel)
          this.metricsCounters.assets++
          return `/content/${encodeURIComponent(sourceId)}/${posterRel}`
        }
        await this.fs.deletePath(posterFullRel).catch(() => {})
      } catch {
        await this.fs.deletePath(posterFullRel).catch(() => {})
      }
    }

    if (typeof this.scraper.extractVideoPoster === 'function') {
      const posterRel = `assets/poster-${posterHash}.jpg`
      const posterFullRel = `${sourceId}/${posterRel}`
      try {
        const extracted = await this.scraper.extractVideoPoster({
          videoRelPath: `${sourceId}/${videoRel}`,
          posterRelPath: posterFullRel,
          timeUs: 1_000_000,
          maxWidth: 960,
        })
        if (extracted?.ok && extracted.bytes > 0) {
          writtenFiles.push(posterFullRel)
          this.metricsCounters.assets++
          return `/content/${encodeURIComponent(sourceId)}/${posterRel}`
        }
      } catch {
        // Best-effort poster extraction
      }
    }

    return ''
  }

  private async runDirectMediaImport(
    taskId: string,
    ctrl: ActiveTaskControl,
    kind: 'audio' | 'image',
    writtenFiles: string[],
    committedPageIds: string[],
  ): Promise<void> {
    const source = ctrl.source
    const url = source.homepage.trim()
    const label = kind === 'audio' ? '音频' : '图片'
    this.updateTask(taskId, { progress: 18, message: `正在下载${label}到本地…` })
    const pathPart = url.split('?')[0].split('#')[0]
    const dot = pathPart.lastIndexOf('.')
    const ext = dot >= 0 ? pathPart.slice(dot).toLowerCase() : (kind === 'audio' ? '.mp3' : '.png')
    const assetRel = `assets/media-${taskId}-${shortHash(url)}${ext}`
    const destRelPath = `${source.id}/${assetRel}`
    writtenFiles.push(destRelPath)

    const res = await this.scraper.httpGet({
      url,
      referer: url,
      responseType: 'file',
      destRelPath,
      timeoutMs: 30000,
      maxBytes: kind === 'image' ? 20 * 1024 * 1024 : 100 * 1024 * 1024,
      taskId,
    })
    if (res.status >= 400 || res.bytes <= 0) {
      throw new Error(`下载${label}失败（HTTP ${res.status}）`)
    }
    this.assertNotCancelled(ctrl)
    this.metricsCounters.assets++

    const fallbackTitle = decodeURIComponent(pathPart.split('/').pop() || `在线${label}`)
    const title = source.name || fallbackTitle
    const publicUrl = `/content/${encodeURIComponent(source.id)}/${assetRel}`
    const mediaHtml = kind === 'audio'
      ? `<audio controls preload="metadata" src="${escapeAttr(publicUrl)}"></audio>`
      : `<figure><img src="${escapeAttr(publicUrl)}" alt="${escapeAttr(title)}" /><figcaption>${escapeHtml(title)}</figcaption></figure>`
    const html = [
      `<h1>${escapeHtml(title)}</h1>`,
      mediaHtml,
      `<p class="import-meta">来源：<a href="${escapeAttr(url)}">${escapeHtml(url)}</a></p>`,
    ].join('\n')

    const pageId = `${kind}-${shortHash(url)}`
    const localPath = `pages/${pageId}-${taskId}.html`
    await this.fs.writeText(`${source.id}/${localPath}`, html)
    writtenFiles.push(`${source.id}/${localPath}`)
    this.assertNotCancelled(ctrl)

    const now = utcNow()
    await this.db.transaction(async (tx = this.db) => {
      await tx.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, NULL, ?, ?, 'article', ?, ?, 1, ?)`,
        [source.id, pageId, title, pageId, url, localPath, now],
      )
      await indexChapter(tx, {
        sourceId: source.id,
        pageId,
        title,
        html,
        pageType: 'article',
        edited: false,
        now,
      })
    })
    writtenFiles.length = 0
    committedPageIds.push(pageId)
    this.metricsCounters.pages++
  }

  // ==================== 3. Webpage & CSDN Article Import ====================

  private async runWebArticleImport(
    taskId: string,
    ctrl: ActiveTaskControl,
    writtenFiles: string[],
    committedPageIds: string[],
  ): Promise<void> {
    const source = ctrl.source
    const url = source.homepage.trim()

    const fetchAndExtract = async () => {
      this.updateTask(taskId, { progress: 15, message: '正在抓取网页正文…' })
      this.metricsCounters.requests++
      let rawHtml = ''
      let finalUrl = url

      if (source.importMode === 'browser') {
        const rendered = await this.scraper.renderPage({ url, taskId })
        rawHtml = rendered.html
        finalUrl = rendered.finalUrl || url
      } else {
        try {
          const res = await this.scraper.httpGet({ url, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, taskId })
          if (res.status < 400 && res.body) {
            rawHtml = res.body
            finalUrl = res.finalUrl || url
          }
        } catch {
          rawHtml = ''
        }
        let extracted = extractArticleFromHtml(rawHtml, finalUrl)
        // Fallback to hidden muted WebView if direct fetch failed or got a JS shell
        if (source.importMode !== 'direct' && (!rawHtml || extracted.textLength < 80)) {
          this.updateTask(taskId, { progress: 25, message: '直接抓取内容较少，正在使用静音 WebView 渲染…' })
          const rendered = await this.scraper.renderPage({ url, taskId })
          rawHtml = rendered.html
          finalUrl = rendered.finalUrl || url
          extracted = extractArticleFromHtml(rawHtml, finalUrl)
        }
        return { extracted, finalUrl }
      }
      return { extracted: extractArticleFromHtml(rawHtml, finalUrl), finalUrl }
    }

    let { extracted, finalUrl } = await fetchAndExtract()
    this.assertNotCancelled(ctrl)

    // Login wall handling (e.g. CSDN login-gated articles)
    if (extracted.needsLogin) {
      const action = await this.waitForLoginOrDecision(taskId, ctrl, {
        url: extracted.loginUrl,
        cookieUrl: finalUrl,
        title: '站点登录验证（已静音）',
        hint: '登录后点击「我已登录，继续」',
        message: extracted.loginReason,
        actionHint: 'page_login',
        autoOpenDialog: true,
      })
      if (action === 'cancel') throw new TaskCancelledError()
      if (action === 'skip') {
        return
      }
      // Re-fetch with CookieManager cookies after login
      const retried = await fetchAndExtract()
      extracted = retried.extracted
      finalUrl = retried.finalUrl
      this.assertNotCancelled(ctrl)
    }

    // Download article images locally & rewrite src paths
    this.updateTask(taskId, { progress: 55, message: `正在离线保存正文图片（共 ${extracted.imageUrls.length} 张）…` })
    const { html: finalHtml, downloadedAssets } = await downloadAndRewriteArticleImages({
      html: extracted.html,
      imageUrls: extracted.imageUrls,
      sourceId: source.id,
      referer: finalUrl,
      scraper: this.scraper,
      taskId,
      isCancelled: () => ctrl.cancelled,
    })
    writtenFiles.push(...downloadedAssets)
    this.metricsCounters.assets += downloadedAssets.length
    this.assertNotCancelled(ctrl)

    await this.saveWebChapter(taskId, ctrl, writtenFiles, committedPageIds, finalUrl, extracted.title || source.name || finalUrl, finalHtml)
  }

  private async saveWebChapter(
    taskId: string,
    ctrl: ActiveTaskControl,
    writtenFiles: string[],
    committedPageIds: string[],
    finalUrl: string,
    pageTitle: string,
    finalHtml: string,
  ): Promise<void> {
    this.assertNotCancelled(ctrl)
    const source = ctrl.source
    const pageId = `web-${shortHash(finalUrl)}`
    const localPath = `pages/${pageId}-${taskId}.html`
    const pageFullRel = `${source.id}/${localPath}`
    await this.fs.writeText(pageFullRel, finalHtml)
    writtenFiles.push(pageFullRel)
    this.assertNotCancelled(ctrl)

    const now = utcNow()
    await this.db.transaction(async (tx = this.db) => {
      await tx.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, NULL, ?, ?, 'article', ?, ?, 1, ?)`,
        [source.id, pageId, pageTitle, pageId, finalUrl, localPath, now],
      )
      await indexChapter(tx, {
        sourceId: source.id,
        pageId,
        title: pageTitle,
        html: finalHtml,
        pageType: 'article',
        edited: false,
        now,
      })
    })
    writtenFiles.length = 0
    committedPageIds.push(pageId)
    this.metricsCounters.pages++
  }
}
