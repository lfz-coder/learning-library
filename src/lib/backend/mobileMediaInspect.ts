import type {
  DetectedMediaCandidate,
  HostedMediaAsset,
  MediaInspectResult,
  VideoProbeResult,
  VideoQualityOption,
} from '../../types/library'
import {
  isBilibiliVideoUrl,
  isDirectVideoUrl,
  probeBilibiliVideo,
} from './mobileVideoImport'
import type { FileStore, SqlExecutor } from './types'
import type { WebScraperBridge } from './webScraper'

const DIRECT_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif'])
const DIRECT_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac'])
const DIRECT_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.ogv', '.m4v'])
const HLS_EXTS = new Set(['.m3u8'])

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

export function isGenericDirectMediaUrl(rawUrl: string): boolean {
  return isDirectVideoUrl(rawUrl) || isDirectAudioUrl(rawUrl) || isDirectImageUrl(rawUrl) || isHlsUrl(rawUrl)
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

function guessKindFromMime(mime: string): { kind: 'image' | 'audio' | 'video' | null; streamType: 'direct' | 'hls' } {
  const m = (mime || '').split(';')[0].trim().toLowerCase()
  if (m.startsWith('image/')) return { kind: 'image', streamType: 'direct' }
  if (m.startsWith('audio/')) return { kind: 'audio', streamType: 'direct' }
  if (m === 'application/vnd.apple.mpegurl' || m === 'application/x-mpegurl') {
    return { kind: 'video', streamType: 'hls' }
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
    platform: platform === 'bilibili' ? 'bilibili' : 'html5',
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
  if (DIRECT_VIDEO_EXTS.has(ext) || HLS_EXTS.has(ext)) {
    const isHls = HLS_EXTS.has(ext)
    const name = urlFilename(cleaned, '在线视频')
    const mime = isHls ? 'application/vnd.apple.mpegurl' : (ASSET_RULES[ext]?.mime || 'video/mp4')
    const cand: DetectedMediaCandidate = {
      kind: 'video',
      url: cleaned,
      mime,
      ext,
      label: isHls ? 'HLS 视频流 (M3U8)' : `直链视频 (${ext.slice(1).toUpperCase()})`,
      streamType: isHls ? 'hls' : 'direct',
    }
    return {
      url: cleaned,
      finalUrl: cleaned,
      kind: 'video',
      title: name,
      platform: isHls ? 'hls' : 'direct',
      mime,
      candidates: [cand],
      videoProbe: buildSimpleVideoProbe(cleaned, name, [cand], isHls ? 'hls' : 'direct'),
      canHostLocally: !isHls,
      reason: isHls ? '已识别为 HLS 视频流（.m3u8）' : `已识别为视频直链（${ext.slice(1).toUpperCase()}）`,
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
      const rExt = MIME_TO_EXT[contentType] || (guessed.streamType === 'hls' ? '.m3u8' : guessed.kind === 'image' ? '.png' : guessed.kind === 'audio' ? '.mp3' : '.mp4')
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
        canHostLocally: guessed.streamType !== 'hls',
        reason: `通过 Content-Type (${contentType}) 识别`,
      }
    }
    html = res.body || ''
  } catch {
    html = ''
  }

  const videoCands: DetectedMediaCandidate[] = []
  const audioCands: DetectedMediaCandidate[] = []
  const seen = new Set<string>()
  let poster = ''

  const addCand = (kind: 'video' | 'audio', rawU: string, mime = '', label = '') => {
    const trimmed = (rawU || '').trim()
    if (!trimmed || /^(?:blob:|data:|javascript:)/i.test(trimmed)) return
    let abs = ''
    try {
      abs = new URL(trimmed, finalUrl).toString()
    } catch {
      return
    }
    if (!abs || seen.has(abs)) return
    seen.add(abs)
    const st: 'hls' | 'direct' = isHlsUrl(abs) ? 'hls' : 'direct'
    const cExt = getExtFromUrl(abs) || (st === 'hls' ? '.m3u8' : kind === 'video' ? '.mp4' : '.mp3')
    const item: DetectedMediaCandidate = {
      kind,
      url: abs,
      mime: mime || (st === 'hls' ? 'application/vnd.apple.mpegurl' : kind === 'video' ? 'video/mp4' : 'audio/mpeg'),
      ext: cExt,
      label: label || `页面${kind === 'video' ? '视频' : '音频'} (${cExt.slice(1).toUpperCase()})`,
      streamType: st,
      referer: finalUrl,
    }
    if (kind === 'video') videoCands.push(item)
    else audioCands.push(item)
  }

  const extractStaticMedia = (sourceHtml: string) => {
    const videoRe = /<video\b([^>]*)>([\s\S]*?)<\/video>/gi
    let m: RegExpExecArray | null
    while ((m = videoRe.exec(sourceHtml)) !== null) {
      const attrs = m[1] || ''
      const inner = m[2] || ''
      const pm = attrs.match(/\bposter\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (!poster && pm) {
        try { poster = new URL(pm[1] || pm[2], finalUrl).toString() } catch { /* ignore */ }
      }
      const sm = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (sm) addCand('video', sm[1] || sm[2])
      const srcRe = /<source\b([^>]*)\/?>/gi
      let s: RegExpExecArray | null
      while ((s = srcRe.exec(inner)) !== null) {
        const u = s[1].match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        const t = s[1].match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        if (u) addCand('video', u[1] || u[2], t ? t[1] || t[2] : '')
      }
    }
    const audioRe = /<audio\b([^>]*)>([\s\S]*?)<\/audio>/gi
    while ((m = audioRe.exec(sourceHtml)) !== null) {
      const attrs = m[1] || ''
      const inner = m[2] || ''
      const sm = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      if (sm) addCand('audio', sm[1] || sm[2])
      const srcRe = /<source\b([^>]*)\/?>/gi
      let s: RegExpExecArray | null
      while ((s = srcRe.exec(inner)) !== null) {
        const u = s[1].match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        const t = s[1].match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
        if (u) addCand('audio', u[1] || u[2], t ? t[1] || t[2] : '')
      }
    }
    const ogVideoRe = /<meta[^>]+property=["']og:video(?::secure_url|:url)?["'][^>]+content=["']([^"']+)["']/gi
    while ((m = ogVideoRe.exec(sourceHtml)) !== null) {
      if (isDirectVideoUrl(m[1]) || isHlsUrl(m[1])) addCand('video', m[1])
    }
    const ogAudioRe = /<meta[^>]+property=["']og:audio(?::secure_url)?["'][^>]+content=["']([^"']+)["']/gi
    while ((m = ogAudioRe.exec(sourceHtml)) !== null) {
      if (isDirectAudioUrl(m[1])) addCand('audio', m[1])
    }
    const m3u8Re = /https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi
    while ((m = m3u8Re.exec(sourceHtml)) !== null) {
      addCand('video', m[0], 'application/vnd.apple.mpegurl', '页面 HLS 流 (M3U8)')
    }
  }

  let title = cleaned
  const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (titleMatch) {
    title = titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || cleaned
  }
  if (html) extractStaticMedia(html)

  const plainLen = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length

  // Tier 3: Hidden WebView shouldInterceptRequest sniffing fallback when static HTML had no media & sparse text
  if (!videoCands.length && !audioCands.length && options.allowBrowserSniff !== false && plainLen < 300) {
    try {
      const rendered = await scraper.renderPage({ url: finalUrl, taskId: options.taskId })
      if (rendered.title && title === cleaned) title = rendered.title
      if (rendered.finalUrl) finalUrl = rendered.finalUrl
      if (rendered.html) extractStaticMedia(rendered.html)
      for (const sm of rendered.sniffedMedia ?? []) {
        addCand(
          sm.kind,
          sm.url,
          sm.streamType === 'hls' ? 'application/vnd.apple.mpegurl' : (sm.kind === 'video' ? 'video/mp4' : 'audio/mpeg'),
          `WebView 嗅探${sm.kind === 'video' ? '视频' : '音频'}`,
        )
      }
    } catch {
      // Ignore WebView sniffing errors; fall back to article
    }
  }

  if (videoCands.length) {
    const plat = videoCands[0].streamType === 'hls' ? 'hls' : 'html5'
    return {
      url: cleaned,
      finalUrl,
      kind: 'video',
      title,
      platform: plat,
      mime: videoCands[0].mime || 'video/mp4',
      candidates: videoCands,
      videoProbe: buildSimpleVideoProbe(finalUrl, title, videoCands, plat, poster),
      canHostLocally: videoCands[0].streamType !== 'hls',
      reason: `已在页面中探测到 ${videoCands.length} 个视频源`,
    }
  }
  if (audioCands.length) {
    return {
      url: cleaned,
      finalUrl,
      kind: 'audio',
      title,
      platform: 'html5',
      mime: audioCands[0].mime || 'audio/mpeg',
      candidates: audioCands,
      videoProbe: null,
      canHostLocally: true,
      reason: `已在页面中探测到 ${audioCands.length} 个音频源`,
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
    throw new Error('该链接未识别出可托管的图片、音频或视频流')
  }
  const chosen = info.candidates[0]
  if (chosen.streamType === 'bilibili') {
    throw new Error('B 站多轨视频请通过「新建资料源」导入以支持清晰度与分集选择')
  }
  if (chosen.streamType === 'hls') {
    throw new Error('手机端暂不支持直接离线封装 HLS (.m3u8) 流，建议选择「仅插入外链」或在桌面端导入')
  }

  const mediaUrl = chosen.url
  const ext = chosen.ext || (info.kind === 'image' ? '.png' : info.kind === 'audio' ? '.mp3' : '.mp4')
  const canonicalExt = ext === '.jpeg' ? '.jpg' : ext === '.m4v' ? '.mp4' : ext
  const rule = ASSET_RULES[canonicalExt] ?? {
    kind: info.kind,
    mime: info.kind === 'image' ? 'image/png' : info.kind === 'audio' ? 'audio/mpeg' : 'video/mp4',
    maxBytes: info.kind === 'image' ? 20 * 1024 * 1024 : 100 * 1024 * 1024,
  }

  const hash = shortHash(mediaUrl)
  const fileName = urlFilename(mediaUrl, `media-${hash}${canonicalExt}`)
  const effReferer = params.referer || chosen.referer || info.finalUrl || params.url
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
  if (info.kind === 'video') {
    const dl = await params.scraper.downloadAndMuxMedia({
      taskId,
      videoUrl: mediaUrl,
      destRelPath,
      referer: effReferer,
      title: info.title || fileName,
    })
    size = dl.bytes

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
