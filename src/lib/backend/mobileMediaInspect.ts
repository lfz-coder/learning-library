import type {
  DetectedMediaCandidate,
  HostedMediaAsset,
  MediaInspectResult,
  VideoProbeResult,
  VideoQualityOption,
} from '../../types/library'
import {
  formatDuration,
  isBilibiliVideoUrl,
  isDirectVideoUrl,
  probeBilibiliVideo,
} from './mobileVideoImport'
import { parseVttClient, type SubtitleCue } from '../subtitles'
import type { FileStore, SqlExecutor } from './types'
import type { PublicPlatformInspectResult, WebScraperBridge } from './webScraper'

const DIRECT_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif'])
const DIRECT_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac'])
const DIRECT_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.ogv', '.m4v'])
const HLS_EXTS = new Set(['.m3u8'])
const DASH_EXTS = new Set(['.mpd'])

const IGNORED_IFRAME_RE =
  /(?:googlesyndication|doubleclick|google-analytics|googletagmanager|adservice|adsense|challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile|disqus\.com|facebook\.com\/plugins|platform\.twitter\.com)/i
const PLAYER_IFRAME_HINT_RE =
  /(?:player|video|embed|vod|stream|play|dplayer|artplayer|jwplayer|vimeo|youtube|youtu\.be|bilibili|dailymotion)/i
const PLAYER_SCRIPT_HINT_RE =
  /(?:video\.js|video-js|dplayer|artplayer|plyr(?:\.min)?\.js|jwplayer|hls(?:\.min)?\.js|dash\.all|flv(?:\.min)?\.js|xgplayer|ckplayer|shaka-player)/i
const HLS_ENCRYPTED_KEY_RE = /#EXT-X-(?:SESSION-)?KEY:[^\r\n]*METHOD=(?!NONE\b)[A-Z0-9-]+/i
const DASH_ENCRYPTED_RE =
  /<(?:[a-zA-Z0-9_-]+:)?ContentProtection\b|cenc:default_KID|urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95|urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2/i
const AD_OR_TRACKER_URL_RE =
  /(?:\/ads?\/|\/advert|\/preroll|\/midroll|\/postroll|\/promo|\/teaser|\/sponsor|doubleclick|googlesyndication|adservice|tracker|beacon|[?&](?:ad|ads|ad_id|preroll)=)/i
const MAX_IFRAME_DEPTH = 2
const MAX_IFRAME_FETCHES = 6

export const PROTECTED_MEDIA_REASON =
  '该视频受站点保护，暂无法离线保存；将按网页导入并保留原视频外链卡片'

export type PublicPlatformKey = 'youtube' | 'soundcloud' | 'bandcamp' | 'peertube' | 'mediaccc'

const PUBLIC_PLATFORM_LABELS: Record<PublicPlatformKey, string> = {
  youtube: 'YouTube',
  soundcloud: 'SoundCloud',
  bandcamp: 'Bandcamp',
  peertube: 'PeerTube',
  mediaccc: 'media.ccc.de',
}

export function detectPublicPlatform(rawUrl: string): PublicPlatformKey | null {
  try {
    const parsed = new URL((rawUrl || '').trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const host = parsed.hostname.toLowerCase()
    const path = (parsed.pathname || '').toLowerCase()
    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      return 'youtube'
    }
    if (host === 'soundcloud.com' || host.endsWith('.soundcloud.com')) {
      return 'soundcloud'
    }
    if (host === 'bandcamp.com' || host.endsWith('.bandcamp.com')) {
      return 'bandcamp'
    }
    if (host === 'media.ccc.de') {
      return 'mediaccc'
    }
    if (path.startsWith('/videos/watch/') || path.startsWith('/w/')) {
      return 'peertube'
    }
    return null
  } catch {
    return null
  }
}

export function isPublicPlatformMediaUrl(rawUrl: string): boolean {
  return detectPublicPlatform(rawUrl) !== null
}

function formatVttTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const totalMs = Math.round(safe * 1000)
  const ms = totalMs % 1000
  const totalSec = Math.floor(totalMs / 1000)
  const s = totalSec % 60
  const m = Math.floor(totalSec / 60) % 60
  const h = Math.floor(totalSec / 3600)
  const p2 = (n: number) => String(n).padStart(2, '0')
  return `${p2(h)}:${p2(m)}:${p2(s)}.${String(ms).padStart(3, '0')}`
}

function parseTtmlTimestamp(raw: string): number | null {
  const s = (raw || '').trim()
  if (!s) return null
  if (/^\d+(?:\.\d+)?s$/i.test(s)) return parseFloat(s.slice(0, -1))
  const m = s.match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/)
  if (!m) return null
  const h = m[1] ? Number(m[1]) : 0
  const min = Number(m[2])
  const sec = Number(m[3])
  const ms = Number((m[4] || '0').padEnd(3, '0').slice(0, 3))
  return h * 3600 + min * 60 + sec + ms / 1000
}

/**
 * Convert raw VTT, SRT, or basic TTML subtitle text into normalized WEBVTT + parsed cues.
 */
export function normalizeSubtitleTextToVtt(rawText: string): { vtt: string; cues: SubtitleCue[] } | null {
  const text = (rawText || '').replace(/^\uFEFF/, '').trim()
  if (!text) return null

  let cues: SubtitleCue[] = []
  if (/<tt\b|<p\b[^>]*\bbegin=/i.test(text)) {
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi
    let m: RegExpExecArray | null
    while ((m = pRe.exec(text)) !== null) {
      const attrs = m[1] || ''
      const beginM = attrs.match(/\bbegin\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const endM = attrs.match(/\bend\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const start = parseTtmlTimestamp(beginM?.[1] || beginM?.[2] || '')
      const end = parseTtmlTimestamp(endM?.[1] || endM?.[2] || '')
      const body = (m[2] || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim()
      if (start !== null && body) {
        cues.push({ start, end: end !== null && end > start ? end : start + 2, text: body })
      }
    }
  } else {
    cues = parseVttClient(text)
  }

  if (!cues.length) return null
  const lines = ['WEBVTT', '']
  for (const cue of cues) {
    lines.push(`${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}`)
    lines.push(cue.text)
    lines.push('')
  }
  return { vtt: lines.join('\n'), cues }
}

function buildNewPipeInspectResult(
  requestedUrl: string,
  np: PublicPlatformInspectResult,
): MediaInspectResult | null {
  const platKey = (np.platform || detectPublicPlatform(requestedUrl) || 'youtube') as PublicPlatformKey
  const platLabel = PUBLIC_PLATFORM_LABELS[platKey] || platKey
  const finalUrl = np.url || requestedUrl
  const title = (np.title || '').trim() || requestedUrl
  const subtitles = (np.subtitles ?? []).filter(s => Boolean(s?.url))

  if (np.protectedMedia) {
    return {
      url: requestedUrl,
      finalUrl,
      kind: 'article',
      title,
      platform: platKey,
      mime: 'text/html',
      candidates: [],
      videoProbe: null,
      subtitles: [],
      canHostLocally: false,
      protectedMedia: true,
      embedUrl: requestedUrl,
      reason: np.reason || PROTECTED_MEDIA_REASON,
    }
  }

  if (!np.supported) {
    return null
  }

  if (np.mediaType === 'audio') {
    const audioStreams = (np.audioStreams ?? []).filter(a => Boolean(a?.url))
    if (!audioStreams.length) return null
    const candidates: DetectedMediaCandidate[] = audioStreams.map((a, idx) => ({
      kind: 'audio',
      url: a.url,
      mime: a.hls ? 'audio/mp4' : a.mime || 'audio/mp4',
      ext: a.hls ? '.m4a' : a.ext || '.m4a',
      label: a.label || `${platLabel} 音频 #${idx + 1}`,
      streamType: a.hls ? 'hls' : 'newpipe',
      referer: finalUrl,
      qn: a.bitrate || idx + 1,
      formatId: [platKey, a.hls ? 'hls' : 'direct', a.ext, a.bitrate || 0, idx].join(':'),
      sourceHint: platLabel,
      confidence: 96,
    }))
    return {
      url: requestedUrl,
      finalUrl,
      kind: 'audio',
      title,
      platform: platKey,
      mime: candidates[0].mime || 'audio/mp4',
      candidates,
      videoProbe: null,
      subtitles,
      canHostLocally: true,
      reason: np.reason || `已通过 ${platLabel} 识别到 ${candidates.length} 条公开音频流`,
    }
  }

  const videoStreams = (np.videoStreams ?? []).filter(v => Boolean(v?.url))
  if (!videoStreams.length) return null

  const usedQns = new Set<number>()
  const qualities: VideoQualityOption[] = []
  const candidates: DetectedMediaCandidate[] = []

  videoStreams.forEach((v, idx) => {
    let qn = v.height && v.height > 0 ? v.height : (idx + 1)
    while (usedQns.has(qn)) qn++
    usedQns.add(qn)
    const ext = (v.ext || '.mp4').startsWith('.') ? v.ext : `.${v.ext}`
    const extTag = ext.replace(/^\./, '').toUpperCase()
    const shortLabel = v.shortLabel || (v.height ? `${v.height}P` : extTag)
    const label = v.label || (v.height ? `${v.height}P (${extTag})` : `默认画质 (${extTag})`)
    const hasAudio = Boolean(v.hasAudio || !v.videoOnly || v.audioUrl)
    qualities.push({
      qn,
      label,
      shortLabel,
      width: v.width || 0,
      height: v.height || 0,
      fps: v.fps && v.fps > 0 ? v.fps : null,
      codec: v.codec || extTag,
      estimatedBytes: null,
      estimatedSizeText: '',
      access: 'available',
      accessLabel: '可直接获取',
      hasAudio,
      recommended: idx === 0,
      src: v.url,
    })
    candidates.push({
      kind: 'video',
      url: v.url,
      audioUrl: v.videoOnly && v.audioUrl ? v.audioUrl : undefined,
      mime: v.mime || 'video/mp4',
      ext,
      label,
      streamType: 'newpipe',
      referer: finalUrl,
      qn,
      sourceHint: platLabel,
      confidence: 96,
    })
  })

  const duration = Math.max(0, Number(np.duration || 0))
  const recQn = qualities[0]?.qn ?? 0
  const probe: VideoProbeResult = {
    supported: true,
    platform: platKey,
    url: finalUrl,
    title,
    description: np.description || '',
    author: np.author || '',
    duration,
    durationText: formatDuration(duration),
    poster: np.poster || '',
    loggedIn: false,
    isVip: false,
    username: '',
    ffmpegAvailable: true,
    maxAvailableQn: recQn,
    maxLoginUnlockableQn: recQn,
    recommendedQn: recQn,
    qualities,
  }

  return {
    url: requestedUrl,
    finalUrl,
    kind: 'video',
    title,
    platform: platKey,
    mime: candidates[0].mime || 'video/mp4',
    candidates,
    videoProbe: probe,
    subtitles,
    canHostLocally: true,
    reason: np.reason || `已通过 ${platLabel} 识别到 ${qualities.length} 个可用清晰度`,
  }
}

function isLoopbackHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

function isSafeIframeUrl(targetUrl: string, allowLoopback: boolean): boolean {
  let parsed: URL
  try {
    parsed = new URL(targetUrl.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (IGNORED_IFRAME_RE.test(targetUrl)) return false
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (isLoopbackHost(host)) return allowLoopback
  if (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return false
  }
  return true
}

function parseIntDim(raw: string): number {
  const m = (raw || '').match(/^\s*(\d+)/)
  return m ? Number(m[1]) : 0
}

export function detectPageMediaSignals(
  sourceHtml: string,
  baseUrl: string,
): { hasSignal: boolean; iframes: Array<{ url: string; title: string; isPlayer: boolean }> } {
  let hasSignal = PLAYER_SCRIPT_HINT_RE.test(sourceHtml || '')
  const iframes: Array<{ url: string; title: string; isPlayer: boolean }> = []
  const seen = new Set<string>()
  const iframeRe = /<iframe\b([^>]*)>/gi
  let m: RegExpExecArray | null
  while ((m = iframeRe.exec(sourceHtml || '')) !== null) {
    const attrs = m[1] || ''
    const style = (attrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.[1] ?? '').toLowerCase().replace(/\s+/g, '')
    if (style.includes('display:none') || style.includes('visibility:hidden')) continue
    const srcM = attrs.match(/\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
    const rawSrc = (srcM?.[1] || srcM?.[2] || '').trim()
    if (!rawSrc || /^(?:about:|javascript:|data:)/i.test(rawSrc)) continue
    let absUrl = ''
    try {
      absUrl = new URL(rawSrc, baseUrl).toString()
    } catch {
      continue
    }
    if (!absUrl || seen.has(absUrl) || IGNORED_IFRAME_RE.test(absUrl)) continue
    seen.add(absUrl)
    const width = parseIntDim(attrs.match(/\bwidth\s*=\s*(?:"([^"]*)"|'([^']*)'|(\d+))/i)?.[1] || '')
    const height = parseIntDim(attrs.match(/\bheight\s*=\s*(?:"([^"]*)"|'([^']*)'|(\d+))/i)?.[1] || '')
    const allowFs = /\ballowfullscreen\b/i.test(attrs) || /\bfullscreen\b/i.test(attrs)
    const titleM = attrs.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    const title = (titleM?.[1] || titleM?.[2] || '').trim()
    const isPlayer = allowFs || (width >= 300 && height >= 150) || PLAYER_IFRAME_HINT_RE.test(`${absUrl} ${attrs}`)
    iframes.push({ url: absUrl, title, isPlayer })
    if (isPlayer) hasSignal = true
  }
  return { hasSignal, iframes }
}

export async function preflightMobileMediaCandidate(
  cand: DetectedMediaCandidate,
  scraper: WebScraperBridge,
  taskId?: string,
): Promise<{ ok: boolean; reason: string }> {
  const url = (cand.url || '').trim()
  if (!url) return { ok: false, reason: PROTECTED_MEDIA_REASON }
  if (cand.streamType === 'bilibili') return { ok: true, reason: '' }

  const baseHeaders: Record<string, string> = { ...(cand.headers ?? {}) }
  if (cand.streamType === 'hls') {
    try {
      const res = await scraper.httpGet({
        url,
        referer: cand.referer || url,
        headers: baseHeaders,
        timeoutMs: 8000,
        maxBytes: 256 * 1024,
        taskId,
      })
      if (res.status === 401 || res.status === 403 || res.status === 451) {
        return { ok: false, reason: PROTECTED_MEDIA_REASON }
      }
      if (res.status >= 400) {
        return { ok: false, reason: `视频流暂不可访问（HTTP ${res.status}）` }
      }
      const body = res.body || ''
      const ct = (res.contentType || '').split(';')[0].trim().toLowerCase()
      if ((ct === 'text/html' || ct === 'application/xml' || ct === 'text/xml') && !body.includes('#EXTM3U')) {
        return { ok: false, reason: PROTECTED_MEDIA_REASON }
      }
      if (HLS_ENCRYPTED_KEY_RE.test(body)) {
        return { ok: false, reason: '该视频流已加密（受站点保护），暂无法离线保存' }
      }
      return { ok: true, reason: '' }
    } catch {
      return { ok: false, reason: '视频流连接超时或不可访问' }
    }
  }

  if (cand.streamType === 'dash') {
    try {
      const res = await scraper.httpGet({
        url,
        referer: cand.referer || url,
        headers: baseHeaders,
        timeoutMs: 8000,
        maxBytes: 256 * 1024,
        taskId,
      })
      if (res.status === 401 || res.status === 403 || res.status === 451) {
        return { ok: false, reason: PROTECTED_MEDIA_REASON }
      }
      if (res.status >= 400) {
        return { ok: false, reason: `视频流暂不可访问（HTTP ${res.status}）` }
      }
      const body = res.body || ''
      const ct = (res.contentType || '').split(';')[0].trim().toLowerCase()
      if ((ct === 'text/html' || ct === 'application/xhtml+xml') && !/<(?:[a-zA-Z0-9_-]+:)?MPD\b/i.test(body)) {
        return { ok: false, reason: PROTECTED_MEDIA_REASON }
      }
      if (DASH_ENCRYPTED_RE.test(body)) {
        return { ok: false, reason: '该视频流已加密（受站点保护），暂无法离线保存' }
      }
      return { ok: true, reason: '' }
    } catch {
      return { ok: false, reason: '视频流连接超时或不可访问' }
    }
  }

  for (const method of ['HEAD', 'GET'] as const) {
    try {
      const res = await scraper.httpGet({
        url,
        method,
        referer: cand.referer || url,
        headers: method === 'GET' ? { ...baseHeaders, Range: 'bytes=0-1' } : baseHeaders,
        timeoutMs: 8000,
        maxBytes: 64 * 1024,
        taskId,
      })
      if (method === 'HEAD' && (res.status === 403 || res.status === 405 || res.status === 501)) {
        continue
      }
      if (res.status === 401 || res.status === 403 || res.status === 451) {
        return { ok: false, reason: PROTECTED_MEDIA_REASON }
      }
      if (res.status >= 400) {
        return { ok: false, reason: `视频流暂不可访问（HTTP ${res.status}）` }
      }
      const ct = (res.contentType || '').split(';')[0].trim().toLowerCase()
      if (ct === 'text/html' || ct === 'application/xhtml+xml' || ct === 'application/xml' || ct === 'text/xml') {
        return { ok: false, reason: PROTECTED_MEDIA_REASON }
      }
      if (ct && !cand.mime) {
        cand.mime = ct
      }
      return { ok: true, reason: '' }
    } catch {
      if (method === 'HEAD') continue
      return { ok: false, reason: '视频流连接超时或不可访问' }
    }
  }
  return { ok: false, reason: PROTECTED_MEDIA_REASON }
}

export const ASSET_RULES: Record<string, { kind: 'image' | 'audio' | 'video'; mime: string; maxBytes: number }> = {
  '.png': { kind: 'image', mime: 'image/png', maxBytes: 20 * 1024 * 1024 },
  '.jpg': { kind: 'image', mime: 'image/jpeg', maxBytes: 20 * 1024 * 1024 },
  '.jpeg': { kind: 'image', mime: 'image/jpeg', maxBytes: 20 * 1024 * 1024 },
  '.gif': { kind: 'image', mime: 'image/gif', maxBytes: 20 * 1024 * 1024 },
  '.webp': { kind: 'image', mime: 'image/webp', maxBytes: 20 * 1024 * 1024 },
  '.svg': { kind: 'image', mime: 'image/svg+xml', maxBytes: 20 * 1024 * 1024 },
  '.avif': { kind: 'image', mime: 'image/avif', maxBytes: 20 * 1024 * 1024 },
  '.mp4': { kind: 'video', mime: 'video/mp4', maxBytes: 100 * 1024 * 1024 },
  '.m4v': { kind: 'video', mime: 'video/mp4', maxBytes: 100 * 1024 * 1024 },
  '.webm': { kind: 'video', mime: 'video/webm', maxBytes: 100 * 1024 * 1024 },
  '.mov': { kind: 'video', mime: 'video/quicktime', maxBytes: 100 * 1024 * 1024 },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg', maxBytes: 100 * 1024 * 1024 },
  '.wav': { kind: 'audio', mime: 'audio/wav', maxBytes: 100 * 1024 * 1024 },
  '.ogg': { kind: 'audio', mime: 'audio/ogg', maxBytes: 100 * 1024 * 1024 },
  '.m4a': { kind: 'audio', mime: 'audio/mp4', maxBytes: 100 * 1024 * 1024 },
  '.aac': { kind: 'audio', mime: 'audio/aac', maxBytes: 100 * 1024 * 1024 },
  '.flac': { kind: 'audio', mime: 'audio/flac', maxBytes: 100 * 1024 * 1024 },
}

export const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
}

function getExtFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const path = parsed.pathname
    const dot = path.lastIndexOf('.')
    const slash = path.lastIndexOf('/')
    if (dot > slash && dot >= 0) {
      return path.slice(dot).toLowerCase()
    }
    return ''
  } catch {
    return ''
  }
}

export function isDirectImageUrl(rawUrl: string): boolean {
  return DIRECT_IMAGE_EXTS.has(getExtFromUrl(rawUrl))
}

export function isDirectAudioUrl(rawUrl: string): boolean {
  return DIRECT_AUDIO_EXTS.has(getExtFromUrl(rawUrl))
}

export function isHlsUrl(rawUrl: string): boolean {
  return HLS_EXTS.has(getExtFromUrl(rawUrl))
}

export function isDashUrl(rawUrl: string): boolean {
  return DASH_EXTS.has(getExtFromUrl(rawUrl))
}

export function isGenericDirectMediaUrl(rawUrl: string): boolean {
  return isDirectVideoUrl(rawUrl) || isDirectAudioUrl(rawUrl) || isDirectImageUrl(rawUrl) || isHlsUrl(rawUrl) || isDashUrl(rawUrl)
}

export function normalizeMediaCandidateUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim())
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return (rawUrl || '').trim()
  }
}

type CandidateOrigin = 'direct_url' | 'html5_tag' | 'og_meta' | 'audio_link' | 'iframe' | 'sniffed' | 'regex'

const ORIGIN_SCORES: Record<CandidateOrigin, number> = {
  direct_url: 95,
  html5_tag: 90,
  og_meta: 84,
  audio_link: 80,
  iframe: 76,
  sniffed: 72,
  regex: 64,
}

const ORIGIN_HINTS: Record<CandidateOrigin, string> = {
  direct_url: '直链',
  html5_tag: '页面媒体',
  og_meta: '页面元数据',
  audio_link: '音频链接',
  iframe: '内嵌播放器',
  sniffed: '动态嗅探',
  regex: '脚本解析',
}

export function rankMobileMediaCandidates(
  list: Array<DetectedMediaCandidate & { _origin?: CandidateOrigin }>,
): DetectedMediaCandidate[] {
  const deduped = new Map<string, { cand: DetectedMediaCandidate; isAd: boolean; conf: number; order: number }>()
  list.forEach((raw, idx) => {
    const u = (raw.url || '').trim()
    if (!u) return
    const norm = normalizeMediaCandidateUrl(u)
    const isAd = AD_OR_TRACKER_URL_RE.test(u)
    const origin: CandidateOrigin = raw._origin ?? 'html5_tag'
    let score = ORIGIN_SCORES[origin] ?? 70
    if (raw.streamType === 'direct' || raw.streamType === 'hls' || raw.streamType === 'dash') {
      score += 4
    }
    if (isAd) score -= 55
    const conf = Math.max(5, Math.min(100, score))
    const { _origin: _drop, ...clean } = raw
    const cand: DetectedMediaCandidate = {
      ...clean,
      sourceHint: clean.sourceHint || (isAd ? '疑似片段' : ORIGIN_HINTS[origin]),
      confidence: conf,
    }
    const prev = deduped.get(norm)
    if (!prev || (!isAd && prev.isAd) || (isAd === prev.isAd && conf > prev.conf)) {
      deduped.set(norm, { cand, isAd, conf, order: idx })
    }
  })
  return Array.from(deduped.values())
    .sort((a, b) => {
      if (a.isAd !== b.isAd) return a.isAd ? 1 : -1
      if (a.conf !== b.conf) return b.conf - a.conf
      return a.order - b.order
    })
    .map(entry => entry.cand)
}

function urlFilename(rawUrl: string, fallback = '媒体文件'): string {
  try {
    const parsed = new URL(rawUrl)
    const seg = decodeURIComponent(parsed.pathname.split('/').pop() || '').trim()
    return seg || fallback
  } catch {
    return fallback
  }
}

function guessKindFromMime(mime: string): { kind: 'image' | 'audio' | 'video' | null; streamType: 'direct' | 'hls' | 'dash' } {
  const m = (mime || '').split(';')[0].trim().toLowerCase()
  if (m.startsWith('image/')) return { kind: 'image', streamType: 'direct' }
  if (m.startsWith('audio/')) return { kind: 'audio', streamType: 'direct' }
  if (m === 'application/vnd.apple.mpegurl' || m === 'application/x-mpegurl') {
    return { kind: 'video', streamType: 'hls' }
  }
  if (m === 'application/dash+xml') {
    return { kind: 'video', streamType: 'dash' }
  }
  if (m.startsWith('video/')) return { kind: 'video', streamType: 'direct' }
  return { kind: null, streamType: 'direct' }
}

function buildSimpleVideoProbe(
  url: string,
  title: string,
  candidates: DetectedMediaCandidate[],
  platform = 'html5',
  poster = '',
): VideoProbeResult {
  const qualities: VideoQualityOption[] = candidates.map((c, idx) => {
    const ext = (c.ext || 'MP4').replace(/^\./, '').toUpperCase().slice(0, 8) || 'VIDEO'
    return {
      qn: idx + 1,
      label: c.label || (candidates.length > 1 ? `视频流 #${idx + 1} (${ext})` : `原始视频 (${ext})`),
      shortLabel: ext,
      width: 0,
      height: 0,
      fps: null,
      codec: ext,
      estimatedBytes: null,
      estimatedSizeText: '',
      access: 'available',
      accessLabel: '可直接获取',
      hasAudio: true,
      recommended: idx === 0,
      src: c.url,
    }
  })
  return {
    supported: qualities.length > 0,
    platform: platform === 'bilibili' ? 'bilibili' : platform === 'hls' ? 'hls' : platform === 'dash' ? 'dash' : 'html5',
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
    maxAvailableQn: qualities.length ? 1 : 0,
    maxLoginUnlockableQn: qualities.length ? 1 : 0,
    recommendedQn: qualities.length ? 1 : 0,
    qualities,
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
    return Array.from(new Uint8Array(buf))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
  }
  // Fallback deterministic FNV-1a 64-bit hex for non-secure test contexts
  let h1 = 2166136261
  let h2 = 2166136261
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i]
    h1 = Math.imul(h1, 16777619)
    h2 ^= bytes[bytes.length - 1 - i]
    h2 = Math.imul(h2, 16777619)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export async function inspectMobileMediaUrl(
  rawUrl: string,
  scraper: WebScraperBridge,
  options: { allowBrowserSniff?: boolean; taskId?: string } = {},
): Promise<MediaInspectResult> {
  const cleaned = (rawUrl || '').trim()
  if (!/^https?:\/\//i.test(cleaned)) {
    throw new Error('请输入有效的 http:// 或 https:// 网址')
  }

  // Tier 0: Bilibili enhanced adapter
  if (isBilibiliVideoUrl(cleaned)) {
    const probe = await probeBilibiliVideo(cleaned, scraper, options.taskId)
    return {
      url: cleaned,
      finalUrl: cleaned,
      kind: 'video',
      title: probe.title || cleaned,
      platform: 'bilibili',
      mime: 'video/mp4',
      candidates: [
        {
          kind: 'video',
          url: cleaned,
          mime: 'video/mp4',
          ext: '.mp4',
          label: probe.qualities[0]?.label || 'B 站视频',
          streamType: 'bilibili',
          referer: 'https://www.bilibili.com/',
        },
      ],
      videoProbe: probe,
      canHostLocally: true,
      reason: '已识别为 B 站视频（支持清晰度选择、分集与字幕）',
    }
  }

  // Tier 0.5: Native NewPipeExtractor for public platforms (YouTube, SoundCloud, Bandcamp, PeerTube, media.ccc.de)
  if (isPublicPlatformMediaUrl(cleaned) && typeof scraper.inspectPublicPlatformMedia === 'function') {
    try {
      const npRes = await scraper.inspectPublicPlatformMedia({
        url: cleaned,
        taskId: options.taskId,
      })
      const mapped = buildNewPipeInspectResult(cleaned, npRes)
      if (mapped) {
        return mapped
      }
    } catch {
      // Gracefully fall back to generic inspection
    }
  }

  // Tier 1: Direct extension match
  const ext = getExtFromUrl(cleaned)
  if (DIRECT_IMAGE_EXTS.has(ext)) {
    const name = urlFilename(cleaned, '图片')
    const mime = ASSET_RULES[ext]?.mime || 'image/png'
    return {
      url: cleaned,
      finalUrl: cleaned,
      kind: 'image',
      title: name,
      platform: 'direct',
      mime,
      candidates: [{ kind: 'image', url: cleaned, mime, ext, label: `直链图片 (${ext.slice(1).toUpperCase()})`, streamType: 'direct' }],
      videoProbe: null,
      canHostLocally: true,
      reason: `已识别为图片直链（${ext.slice(1).toUpperCase()}）`,
    }
  }
  if (DIRECT_AUDIO_EXTS.has(ext)) {
    const name = urlFilename(cleaned, '音频')
    const mime = ASSET_RULES[ext]?.mime || 'audio/mpeg'
    return {
      url: cleaned,
      finalUrl: cleaned,
      kind: 'audio',
      title: name,
      platform: 'direct',
      mime,
      candidates: [{ kind: 'audio', url: cleaned, mime, ext, label: `直链音频 (${ext.slice(1).toUpperCase()})`, streamType: 'direct' }],
      videoProbe: null,
      canHostLocally: true,
      reason: `已识别为音频直链（${ext.slice(1).toUpperCase()}）`,
    }
  }
  if (DIRECT_VIDEO_EXTS.has(ext) || HLS_EXTS.has(ext) || DASH_EXTS.has(ext)) {
    const isHls = HLS_EXTS.has(ext)
    const isDash = DASH_EXTS.has(ext)
    const streamType: 'hls' | 'dash' | 'direct' = isHls ? 'hls' : isDash ? 'dash' : 'direct'
    const name = urlFilename(cleaned, '在线视频')
    const mime = isHls
      ? 'application/vnd.apple.mpegurl'
      : isDash
        ? 'application/dash+xml'
        : (ASSET_RULES[ext]?.mime || 'video/mp4')
    const cand: DetectedMediaCandidate = {
      kind: 'video',
      url: cleaned,
      mime,
      ext,
      label: isHls ? 'HLS 视频流 (M3U8)' : isDash ? 'DASH 视频流 (MPD)' : `直链视频 (${ext.slice(1).toUpperCase()})`,
      streamType,
      sourceHint: '直链',
      confidence: 98,
    }
    if (isHls || isDash) {
      const check = await preflightMobileMediaCandidate(cand, scraper, options.taskId)
      if (!check.ok) {
        return {
          url: cleaned,
          finalUrl: cleaned,
          kind: 'article',
          title: name,
          platform: 'web',
          mime,
          candidates: [],
          videoProbe: null,
          canHostLocally: false,
          protectedMedia: true,
          embedUrl: cleaned,
          reason: check.reason || PROTECTED_MEDIA_REASON,
        }
      }
    }
    return {
      url: cleaned,
      finalUrl: cleaned,
      kind: 'video',
      title: name,
      platform: streamType,
      mime,
      candidates: [cand],
      videoProbe: buildSimpleVideoProbe(cleaned, name, [cand], streamType),
      canHostLocally: true,
      reason: isHls ? '已识别为 HLS 视频流（.m3u8）' : isDash ? '已识别为 DASH 视频流（.mpd）' : `已识别为视频直链（${ext.slice(1).toUpperCase()}）`,
    }
  }

  // Tier 2: HTTP GET inspect (Content-Type or static HTML)
  let html = ''
  let finalUrl = cleaned
  let contentType = ''
  try {
    const res = await scraper.httpGet({
      url: cleaned,
      timeoutMs: 15000,
      maxBytes: 4 * 1024 * 1024,
      taskId: options.taskId,
    })
    finalUrl = res.finalUrl || cleaned
    contentType = (res.contentType || '').split(';')[0].trim().toLowerCase()
    const guessed = guessKindFromMime(contentType)
    if (guessed.kind) {
      if ((guessed.streamType === 'hls' && HLS_ENCRYPTED_KEY_RE.test(res.body || '')) ||
          (guessed.streamType === 'dash' && DASH_ENCRYPTED_RE.test(res.body || ''))) {
        return {
          url: cleaned, finalUrl, kind: 'article', title: urlFilename(finalUrl, '媒体文件'),
          platform: 'web', mime: contentType, candidates: [], videoProbe: null,
          canHostLocally: false, protectedMedia: true, embedUrl: cleaned, reason: PROTECTED_MEDIA_REASON,
        }
      }
      const rExt = MIME_TO_EXT[contentType] || (guessed.streamType === 'dash' ? '.mpd' : guessed.streamType === 'hls' ? '.m3u8' : guessed.kind === 'image' ? '.png' : guessed.kind === 'audio' ? '.mp3' : '.mp4')
      const name = urlFilename(finalUrl, '媒体文件')
      const cand: DetectedMediaCandidate = {
        kind: guessed.kind,
        url: finalUrl,
        mime: contentType,
        ext: rExt,
        label: `直链${guessed.kind === 'image' ? '图片' : guessed.kind === 'audio' ? '音频' : '视频'}`,
        streamType: guessed.streamType,
      }
      return {
        url: cleaned,
        finalUrl,
        kind: guessed.kind,
        title: name,
        platform: guessed.streamType,
        mime: contentType,
        candidates: [cand],
        videoProbe: guessed.kind === 'video' ? buildSimpleVideoProbe(finalUrl, name, [cand], guessed.streamType) : null,
        canHostLocally: true,
        reason: `通过 Content-Type (${contentType}) 识别`,
      }
    }
    html = res.body || ''
  } catch {
    html = ''
  }

  const videoCands: Array<DetectedMediaCandidate & { _origin?: CandidateOrigin }> = []
  const audioCands: Array<DetectedMediaCandidate & { _origin?: CandidateOrigin }> = []
  const seen = new Set<string>()
  let poster = ''
  let hasMediaSignals = false
  const playerIframes: Array<{ url: string; title: string; isPlayer: boolean }> = []
  const visitedPages = new Set<string>([finalUrl])
  let iframeFetches = 0
  let allowLoopbackIframes = false
  try {
    allowLoopbackIframes = isLoopbackHost(new URL(finalUrl).hostname)
  } catch {
    allowLoopbackIframes = false
  }

  const addCand = (
    kind: 'video' | 'audio',
    rawU: string,
    baseU: string,
    mime = '',
    label = '',
    headers?: Record<string, string>,
    origin: CandidateOrigin = 'html5_tag',
  ) => {
    const trimmed = (rawU || '').trim()
    if (!trimmed || /^(?:blob:|data:|javascript:)/i.test(trimmed)) return
    let abs = ''
    try {
      abs = new URL(trimmed, baseU).toString()
    } catch {
      return
    }
    const norm = normalizeMediaCandidateUrl(abs)
    if (!abs || seen.has(norm)) return
    seen.add(norm)
    const st: 'hls' | 'dash' | 'direct' =
      isHlsUrl(abs) || /mpegurl/i.test(mime)
        ? 'hls'
        : isDashUrl(abs) || /dash\+xml/i.test(mime)
          ? 'dash'
          : 'direct'
    const cExt = getExtFromUrl(abs) || (st === 'hls' ? '.m3u8' : st === 'dash' ? '.mpd' : kind === 'video' ? '.mp4' : '.mp3')
    const item: DetectedMediaCandidate & { _origin?: CandidateOrigin } = {
      kind,
      url: abs,
      mime:
        mime ||
        (st === 'hls'
          ? 'application/vnd.apple.mpegurl'
          : st === 'dash'
            ? 'application/dash+xml'
            : kind === 'video'
              ? 'video/mp4'
              : 'audio/mpeg'),
      ext: cExt,
      label: label || `页面${kind === 'video' ? '视频' : '音频'} (${cExt.slice(1).toUpperCase()})`,
      streamType: st,
      referer: baseU,
      _origin: origin,
      ...(headers && Object.keys(headers).length ? { headers } : {}),
    }
    if (kind === 'video') videoCands.push(item)
    else audioCands.push(item)
  }

  const extractStaticMedia = (sourceHtml: string, docUrl: string, depth = 0) => {
    const tagOrigin: CandidateOrigin = depth > 0 ? 'iframe' : 'html5_tag'
    const videoRe = /<video\b([^>]*)>([\s\S]*?)<\/video>/gi
    let m: RegExpExecArray | null
    while ((m = videoRe.exec(sourceHtml)) !== null) {
      const attrs = m[1] || ''
      const inner = m[2] || ''
      const pm = attrs.match(/\bposter\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (!poster && pm) {
        try { poster = new URL(pm[1] || pm[2], docUrl).toString() } catch { /* ignore */ }
      }
      const sm = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (sm) addCand('video', sm[1] || sm[2], docUrl, '', '', undefined, tagOrigin)
      const srcRe = /<source\b([^>]*)\/?>/gi
      let s: RegExpExecArray | null
      while ((s = srcRe.exec(inner)) !== null) {
        const u = s[1].match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        const t = s[1].match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        if (u) addCand('video', u[1] || u[2], docUrl, t ? t[1] || t[2] : '', '', undefined, tagOrigin)
      }
    }
    const audioRe = /<audio\b([^>]*)>([\s\S]*?)<\/audio>/gi
    while ((m = audioRe.exec(sourceHtml)) !== null) {
      const attrs = m[1] || ''
      const inner = m[2] || ''
      const titleM = attrs.match(/\b(?:title|aria-label)\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const aLabel = (titleM?.[1] || titleM?.[2] || '').trim()
      const sm = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (sm) addCand('audio', sm[1] || sm[2], docUrl, '', aLabel, undefined, tagOrigin)
      const srcRe = /<source\b([^>]*)\/?>/gi
      let s: RegExpExecArray | null
      while ((s = srcRe.exec(inner)) !== null) {
        const u = s[1].match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        const t = s[1].match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        if (u) addCand('audio', u[1] || u[2], docUrl, t ? t[1] || t[2] : '', aLabel, undefined, tagOrigin)
      }
    }
    // Podcast / direct public audio links (<a href="...mp3|m4a|ogg|wav">)
    const aLinkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
    while ((m = aLinkRe.exec(sourceHtml)) !== null) {
      const hrefM = (m[1] || '').match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const rawHref = (hrefM?.[1] || hrefM?.[2] || '').trim()
      if (!rawHref) continue
      try {
        const absHref = new URL(rawHref, docUrl).toString()
        if (isDirectAudioUrl(absHref)) {
          const linkText = (m[2] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48)
          addCand('audio', absHref, docUrl, '', linkText, undefined, 'audio_link')
        }
      } catch {
        // ignore invalid href
      }
    }
    const ogVideoRe = /<meta[^>]+property=["']og:video(?::secure_url|:url)?["'][^>]+content=["']([^"']+)["']/gi
    while ((m = ogVideoRe.exec(sourceHtml)) !== null) {
      if (isDirectVideoUrl(m[1]) || isHlsUrl(m[1]) || isDashUrl(m[1])) addCand('video', m[1], docUrl, '', '', undefined, 'og_meta')
    }
    const ogAudioRe = /<meta[^>]+property=["']og:audio(?::secure_url)?["'][^>]+content=["']([^"']+)["']/gi
    while ((m = ogAudioRe.exec(sourceHtml)) !== null) {
      if (isDirectAudioUrl(m[1])) addCand('audio', m[1], docUrl, '', '', undefined, 'og_meta')
    }
    const m3u8Re = /https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi
    while ((m = m3u8Re.exec(sourceHtml)) !== null) {
      addCand('video', m[0], docUrl, 'application/vnd.apple.mpegurl', '页面 HLS 流 (M3U8)', undefined, 'regex')
    }
    const mpdRe = /https?:\/\/[^\s"'<>\\]+\.mpd(?:\?[^\s"'<>\\]*)?/gi
    while ((m = mpdRe.exec(sourceHtml)) !== null) {
      addCand('video', m[0], docUrl, 'application/dash+xml', '页面 DASH 流 (MPD)', undefined, 'regex')
    }
    if (depth > 0) {
      const directMediaRe = /https?:\/\/[^\s"'<>\\]+\.(?:mp4|webm|mov|m4v|mp3|m4a|wav|ogg)(?=[?#"'<>\s\\]|$)/gi
      while ((m = directMediaRe.exec(sourceHtml)) !== null) {
        if (isDirectVideoUrl(m[0])) addCand('video', m[0], docUrl, '', '', undefined, 'iframe')
        else if (isDirectAudioUrl(m[0])) addCand('audio', m[0], docUrl, '', '', undefined, 'iframe')
      }
    }
  }

  const extractRecursive = async (sourceHtml: string, docUrl: string, depth: number) => {
    if (!sourceHtml) return
    extractStaticMedia(sourceHtml, docUrl, depth)
    const { hasSignal, iframes } = detectPageMediaSignals(sourceHtml, docUrl)
    if (hasSignal) hasMediaSignals = true
    if (depth === 0) {
      playerIframes.push(...iframes.filter(i => i.isPlayer))
    }
    if (depth >= MAX_IFRAME_DEPTH) return
    const ordered = [...iframes].sort((a, b) => Number(b.isPlayer) - Number(a.isPlayer))
    for (const info of ordered) {
      if (iframeFetches >= MAX_IFRAME_FETCHES) break
      if (visitedPages.has(info.url) || !isSafeIframeUrl(info.url, allowLoopbackIframes)) continue
      visitedPages.add(info.url)
      iframeFetches++
      try {
        const sub = await scraper.httpGet({
          url: info.url,
          referer: docUrl,
          timeoutMs: 8000,
          maxBytes: 2 * 1024 * 1024,
          taskId: options.taskId,
        })
        if (sub.status < 400 && sub.body) {
          await extractRecursive(sub.body, sub.finalUrl || info.url, depth + 1)
        }
      } catch {
        // Best-effort per iframe
      }
    }
  }

  let title = cleaned
  const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (titleMatch) {
    title = titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || cleaned
  }
  if (html) await extractRecursive(html, finalUrl, 0)

  const plainLen = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length

  let anyProtected = false
  let protectedReason = ''
  const filterReachable = async (list: DetectedMediaCandidate[]): Promise<DetectedMediaCandidate[]> => {
    const out: DetectedMediaCandidate[] = []
    for (const c of list) {
      const check = await preflightMobileMediaCandidate(c, scraper, options.taskId)
      if (check.ok) {
        out.push(c)
      } else {
        anyProtected = true
        if (!protectedReason && check.reason) protectedReason = check.reason
      }
    }
    return out
  }

  let reachableVideos = videoCands.length ? await filterReachable(videoCands) : []
  let reachableAudios = audioCands.length ? await filterReachable(audioCands) : []

  // Tier 3: Hidden muted WebView sniffing fallback when sparse text OR page media signals
  if (!reachableVideos.length && !reachableAudios.length && options.allowBrowserSniff !== false && (plainLen < 300 || hasMediaSignals)) {
    try {
      const rendered = await scraper.renderPage({ url: finalUrl, sniffMode: true, taskId: options.taskId })
      if (rendered.title && title === cleaned) title = rendered.title
      if (rendered.finalUrl) finalUrl = rendered.finalUrl
      const prevVidLen = videoCands.length
      const prevAudLen = audioCands.length
      if (rendered.html) extractStaticMedia(rendered.html, finalUrl, 0)
      for (const sm of rendered.sniffedMedia ?? []) {
        const hdrs: Record<string, string> = {}
        if (sm.userAgent) hdrs['User-Agent'] = sm.userAgent
        addCand(
          sm.kind,
          sm.url,
          sm.referer || finalUrl,
          sm.streamType === 'hls'
            ? 'application/vnd.apple.mpegurl'
            : sm.streamType === 'dash'
              ? 'application/dash+xml'
              : (sm.kind === 'video' ? 'video/mp4' : 'audio/mpeg'),
          `WebView 嗅探${sm.kind === 'video' ? '视频' : '音频'}`,
          hdrs,
          'sniffed',
        )
      }
      if (videoCands.length > prevVidLen) {
        reachableVideos = await filterReachable(videoCands.slice(prevVidLen))
      }
      if (audioCands.length > prevAudLen) {
        reachableAudios = await filterReachable(audioCands.slice(prevAudLen))
      }
    } catch {
      // Ignore WebView sniffing errors; fall back to protected/article
    }
  }

  const allReachable = rankMobileMediaCandidates([...reachableVideos, ...reachableAudios])
  if (allReachable.length) {
    const primary = allReachable[0]
    const primaryKind = primary.kind
    const plat = primary.streamType === 'hls' ? 'hls' : primary.streamType === 'dash' ? 'dash' : 'html5'
    const videoOnly = allReachable.filter(c => c.kind === 'video')
    return {
      url: cleaned,
      finalUrl,
      kind: primaryKind,
      title,
      platform: plat,
      mime: primary.mime || (primaryKind === 'video' ? 'video/mp4' : 'audio/mpeg'),
      candidates: allReachable,
      videoProbe: primaryKind === 'video' ? buildSimpleVideoProbe(finalUrl, title, videoOnly, plat, poster) : null,
      canHostLocally: true,
      reason:
        allReachable.length > 1
          ? `已在页面中探测到 ${allReachable.length} 条可用媒体流`
          : `已在页面中探测到 1 个可用${primaryKind === 'video' ? '视频' : '音频'}源`,
    }
  }

  if (anyProtected || playerIframes.length > 0) {
    return {
      url: cleaned,
      finalUrl,
      kind: 'article',
      title,
      platform: 'web',
      mime: contentType || 'text/html',
      candidates: [],
      videoProbe: null,
      canHostLocally: false,
      protectedMedia: true,
      embedUrl: playerIframes[0]?.url || finalUrl,
      reason: protectedReason || PROTECTED_MEDIA_REASON,
    }
  }

  return {
    url: cleaned,
    finalUrl,
    kind: 'article',
    title,
    platform: 'web',
    mime: contentType || 'text/html',
    candidates: [],
    videoProbe: null,
    canHostLocally: false,
    reason: '已识别为普通网页文章（将按网页正文方式导入）',
  }
}

export async function saveLocalSourceAsset(params: {
  db: SqlExecutor
  fs: FileStore
  sourceId: string
  filename: string
  contentType: string
  bytes: Uint8Array
  scraper?: WebScraperBridge
}): Promise<HostedMediaAsset> {
  const sid = (params.sourceId || '').trim()
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..')) {
    throw new Error('资料源路径无效')
  }
  const rows = await params.db.query<{ id: string; archived: number }>(
    'SELECT id, archived FROM sources WHERE id = ?',
    [sid],
  )
  if (!rows.length || rows[0].archived) {
    throw new Error('资料源不存在或已移入回收站')
  }
  if (!params.bytes.byteLength) {
    throw new Error('上传文件不能为空')
  }

  const mime = (params.contentType || '').split(';')[0].trim().toLowerCase()
  const rawName = (params.filename || '').split(/[\\/]/).pop()?.trim() || ''
  const dot = rawName.lastIndexOf('.')
  let ext = dot >= 0 ? rawName.slice(dot).toLowerCase() : ''
  if (!ext && mime && MIME_TO_EXT[mime]) {
    ext = MIME_TO_EXT[mime]
  }
  const rule = ASSET_RULES[ext]
  if (!rule) {
    throw new Error('不支持的文件类型。支持图片（png/jpg/gif/webp/svg）、视频（mp4/webm/mov）、音频（mp3/wav/ogg/m4a）')
  }
  if (params.bytes.byteLength > rule.maxBytes) {
    throw new Error(`文件超过 ${Math.round(rule.maxBytes / (1024 * 1024))}MB 上限`)
  }

  const checksum = await sha256Hex(params.bytes)
  const canonicalExt = ext === '.jpeg' ? '.jpg' : ext
  const assetRel = `assets/${checksum}${canonicalExt}`
  await params.fs.writeBytes(`${sid}/${assetRel}`, params.bytes)

  let posterUrl: string | undefined
  if (rule.kind === 'video' && typeof params.scraper?.extractVideoPoster === 'function') {
    const posterRel = `assets/${checksum}-poster.jpg`
    try {
      const extracted = await params.scraper.extractVideoPoster({
        videoRelPath: `${sid}/${assetRel}`,
        posterRelPath: `${sid}/${posterRel}`,
        timeUs: 1_000_000,
        maxWidth: 960,
      })
      if (extracted?.ok && extracted.bytes > 0) {
        posterUrl = `/content/${encodeURIComponent(sid)}/${posterRel}`
      }
    } catch {
      // Best-effort poster extraction
    }
  }

  return {
    url: `/content/${encodeURIComponent(sid)}/${assetRel}`,
    name: rawName || `asset${canonicalExt}`,
    mime: rule.mime,
    kind: rule.kind,
    size: params.bytes.byteLength,
    sha256: checksum,
    ...(posterUrl ? { posterUrl } : {}),
  }
}

export async function fetchMobileRemoteMedia(params: {
  url: string
  scraper: WebScraperBridge
  db?: SqlExecutor
  sourceId?: string
  referer?: string
  allowBrowserSniff?: boolean
}): Promise<HostedMediaAsset> {
  const info = await inspectMobileMediaUrl(params.url, params.scraper, {
    allowBrowserSniff: params.allowBrowserSniff ?? true,
  })
  if ((info.kind !== 'image' && info.kind !== 'audio' && info.kind !== 'video') || !info.candidates.length) {
    if (info.protectedMedia) {
      throw new Error(info.reason || PROTECTED_MEDIA_REASON)
    }
    throw new Error('该链接未识别出可托管的图片、音频或视频流')
  }
  const chosen = info.candidates[0]
  if (chosen.streamType === 'bilibili') {
    throw new Error('B 站多轨视频请通过「新建资料源」导入以支持清晰度与分集选择')
  }

  const mediaUrl = chosen.url
  const isHls = chosen.streamType === 'hls'
  const isDash = chosen.streamType === 'dash'
  const ext = isHls || isDash ? (info.kind === 'audio' ? '.m4a' : '.mp4') : (chosen.ext || (info.kind === 'image' ? '.png' : info.kind === 'audio' ? '.mp3' : '.mp4'))
  const canonicalExt = ext === '.jpeg' ? '.jpg' : ext === '.m4v' ? '.mp4' : ext
  const rule = ASSET_RULES[canonicalExt] ?? {
    kind: info.kind,
    mime: info.kind === 'image' ? 'image/png' : info.kind === 'audio' ? 'audio/mpeg' : 'video/mp4',
    maxBytes: info.kind === 'image' ? 20 * 1024 * 1024 : 100 * 1024 * 1024,
  }

  const hash = shortHash(mediaUrl)
  const fileName = isHls || isDash ? `${info.title || `video-${hash}`}${canonicalExt}` : urlFilename(mediaUrl, `media-${hash}${canonicalExt}`)
  const effReferer = params.referer || chosen.referer || info.finalUrl || params.url
  const effHeaders = chosen.headers
  const taskId = `fetch-${Date.now().toString(36)}`

  let destRelPath: string
  let publicUrl: string
  if (params.sourceId) {
    const sid = params.sourceId.trim()
    if (params.db) {
      const rows = await params.db.query<{ id: string; archived: number }>('SELECT id, archived FROM sources WHERE id = ?', [sid])
      if (!rows.length || rows[0].archived) throw new Error('资料源不存在或已移入回收站')
    }
    const assetRel = `assets/url-${hash}${canonicalExt}`
    destRelPath = `${sid}/${assetRel}`
    publicUrl = `/content/${encodeURIComponent(sid)}/${assetRel}`
  } else {
    destRelPath = `_media/url-${hash}${canonicalExt}`
    publicUrl = `/content/${destRelPath}`
  }

  let size = 0
  let posterUrl: string | undefined
  if (info.kind === 'video' || isHls) {
    if (isDash) {
      if (!params.scraper.downloadDashToMp4) throw new Error('当前环境暂不支持离线封装 DASH (.mpd) 视频流')
      const dl = await params.scraper.downloadDashToMp4({
        taskId,
        manifestUrl: mediaUrl,
        destRelPath,
        headers: effHeaders,
        referer: effReferer,
        title: info.title || fileName,
      })
      size = dl.bytes
    } else if (isHls) {
      if (typeof params.scraper.downloadHlsToMp4 !== 'function') {
        throw new Error('当前环境暂不支持离线封装 HLS (.m3u8) 视频流')
      }
      const dl = await params.scraper.downloadHlsToMp4({
        taskId,
        playlistUrl: mediaUrl,
        destRelPath,
        headers: effHeaders,
        referer: effReferer,
        title: info.title || fileName,
      })
      size = dl.bytes
    } else {
      const dl = await params.scraper.downloadAndMuxMedia({
        taskId,
        videoUrl: mediaUrl,
        audioUrl: chosen.audioUrl || undefined,
        destRelPath,
        headers: effHeaders,
        referer: effReferer,
        title: info.title || fileName,
      })
      size = dl.bytes
    }

    if (info.kind === 'video') {
      const posterRelPath = params.sourceId
        ? `${params.sourceId.trim()}/assets/url-${hash}-poster.jpg`
        : `_media/url-${hash}-poster.jpg`
      const posterPublicUrl = params.sourceId
        ? `/content/${encodeURIComponent(params.sourceId.trim())}/assets/url-${hash}-poster.jpg`
        : `/content/_media/url-${hash}-poster.jpg`

      const remotePoster = String(info.videoProbe?.poster || '').trim()
      if (remotePoster && /^https?:\/\//i.test(remotePoster)) {
        try {
          const pRes = await params.scraper.httpGet({
            url: remotePoster,
            referer: effReferer,
            responseType: 'file',
            destRelPath: posterRelPath,
            timeoutMs: 15000,
            maxBytes: 10 * 1024 * 1024,
            taskId,
          })
          const ct = String(pRes.contentType || '').toLowerCase()
          if (pRes.status < 400 && pRes.bytes > 0 && (!ct || ct.startsWith('image/'))) {
            posterUrl = posterPublicUrl
          }
        } catch {
          // fallback to native frame extraction
        }
      }
      if (!posterUrl && typeof params.scraper.extractVideoPoster === 'function') {
        try {
          const extracted = await params.scraper.extractVideoPoster({
            videoRelPath: destRelPath,
            posterRelPath,
            timeUs: 1_000_000,
            maxWidth: 960,
          })
          if (extracted?.ok && extracted.bytes > 0) {
            posterUrl = posterPublicUrl
          }
        } catch {
          // Best-effort poster extraction
        }
      }
    }
  } else {
    const dl = await params.scraper.httpGet({
      url: mediaUrl,
      referer: effReferer,
      responseType: 'file',
      destRelPath,
      timeoutMs: 30000,
      maxBytes: rule.maxBytes,
      taskId,
    })
    if (dl.status >= 400 || dl.bytes <= 0) {
      throw new Error(`下载媒体失败（HTTP ${dl.status}）`)
    }
    size = dl.bytes
  }

  return {
    url: publicUrl,
    name: fileName,
    mime: rule.mime,
    kind: rule.kind,
    size,
    originalUrl: params.url.trim(),
    title: info.title || fileName,
    ...(posterUrl ? { posterUrl } : {}),
  }
}
