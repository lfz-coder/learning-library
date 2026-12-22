import type { VideoEpisodeOption, VideoProbeResult, VideoQualityAccess, VideoQualityOption } from '../../types/library'
import type { SubtitleCue } from '../subtitles'
import type { WebScraperBridge } from './webScraper'

const BILI_VIDEO_RE = /(?:^|\/)(?:video\/)?(BV[0-9A-Za-z]{10}|av(\d+))(?:\/|$|\?)/i
const DIRECT_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.ogg', '.ogv', '.m4v'])

interface BiliQualityMeta {
  label: string
  shortLabel: string
  width: number
  height: number
  tier: 'anonymous' | 'login' | 'vip'
}

export const BILIBILI_QUALITIES: Record<number, BiliQualityMeta> = {
  127: { label: '8K 超高清', shortLabel: '8K', width: 7680, height: 4320, tier: 'vip' },
  126: { label: '杜比视界', shortLabel: '杜比视界', width: 3840, height: 2160, tier: 'vip' },
  125: { label: 'HDR 真彩色', shortLabel: 'HDR', width: 3840, height: 2160, tier: 'vip' },
  120: { label: '4K 超清', shortLabel: '4K', width: 3840, height: 2160, tier: 'vip' },
  116: { label: '1080P60 高帧率', shortLabel: '1080P60', width: 1920, height: 1080, tier: 'vip' },
  112: { label: '1080P+ 高码率', shortLabel: '1080P+', width: 1920, height: 1080, tier: 'vip' },
  80: { label: '1080P 高清', shortLabel: '1080P', width: 1920, height: 1080, tier: 'login' },
  74: { label: '720P60 高帧率', shortLabel: '720P60', width: 1280, height: 720, tier: 'vip' },
  64: { label: '720P 高清', shortLabel: '720P', width: 1280, height: 720, tier: 'login' },
  32: { label: '480P 清晰', shortLabel: '480P', width: 854, height: 480, tier: 'anonymous' },
  16: { label: '360P 流畅', shortLabel: '360P', width: 640, height: 360, tier: 'anonymous' },
}

const ESTIMATED_BITRATE_KBPS: Record<number, number> = {
  127: 25000,
  126: 16000,
  125: 14000,
  120: 12000,
  116: 6500,
  112: 5500,
  80: 3200,
  74: 2600,
  64: 1800,
  32: 900,
  16: 450,
}

const ACCESS_LABELS: Record<VideoQualityAccess, string> = {
  available: '可直接获取',
  login_required: '需登录解锁',
  vip_required: '需大会员',
}

const QUALITY_ALIASES: Record<string, number> = {
  '8k': 127,
  '4k': 120,
  '1080p60': 116,
  '1080p+': 112,
  '1080p': 80,
  '720p60': 74,
  '720p': 64,
  '480p': 32,
  '360p': 16,
}

export interface QualityDecision {
  action: 'download' | 'need_login' | 'need_vip_or_downgrade'
  targetQn: number | null
  fallbackQn?: number
  reason: string
  actionHint?: 'video_quality_login' | 'video_vip_downgrade'
  message: string
}

export interface BiliSubtitleTrack {
  url: string
  srclang: string
  label: string
  vtt: string
  cues: SubtitleCue[]
}

export interface SelectedStreams {
  videoUrl: string
  audioUrl: string
  hasAudio: boolean
  actualQn: number
  qualityLabel: string
}

export function formatSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes >= 1024 ** 3) return `约 ${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `约 ${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `约 ${Math.max(1, Math.floor(bytes / 1024))} KB`
}

export function formatDuration(seconds?: number | null): string {
  if (!seconds || seconds <= 0) return ''
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`
}

export function parseQualityPreference(value?: string | number | null): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value > 0 ? value : null
  const text = String(value).trim()
  if (!text || ['auto', 'default', 'best'].includes(text.toLowerCase())) return null
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    return n > 0 ? n : null
  }
  return QUALITY_ALIASES[text.toLowerCase()] ?? null
}

export function parseBilibiliUrl(rawUrl: string): { bvid: string | null; aid: number | null; page: number } {
  try {
    const parsed = new URL(rawUrl.trim())
    const host = parsed.hostname.toLowerCase()
    if (host !== 'bilibili.com' && !host.endsWith('.bilibili.com')) {
      return { bvid: null, aid: null, page: 1 }
    }
    const m = parsed.pathname.match(BILI_VIDEO_RE)
    if (!m) return { bvid: null, aid: null, page: 1 }
    const token = m[1]
    const rawPage = Number(parsed.searchParams.get('p') || '1')
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
    if (token.toLowerCase().startsWith('bv')) {
      return { bvid: `BV${token.slice(2)}`, aid: null, page }
    }
    return { bvid: null, aid: Number(m[2]), page }
  } catch {
    return { bvid: null, aid: null, page: 1 }
  }
}

export function isBilibiliVideoUrl(url: string): boolean {
  const { bvid, aid } = parseBilibiliUrl(url)
  return Boolean(bvid || aid)
}

export function isDirectVideoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const idx = parsed.pathname.lastIndexOf('.')
    if (idx < 0) return false
    return DIRECT_VIDEO_EXTS.has(parsed.pathname.slice(idx).toLowerCase())
  } catch {
    return false
  }
}

function codecShortName(codecs?: string): string {
  const low = (codecs || '').toLowerCase()
  if (low.startsWith('avc')) return 'H.264'
  if (low.startsWith('hev') || low.startsWith('hvc')) return 'HEVC'
  if (low.startsWith('av01')) return 'AV1'
  return codecs ? codecs.split('.')[0].toUpperCase() : ''
}

function pickBestDashStream(streams: Record<string, unknown>[], qn: number): Record<string, unknown> | null {
  const candidates = streams.filter(s => Number(s.id || 0) === qn)
  if (!candidates.length) return null
  // Prefer H.264 (avc1) for universal Android MediaMuxer + HTML5 playback compatibility, then HEVC, then AV1.
  const score = (item: Record<string, unknown>): [number, number] => {
    const codecs = String(item.codecs || '').toLowerCase()
    const rank = codecs.startsWith('avc') ? 3 : codecs.startsWith('hev') || codecs.startsWith('hvc') ? 2 : 1
    return [rank, Number(item.bandwidth || 0)]
  }
  return candidates.reduce((best, cur) => {
    const [br, bb] = score(best)
    const [cr, cb] = score(cur)
    return cr > br || (cr === br && cb > bb) ? cur : best
  })
}

function pickBestDashAudio(audios: Record<string, unknown>[]): Record<string, unknown> | null {
  if (!audios.length) return null
  // Prefer AAC (mp4a) which Android MediaMuxer supports natively in MP4 containers.
  const score = (item: Record<string, unknown>): [number, number] => {
    const codecs = String(item.codecs || '').toLowerCase()
    const rank = codecs.startsWith('mp4a') ? 2 : 1
    return [rank, Number(item.bandwidth || 0)]
  }
  return audios.reduce((best, cur) => {
    const [br, bb] = score(best)
    const [cr, cb] = score(cur)
    return cr > br || (cr === br && cb > bb) ? cur : best
  })
}

export function classifyBilibiliQualities(
  playurlData: Record<string, unknown>,
  opts: {
    durationSec?: number
    loggedIn?: boolean
    isVip?: boolean
    durlData?: Record<string, unknown> | null
    muxerAvailable?: boolean
  } = {},
): {
  qualities: VideoQualityOption[]
  maxAvailableQn: number
  maxLoginUnlockableQn: number
  recommendedQn: number
} {
  const durationSec = opts.durationSec ?? 0
  const loggedIn = Boolean(opts.loggedIn)
  const isVip = Boolean(opts.isVip)
  const muxerAvailable = opts.muxerAvailable ?? true

  const acceptQuality = ((playurlData.accept_quality as unknown[]) || [])
    .map(q => Number(q))
    .filter(q => Number.isFinite(q) && q > 0)
  const acceptDescList = ((playurlData.accept_description as unknown[]) || []).map(String)
  const descByQn = new Map<number, string>()
  for (let i = 0; i < Math.min(acceptQuality.length, acceptDescList.length); i++) {
    descByQn.set(acceptQuality[i], acceptDescList[i])
  }

  const dash = (playurlData.dash as Record<string, unknown>) || {}
  const dashVideos = ((dash.video as Record<string, unknown>[]) || []).filter(Boolean)
  const dashAudios = ((dash.audio as Record<string, unknown>[]) || []).filter(Boolean)
  const bestAudioBw = dashAudios.reduce((mx, a) => Math.max(mx, Number(a.bandwidth || 0)), 0)

  const durlSrc = opts.durlData || playurlData
  const durlQn = Number(durlSrc.quality || 0)
  const durlList = ((durlSrc.durl as Record<string, unknown>[]) || []).filter(Boolean)
  const durlSize = durlList.length ? Number(durlList[0].size || 0) : 0

  const playableQns = new Set<number>()
  for (const v of dashVideos) {
    const id = Number(v.id || 0)
    if (id > 0) playableQns.add(id)
  }
  if (durlList.length && durlQn > 0) playableQns.add(durlQn)

  const allQns = Array.from(new Set([...acceptQuality, ...playableQns])).sort((a, b) => b - a)
  const qnList = allQns.length ? allQns : [32, 16]

  const options: VideoQualityOption[] = qnList.map(qn => {
    const meta = BILIBILI_QUALITIES[qn] ?? {
      label: descByQn.get(qn) || `${qn}P`,
      shortLabel: `Q${qn}`,
      width: 0,
      height: 0,
      tier: 'vip' as const,
    }
    const label = descByQn.get(qn) || meta.label
    const stream = pickBestDashStream(dashVideos, qn)
    const width = stream ? Number(stream.width || 0) || meta.width : meta.width
    const height = stream ? Number(stream.height || 0) || meta.height : meta.height
    const fpsRaw = stream ? String(stream.frameRate || stream.frame_rate || '') : ''
    let fps: number | null = null
    if (fpsRaw) {
      if (fpsRaw.includes('/')) {
        const [num, den] = fpsRaw.split('/', 2).map(Number)
        if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
          fps = Math.round((num / den) * 10) / 10
        }
      } else {
        const f = Number(fpsRaw)
        if (Number.isFinite(f)) fps = Math.round(f * 10) / 10
      }
    }
    const codec = stream ? codecShortName(String(stream.codecs || '')) : ''

    let estimatedBytes: number | null = null
    if (durlList.length && durlQn === qn && durlSize > 0) {
      estimatedBytes = durlSize
    } else if (stream && durationSec > 0 && Number(stream.bandwidth || 0) > 0) {
      const totalBw = Number(stream.bandwidth || 0) + (muxerAvailable ? bestAudioBw : 0)
      estimatedBytes = Math.round((totalBw * durationSec) / 8)
    } else if (durationSec > 0 && ESTIMATED_BITRATE_KBPS[qn]) {
      estimatedBytes = Math.round((ESTIMATED_BITRATE_KBPS[qn] * 1000 * durationSec) / 8)
    }

    let access: VideoQualityAccess
    if (playableQns.has(qn) || meta.tier === 'anonymous') {
      access = 'available'
    } else if (meta.tier === 'login' && loggedIn) {
      access = 'available'
    } else if (meta.tier === 'vip' && loggedIn && isVip) {
      access = 'available'
    } else if (meta.tier === 'login') {
      access = 'login_required'
    } else {
      access = 'vip_required'
    }

    const hasAudio = Boolean(
      (durlList.length && durlQn === qn) ||
      (dashAudios.length && muxerAvailable) ||
      (!dashVideos.length && durlList.length),
    )

    return {
      qn,
      label,
      shortLabel: meta.shortLabel,
      width,
      height,
      fps,
      codec,
      estimatedBytes,
      estimatedSizeText: formatSize(estimatedBytes),
      access,
      accessLabel: ACCESS_LABELS[access],
      hasAudio,
      recommended: false,
    }
  })

  const availableQns = options.filter(o => o.access === 'available').map(o => o.qn)
  const maxAvailableQn = availableQns.length ? Math.max(...availableQns) : (options[options.length - 1]?.qn ?? 32)
  const recommendedQn = availableQns.includes(80) ? 80 : maxAvailableQn
  for (const opt of options) {
    opt.recommended = opt.qn === recommendedQn
  }
  const loginUnlockable = options.filter(o => o.access === 'login_required').map(o => o.qn)
  const maxLoginUnlockableQn = loginUnlockable.length ? Math.max(...loginUnlockable) : maxAvailableQn

  return {
    qualities: options,
    maxAvailableQn,
    maxLoginUnlockableQn,
    recommendedQn,
  }
}

export function evaluateQualityDecision(probe: VideoProbeResult, requestedQn: number | null): QualityDecision {
  const qualities = probe.qualities || []
  if (!qualities.length) {
    return { action: 'download', targetQn: null, reason: 'no_quality_list', message: '' }
  }
  const byQn = new Map(qualities.map(q => [q.qn, q]))
  const recommendedQn = probe.recommendedQn ?? qualities[0].qn
  const maxAvailQn = probe.maxAvailableQn ?? recommendedQn
  const maxAvailOpt = byQn.get(maxAvailQn) ?? qualities[qualities.length - 1]
  const loggedIn = Boolean(probe.loggedIn)

  if (requestedQn === null) {
    const target = byQn.get(recommendedQn) ?? maxAvailOpt
    return {
      action: 'download',
      targetQn: target.qn,
      reason: 'recommended',
      message: `将使用推荐画质「${target.label}」下载`,
    }
  }

  const chosen = byQn.get(requestedQn)
  if (!chosen) {
    const avail = qualities.filter(q => q.access === 'available')
    const lower = avail.filter(q => q.qn <= requestedQn)
    const fallback = lower[0] ?? maxAvailOpt
    return {
      action: 'download',
      targetQn: fallback.qn,
      reason: 'closest_available',
      message: `该视频无指定画质，已自动选择「${fallback.label}」`,
    }
  }

  if (chosen.access === 'available') {
    return {
      action: 'download',
      targetQn: chosen.qn,
      reason: 'available',
      message: `将下载所选画质「${chosen.label}」`,
    }
  }

  if (chosen.access === 'login_required') {
    return {
      action: 'need_login',
      targetQn: chosen.qn,
      fallbackQn: maxAvailOpt.qn,
      reason: 'login_required',
      actionHint: 'video_quality_login',
      message:
        `当前未登录仅可直接获取「${maxAvailOpt.label}」，` +
        `您选择的「${chosen.label}」需要登录 B 站账号解锁。` +
        '请在应用内静音登录窗口完成登录并点击「我已登录，继续」' +
        `（或点击「使用当前最高画质继续」直接抓取 ${maxAvailOpt.shortLabel}）。`,
    }
  }

  if (!loggedIn) {
    return {
      action: 'need_login',
      targetQn: chosen.qn,
      fallbackQn: maxAvailOpt.qn,
      reason: 'vip_login_required',
      actionHint: 'video_quality_login',
      message:
        `当前未登录仅可直接获取「${maxAvailOpt.label}」，` +
        `您选择的「${chosen.label}」需要登录大会员账号解锁。` +
        '请在应用内静音登录窗口完成登录并点击「我已登录，继续」' +
        `（或点击「使用当前最高画质继续」直接抓取 ${maxAvailOpt.shortLabel}）。`,
    }
  }

  return {
    action: 'need_vip_or_downgrade',
    targetQn: chosen.qn,
    fallbackQn: maxAvailOpt.qn,
    reason: 'vip_required',
    actionHint: 'video_vip_downgrade',
    message:
      `已检测到 B 站登录态，但当前账号权限不支持「${chosen.label}」（需大会员）；` +
      `当前最高可用画质为「${maxAvailOpt.label}」。` +
      '您可以切换大会员账号后点击「我已登录，继续导入」，' +
      `或点击「使用当前最高画质继续」一键降级下载 ${maxAvailOpt.shortLabel}。`,
  }
}

export function extractBilibiliEpisodes(
  view: Record<string, unknown>,
  opts: { currentBvid?: string; currentPage?: number } = {},
): {
  isMultiPart: boolean
  isCollection: boolean
  collectionTitle: string
  episodes: VideoEpisodeOption[]
} {
  const resolvedBvid = String(view.bvid || opts.currentBvid || '').trim()
  const aid = view.aid ? Number(view.aid) : undefined
  const pages = ((view.pages as Record<string, unknown>[]) || []).filter(Boolean)
  const baseTitle = String(view.title || resolvedBvid || 'B站视频').trim()
  const currentPage = opts.currentPage ?? 1

  if (pages.length > 1) {
    const episodes: VideoEpisodeOption[] = pages.map((part, i) => {
      const pNum = Number(part.page || i + 1)
      const pCid = Number(part.cid || 0)
      const pDur = Number(part.duration || 0)
      const pTitle = String(part.part || '').trim() || `P${pNum}`
      const epUrl = resolvedBvid
        ? `https://www.bilibili.com/video/${resolvedBvid}/?p=${pNum}`
        : `https://www.bilibili.com/video/av${aid}/?p=${pNum}`
      return {
        id: `${resolvedBvid || `av${aid}`}:p${pNum}`,
        index: i + 1,
        title: pTitle,
        duration: pDur,
        durationText: formatDuration(pDur),
        bvid: resolvedBvid,
        aid,
        cid: pCid,
        page: pNum,
        url: epUrl,
        isCurrent: pNum === currentPage,
      }
    })
    return {
      isMultiPart: true,
      isCollection: false,
      collectionTitle: baseTitle,
      episodes,
    }
  }

  const ugcSeason = view.ugc_season as Record<string, unknown> | undefined
  if (ugcSeason && typeof ugcSeason === 'object') {
    const sections = ((ugcSeason.sections as Record<string, unknown>[]) || []).filter(Boolean)
    const episodes: VideoEpisodeOption[] = []
    const seen = new Set<string>()
    for (const sec of sections) {
      const secTitle = String(sec.title || '').trim()
      for (const ep of ((sec.episodes as Record<string, unknown>[]) || []).filter(Boolean)) {
        const epBvid = String(ep.bvid || '').trim()
        const epAid = ep.aid ? Number(ep.aid) : undefined
        const epPageInfo = (ep.page as Record<string, unknown>) || {}
        const epArc = (ep.arc as Record<string, unknown>) || {}
        const epPageNum = Number(epPageInfo.page || 1)
        const epCid = Number(ep.cid || epPageInfo.cid || 0)
        const epDur = Number(epArc.duration || epPageInfo.duration || 0)
        const epTitle = String(ep.title || epArc.title || '').trim() || `第 ${episodes.length + 1} 集`
        const epId = `${epBvid || `av${epAid}`}:p${epPageNum}`
        if (seen.has(epId)) continue
        seen.add(epId)
        const suffix = epPageNum > 1 ? `?p=${epPageNum}` : ''
        const epUrl = epBvid
          ? `https://www.bilibili.com/video/${epBvid}/${suffix}`
          : epAid
            ? `https://www.bilibili.com/video/av${epAid}/${suffix}`
            : ''
        if (!epUrl) continue
        episodes.push({
          id: epId,
          index: episodes.length + 1,
          title: epTitle,
          duration: epDur,
          durationText: formatDuration(epDur),
          bvid: epBvid,
          aid: epAid,
          cid: epCid,
          page: epPageNum,
          url: epUrl,
          sectionTitle: secTitle || undefined,
          isCurrent: Boolean(resolvedBvid && epBvid === resolvedBvid && epPageNum === currentPage),
        })
      }
    }
    if (episodes.length > 1) {
      return {
        isMultiPart: false,
        isCollection: true,
        collectionTitle: String(ugcSeason.title || baseTitle).trim(),
        episodes,
      }
    }
  }

  return { isMultiPart: false, isCollection: false, collectionTitle: '', episodes: [] }
}

export function selectStreamsFromPlayurl(
  playurlData: Record<string, unknown>,
  durlData: Record<string, unknown> | null,
  targetQn: number,
): SelectedStreams {
  const dash = (playurlData.dash as Record<string, unknown>) || {}
  const dashVideos = ((dash.video as Record<string, unknown>[]) || []).filter(Boolean)
  const dashAudios = ((dash.audio as Record<string, unknown>[]) || []).filter(Boolean)

  // Try exact requested qn in DASH first, else highest available DASH <= targetQn, else best DASH
  let videoStream = pickBestDashStream(dashVideos, targetQn)
  if (!videoStream && dashVideos.length) {
    const qns = Array.from(new Set(dashVideos.map(v => Number(v.id || 0)).filter(n => n > 0))).sort((a, b) => b - a)
    const fallbackQn = qns.find(q => q <= targetQn) ?? qns[0]
    if (fallbackQn) videoStream = pickBestDashStream(dashVideos, fallbackQn)
  }

  if (videoStream) {
    const vUrl = String(videoStream.baseUrl || videoStream.base_url || '')
    const bestAudio = pickBestDashAudio(dashAudios)
    const aUrl = bestAudio ? String(bestAudio.baseUrl || bestAudio.base_url || '') : ''
    const actualQn = Number(videoStream.id || targetQn)
    const meta = BILIBILI_QUALITIES[actualQn]
    if (vUrl) {
      return {
        videoUrl: vUrl,
        audioUrl: aUrl,
        hasAudio: Boolean(aUrl),
        actualQn,
        qualityLabel: meta?.label || `${actualQn}P`,
      }
    }
  }

  const durlSrc = durlData || playurlData
  const durlList = ((durlSrc.durl as Record<string, unknown>[]) || []).filter(Boolean)
  if (durlList.length) {
    const dUrl = String(durlList[0].url || '')
    const actualQn = Number(durlSrc.quality || targetQn)
    const meta = BILIBILI_QUALITIES[actualQn]
    if (dUrl) {
      return {
        videoUrl: dUrl,
        audioUrl: '',
        hasAudio: true,
        actualQn,
        qualityLabel: meta?.label || `${actualQn}P`,
      }
    }
  }

  throw new Error('未在 B 站接口中找到可下载的视频流地址')
}

export function parseBilibiliSubtitleJsonToCues(payload: Record<string, unknown>): SubtitleCue[] {
  const body = (payload.body as Record<string, unknown>[]) || []
  const cues: SubtitleCue[] = []
  for (const item of body) {
    if (!item || typeof item !== 'object') continue
    const start = Number(item.from ?? 0)
    const end = Number(item.to ?? start)
    const text = String(item.content || '').trim()
    if (!text) continue
    cues.push({
      start: Number.isFinite(start) ? Math.max(0, start) : 0,
      end: Number.isFinite(end) ? Math.max(start + 0.1, end) : start + 1,
      text,
    })
  }
  return cues
}

function formatVttTimestamp(sec: number): string {
  const safe = Math.max(0, sec)
  const totalMs = Math.round(safe * 1000)
  const ms = totalMs % 1000
  const totalSec = Math.floor(totalMs / 1000)
  const s = totalSec % 60
  const m = Math.floor(totalSec / 60) % 60
  const h = Math.floor(totalSec / 3600)
  const p2 = (n: number) => String(n).padStart(2, '0')
  const p3 = (n: number) => String(n).padStart(3, '0')
  return `${p2(h)}:${p2(m)}:${p2(s)}.${p3(ms)}`
}

export function cuesToWebVtt(cues: SubtitleCue[]): string {
  const lines = ['WEBVTT', '']
  for (const cue of cues) {
    lines.push(`${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}`)
    lines.push(cue.text.replace(/\r?\n/g, ' '))
    lines.push('')
  }
  return lines.join('\n')
}

async function fetchJson(
  scraper: WebScraperBridge,
  url: string,
  referer = 'https://www.bilibili.com/',
  taskId?: string,
): Promise<Record<string, unknown>> {
  const res = await scraper.httpGet({
    url,
    referer,
    headers: { Accept: 'application/json, text/plain, */*' },
    timeoutMs: 15000,
    maxBytes: 4 * 1024 * 1024,
    taskId,
  })
  if (res.status >= 400) {
    throw new Error(`接口请求失败 (HTTP ${res.status})`)
  }
  return JSON.parse(res.body || '{}') as Record<string, unknown>
}

export async function checkBilibiliAuth(
  scraper: WebScraperBridge,
  taskId?: string,
): Promise<{ loggedIn: boolean; isVip: boolean; username: string }> {
  try {
    const cookieRes = await scraper.getCookies({ url: 'https://www.bilibili.com/' })
    if (!cookieRes.cookies?.SESSDATA) {
      return { loggedIn: false, isVip: false, username: '' }
    }
    const payload = await fetchJson(scraper, 'https://api.bilibili.com/x/web-interface/nav', 'https://www.bilibili.com/', taskId)
    const data = (payload.data as Record<string, unknown>) || {}
    const loggedIn = Boolean(data.isLogin)
    const vipStatus = Number(data.vipStatus || 0)
    const username = String(data.uname || '')
    return { loggedIn, isVip: Boolean(loggedIn && vipStatus === 1), username }
  } catch {
    return { loggedIn: false, isVip: false, username: '' }
  }
}

export async function fetchBilibiliView(
  scraper: WebScraperBridge,
  bvid: string | null,
  aid: number | null,
  taskId?: string,
): Promise<Record<string, unknown>> {
  const param = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${aid}`
  const payload = await fetchJson(
    scraper,
    `https://api.bilibili.com/x/web-interface/view?${param}`,
    'https://www.bilibili.com/',
    taskId,
  )
  if (Number(payload.code || 0) !== 0 || !payload.data || typeof payload.data !== 'object') {
    throw new Error(String(payload.message || '无法获取 B 站视频信息'))
  }
  return payload.data as Record<string, unknown>
}

export async function fetchBilibiliPlayurl(
  scraper: WebScraperBridge,
  params: {
    bvid: string | null
    aid: number | null
    cid: number
    qn?: number
    fnval?: number
    referer?: string
    loggedIn?: boolean
    taskId?: string
  },
): Promise<Record<string, unknown>> {
  const fnval = params.fnval ?? 4048
  const qs = new URLSearchParams({
    cid: String(params.cid),
    qn: String(params.qn ?? 127),
    fnval: String(fnval),
    fnver: '0',
    fourk: '1',
    platform: fnval === 1 && !params.loggedIn ? 'html5' : 'pc',
  })
  if (params.bvid) qs.set('bvid', params.bvid)
  else if (params.aid) qs.set('avid', String(params.aid))

  const payload = await fetchJson(
    scraper,
    `https://api.bilibili.com/x/player/playurl?${qs.toString()}`,
    params.referer || 'https://www.bilibili.com/',
    params.taskId,
  )
  if (Number(payload.code || 0) !== 0 || !payload.data || typeof payload.data !== 'object') {
    throw new Error(String(payload.message || '无法获取 B 站播放流信息'))
  }
  return payload.data as Record<string, unknown>
}

export async function fetchBilibiliSubtitles(
  scraper: WebScraperBridge,
  params: { bvid: string | null; aid: number | null; cid: number; referer?: string; taskId?: string },
): Promise<BiliSubtitleTrack[]> {
  if (!params.cid) return []
  const qs = new URLSearchParams({ cid: String(params.cid) })
  if (params.bvid) qs.set('bvid', params.bvid)
  else if (params.aid) qs.set('aid', String(params.aid))

  let data: Record<string, unknown> | null = null
  for (const endpoint of [
    `https://api.bilibili.com/x/player/wbi/v2?${qs.toString()}`,
    `https://api.bilibili.com/x/player/v2?${qs.toString()}`,
  ]) {
    try {
      const resp = await fetchJson(scraper, endpoint, params.referer || 'https://www.bilibili.com/', params.taskId)
      if (Number(resp.code || 0) === 0 && resp.data && typeof resp.data === 'object') {
        data = resp.data as Record<string, unknown>
        break
      }
    } catch {
      continue
    }
  }
  if (!data) return []
  const subBlock = data.subtitle as Record<string, unknown> | undefined
  const rawSubs = ((subBlock?.subtitles as Record<string, unknown>[]) || []).filter(Boolean)
  if (!rawSubs.length) return []

  const langPriority = (item: Record<string, unknown>): [number, string] => {
    const lan = String(item.lan || '').toLowerCase()
    if (['zh-cn', 'zh-hans', 'zh'].includes(lan)) return [0, lan]
    if (lan.startsWith('ai-zh')) return [1, lan]
    if (lan.startsWith('zh')) return [2, lan]
    if (['en-us', 'en'].includes(lan)) return [3, lan]
    if (lan.startsWith('ai-en')) return [4, lan]
    return [5, lan]
  }
  rawSubs.sort((a, b) => {
    const [pa, la] = langPriority(a)
    const [pb, lb] = langPriority(b)
    return pa !== pb ? pa - pb : la.localeCompare(lb)
  })

  const tracks: BiliSubtitleTrack[] = []
  for (const item of rawSubs.slice(0, 2)) {
    let subUrl = String(item.subtitle_url || '').trim()
    if (!subUrl) continue
    if (subUrl.startsWith('//')) subUrl = `https:${subUrl}`
    else if (subUrl.startsWith('http://')) subUrl = `https://${subUrl.slice('http://'.length)}`
    try {
      const subJson = await fetchJson(scraper, subUrl, params.referer || 'https://www.bilibili.com/', params.taskId)
      const cues = parseBilibiliSubtitleJsonToCues(subJson)
      if (!cues.length) continue
      const lan = String(item.lan || 'zh').trim() || 'zh'
      const srclang = lan.toLowerCase().includes('zh')
        ? 'zh'
        : lan.toLowerCase().includes('en')
          ? 'en'
          : lan.split('-')[0]
      const label = String(item.lan_doc || lan).trim() || '字幕'
      tracks.push({
        url: subUrl,
        srclang,
        label,
        vtt: cuesToWebVtt(cues),
        cues,
      })
    } catch {
      continue
    }
  }
  return tracks
}

export async function probeBilibiliVideo(
  url: string,
  scraper: WebScraperBridge,
  taskId?: string,
): Promise<VideoProbeResult & { bvid?: string; aid?: number; cid?: number; page?: number }> {
  const { bvid, aid, page } = parseBilibiliUrl(url)
  if (!bvid && !aid) {
    throw new Error('不是有效的 B 站视频链接')
  }
  const view = await fetchBilibiliView(scraper, bvid, aid, taskId)
  const resolvedBvid = String(view.bvid || bvid || '')
  const pages = ((view.pages as Record<string, unknown>[]) || []).filter(Boolean)
  const part = page >= 1 && page <= pages.length ? pages[page - 1] : pages[0] || {}
  const cid = Number(part.cid || view.cid || 0)
  if (!cid) {
    throw new Error('无法识别 B 站视频分 P 信息')
  }
  const duration = Number(part.duration || view.duration || 0)
  const referer = resolvedBvid ? `https://www.bilibili.com/video/${resolvedBvid}/` : url
  const { loggedIn, isVip, username } = await checkBilibiliAuth(scraper, taskId)

  const dashData = await fetchBilibiliPlayurl(scraper, {
    bvid: resolvedBvid || null,
    aid,
    cid,
    qn: 127,
    fnval: 4048,
    referer,
    loggedIn,
    taskId,
  })
  let durlData: Record<string, unknown> | null = null
  try {
    durlData = await fetchBilibiliPlayurl(scraper, {
      bvid: resolvedBvid || null,
      aid,
      cid,
      qn: loggedIn ? 80 : 32,
      fnval: 1,
      referer,
      loggedIn,
      taskId,
    })
  } catch {
    durlData = null
  }

  const classified = classifyBilibiliQualities(dashData, {
    durationSec: duration,
    loggedIn,
    isVip,
    durlData,
    muxerAvailable: true,
  })

  let title = String(view.title || resolvedBvid || 'B站视频').trim()
  if (pages.length > 1 && part.part) {
    title = `${title} - P${page} ${String(part.part)}`
  }
  let poster = String(view.pic || '')
  if (poster.startsWith('http://')) poster = `https://${poster.slice('http://'.length)}`

  const episodeInfo = extractBilibiliEpisodes(view, { currentBvid: resolvedBvid, currentPage: page })

  return {
    supported: true,
    platform: 'bilibili',
    url: referer,
    bvid: resolvedBvid,
    aid: Number(view.aid || aid || 0) || undefined,
    cid,
    page,
    title,
    description: String(view.desc || '').trim(),
    author: String(((view.owner as Record<string, unknown>) || {}).name || ''),
    duration,
    durationText: formatDuration(duration),
    poster,
    loggedIn,
    isVip,
    username,
    ffmpegAvailable: true, // Native MediaMuxer provides full lossless DASH muxing
    ...episodeInfo,
    ...classified,
  }
}

export async function probeHtml5Video(
  url: string,
  scraper: WebScraperBridge,
  taskId?: string,
): Promise<VideoProbeResult> {
  if (isDirectVideoUrl(url)) {
    const parsed = new URL(url)
    const name = decodeURIComponent(parsed.pathname.split('/').pop() || '在线视频')
    const ext = (name.split('.').pop() || 'MP4').toUpperCase()
    return {
      supported: true,
      platform: 'html5',
      url,
      title: name,
      description: '',
      author: '',
      duration: 0,
      durationText: '',
      poster: '',
      loggedIn: false,
      isVip: false,
      username: '',
      ffmpegAvailable: true,
      maxAvailableQn: 1,
      maxLoginUnlockableQn: 1,
      recommendedQn: 1,
      qualities: [
        {
          qn: 1,
          label: `原始视频 (${ext})`,
          shortLabel: ext,
          width: 0,
          height: 0,
          fps: null,
          codec: ext,
          estimatedBytes: null,
          estimatedSizeText: '',
          access: 'available',
          accessLabel: ACCESS_LABELS.available,
          hasAudio: true,
          recommended: true,
          src: url,
        },
      ],
    }
  }

  const res = await scraper.httpGet({
    url,
    timeoutMs: 15000,
    maxBytes: 4 * 1024 * 1024,
    taskId,
  })
  const html = res.body || ''
  if (!html || !/<video\b/i.test(html)) {
    return { supported: false, platform: 'unknown', url, qualities: [] }
  }

  const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : url
  const qualities: VideoQualityOption[] = []
  const seen = new Set<string>()
  let poster = ''

  const videoBlockRe = /<video\b([^>]*)>([\s\S]*?)<\/video>/gi
  let vm: RegExpExecArray | null
  let idx = 0
  while ((vm = videoBlockRe.exec(html)) !== null) {
    idx++
    const attrs = vm[1] || ''
    const inner = vm[2] || ''
    const posterM = attrs.match(/\bposter\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
    if (!poster && posterM) {
      try {
        poster = new URL(posterM[1] || posterM[2], url).toString()
      } catch {
        /* ignore */
      }
    }
    const sources: Array<{ src: string; type: string }> = []
    const srcM = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
    if (srcM) sources.push({ src: srcM[1] || srcM[2], type: '' })
    const sourceRe = /<source\b([^>]*)\/?>/gi
    let sm: RegExpExecArray | null
    while ((sm = sourceRe.exec(inner)) !== null) {
      const sSrc = sm[1].match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const sType = sm[1].match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (sSrc) sources.push({ src: sSrc[1] || sSrc[2], type: sType ? sType[1] || sType[2] : '' })
    }
    for (const s of sources) {
      let resolved = ''
      try {
        resolved = new URL(s.src, url).toString()
      } catch {
        continue
      }
      if (!resolved || seen.has(resolved)) continue
      seen.add(resolved)
      const ext = (resolved.split('?')[0].split('.').pop() || s.type.split('/').pop() || 'MP4').toUpperCase().slice(0, 8)
      const qn = qualities.length + 1
      qualities.push({
        qn,
        label: idx > 1 ? `页面视频 #${idx} (${ext})` : `页面视频 (${ext})`,
        shortLabel: ext,
        width: 0,
        height: 0,
        fps: null,
        codec: ext,
        estimatedBytes: null,
        estimatedSizeText: '',
        access: 'available',
        accessLabel: ACCESS_LABELS.available,
        hasAudio: true,
        recommended: qn === 1,
        src: resolved,
      })
    }
  }

  if (!qualities.length) {
    return { supported: false, platform: 'unknown', url, qualities: [] }
  }
  return {
    supported: true,
    platform: 'html5',
    url,
    title,
    description: '',
    author: '',
    duration: 0,
    durationText: '',
    poster,
    loggedIn: false,
    isVip: false,
    username: '',
    ffmpegAvailable: true,
    maxAvailableQn: 1,
    maxLoginUnlockableQn: 1,
    recommendedQn: 1,
    qualities,
  }
}

export async function probeVideoUrl(
  url: string,
  scraper: WebScraperBridge,
  taskId?: string,
): Promise<VideoProbeResult> {
  const clean = (url || '').trim()
  if (!/^https?:\/\//i.test(clean)) {
    throw new Error('请输入有效的 http(s) 视频链接')
  }
  if (isBilibiliVideoUrl(clean)) {
    return probeBilibiliVideo(clean, scraper, taskId)
  }
  return probeHtml5Video(clean, scraper, taskId)
}
