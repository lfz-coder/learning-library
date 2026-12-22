/**
 * Video study utilities (Phase 2):
 * - Timestamp formatting, parsing, DOM badge enhancement & seek-back event bus
 * - Offscreen canvas current-frame capture (respecting flip/rotation transforms)
 * - A-B loop pure state machine & boundary checks
 */

import { formatVideoTime } from './videoProgress'

export const VIDEO_SEEK_EVENT = 'll:video-seek'
export const MIN_AB_LOOP_GAP = 0.5

export interface VideoSeekDetail {
  time: number
  videoIndex: number
}

export interface ParsedVideoTimestamp {
  raw: string
  label: string
  seconds: number
  videoIndex: number
  explicitVideo: boolean
}

export interface AbLoopState {
  a: number | null
  b: number | null
  active: boolean
}

export interface AbLoopStepResult {
  state: AbLoopState
  action: 'set-a' | 'set-b' | 'clear' | 'too-short' | 'invalid'
  message: string
}

export interface FrameCaptureOptions {
  flipH?: boolean
  flipV?: boolean
  rotation?: 0 | 90 | 180 | 270
  maxDimension?: number
  quality?: number
}

export interface CapturedFrame {
  blob: Blob
  width: number
  height: number
  mime: string
}

const TIMESTAMP_TOKEN_RE = /\[(?:#(\d+)\s+)?(\d{1,2}:\d{2}(?::\d{2})?)\]/g

/**
 * Parse a timestamp string like "01:24" or "1:02:05" into seconds.
 * Returns null if the format or minute/second bounds are invalid.
 */
export function parseVideoTimestampText(text: string): number | null {
  const trimmed = (text || '').trim()
  const parts = trimmed.split(':')
  if (parts.length !== 2 && parts.length !== 3) return null
  if (!parts.every(p => /^\d{1,2}$/.test(p))) return null
  const nums = parts.map(Number)
  if (parts.length === 2) {
    const [mins, secs] = nums
    if (secs >= 60) return null
    return mins * 60 + secs
  }
  const [hours, mins, secs] = nums
  if (mins >= 60 || secs >= 60) return null
  return hours * 3600 + mins * 60 + secs
}

/**
 * Extract all valid video timestamp tokens from a plain text string.
 */
export function extractVideoTimestamps(text: string): ParsedVideoTimestamp[] {
  const results: ParsedVideoTimestamp[] = []
  if (!text) return results
  const re = new RegExp(TIMESTAMP_TOKEN_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const videoNum = match[1] ? Number(match[1]) : 1
    if (!Number.isInteger(videoNum) || videoNum < 1) continue
    const label = match[2]
    const seconds = parseVideoTimestampText(label)
    if (seconds === null) continue
    results.push({
      raw: match[0],
      label,
      seconds,
      videoIndex: videoNum - 1,
      explicitVideo: Boolean(match[1]),
    })
  }
  return results
}

/**
 * Format a timestamp token for Markdown notes.
 * Includes "#N" prefix only when a chapter contains multiple videos.
 */
export function formatTimestampToken(
  seconds: number,
  videoIndex = 0,
  videoCount = 1,
): string {
  const label = formatVideoTime(Math.max(0, seconds))
  if (videoCount > 1) {
    return `[#${videoIndex + 1} ${label}]`
  }
  return `[${label}]`
}

/**
 * Compose a Markdown snippet for a timestamp note (optionally with an uploaded screenshot URL).
 */
export function buildVideoTimestampNoteMarkdown(params: {
  time: number
  text?: string
  imageUrl?: string | null
  videoIndex?: number
  videoCount?: number
}): string {
  const token = formatTimestampToken(
    params.time,
    params.videoIndex ?? 0,
    params.videoCount ?? 1,
  )
  const label = formatVideoTime(Math.max(0, params.time))
  const cleanText = (params.text || '').trim()
  const imageUrl = (params.imageUrl || '').trim()

  if (cleanText && imageUrl) {
    const lines = cleanText.split(/\r?\n/)
    const first = lines[0]
    const rest = lines.slice(1).map(l => `  ${l}`).join('\n')
    const head = rest ? `- ${token} ${first}\n${rest}` : `- ${token} ${first}`
    return `${head}\n  ![视频截图 ${label}](${imageUrl})`
  }
  if (imageUrl) {
    return `- ${token} 视频帧截图\n  ![视频截图 ${label}](${imageUrl})`
  }
  if (cleanText) {
    const lines = cleanText.split(/\r?\n/)
    const first = lines[0]
    const rest = lines.slice(1).map(l => `  ${l}`).join('\n')
    return rest ? `- ${token} ${first}\n${rest}` : `- ${token} ${first}`
  }
  return `- ${token}`
}

/**
 * Dispatch a global seek request to the matching VideoPlayer on the current page.
 */
export function dispatchVideoSeek(time: number, videoIndex = 0): void {
  if (typeof window === 'undefined' || !Number.isFinite(time) || time < 0) return
  const detail: VideoSeekDetail = {
    time: Math.max(0, time),
    videoIndex: Math.max(0, Math.floor(videoIndex)),
  }
  window.dispatchEvent(new CustomEvent<VideoSeekDetail>(VIDEO_SEEK_EVENT, { detail }))
}

const SKIP_TAGS = new Set(['CODE', 'PRE', 'A', 'BUTTON', 'SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT'])

/**
 * Enhance rendered note/preview DOM by converting [MM:SS] / [#N MM:SS] text tokens
 * into soft clickable timestamp badges, while skipping code blocks, links, and KaTeX math.
 */
export function enhanceVideoTimestamps(container: HTMLElement): number {
  if (!container) return 0
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.includes('[') || !node.nodeValue.includes(':')) {
        return NodeFilter.FILTER_REJECT
      }
      let cur = node.parentElement
      while (cur && cur !== container) {
        if (
          SKIP_TAGS.has(cur.tagName) ||
          cur.classList.contains('katex') ||
          cur.classList.contains('ll-ts-badge')
        ) {
          return NodeFilter.FILTER_REJECT
        }
        cur = cur.parentElement
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })

  const textNodes: Text[] = []
  let current = walker.nextNode()
  while (current) {
    textNodes.push(current as Text)
    current = walker.nextNode()
  }

  let replacedCount = 0
  for (const textNode of textNodes) {
    const value = textNode.nodeValue || ''
    const re = new RegExp(TIMESTAMP_TOKEN_RE.source, 'g')
    let lastIndex = 0
    let match: RegExpExecArray | null
    let frag: DocumentFragment | null = null

    while ((match = re.exec(value)) !== null) {
      const videoNum = match[1] ? Number(match[1]) : 1
      if (!Number.isInteger(videoNum) || videoNum < 1) continue
      const label = match[2]
      const seconds = parseVideoTimestampText(label)
      if (seconds === null) continue

      if (!frag) frag = document.createDocumentFragment()
      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(value.slice(lastIndex, match.index)))
      }

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'll-ts-badge'
      btn.setAttribute('data-video-time', String(seconds))
      btn.setAttribute('data-video-index', String(videoNum - 1))
      btn.title = match[1]
        ? `跳转到视频 #${videoNum} 的 ${label}`
        : `跳转到视频 ${label}`
      btn.setAttribute('aria-label', btn.title)

      const icon = document.createElement('span')
      icon.className = 'll-ts-icon'
      icon.setAttribute('aria-hidden', 'true')
      icon.textContent = '▶'
      btn.appendChild(icon)

      if (match[1]) {
        const vid = document.createElement('span')
        vid.className = 'll-ts-vid'
        vid.textContent = `#${videoNum}`
        btn.appendChild(vid)
      }

      const textSpan = document.createElement('span')
      textSpan.className = 'll-ts-label'
      textSpan.textContent = label
      btn.appendChild(textSpan)

      frag.appendChild(btn)
      lastIndex = re.lastIndex
      replacedCount++
    }

    if (frag) {
      if (lastIndex < value.length) {
        frag.appendChild(document.createTextNode(value.slice(lastIndex)))
      }
      textNode.replaceWith(frag)
    }
  }

  return replacedCount
}

/**
 * Handle click events delegated on a note container to trigger video seek-back.
 * Returns true if the click targeted a timestamp badge.
 */
export function handleTimestampBadgeClick(event: MouseEvent): boolean {
  if (!(event.target instanceof Element)) return false
  const badge = event.target.closest<HTMLButtonElement>('.ll-ts-badge')
  if (!badge) return false
  const time = Number(badge.getAttribute('data-video-time'))
  const videoIndex = Number(badge.getAttribute('data-video-index') || '0')
  if (!Number.isFinite(time) || time < 0) return false
  event.preventDefault()
  event.stopPropagation()
  dispatchVideoSeek(time, Number.isFinite(videoIndex) ? videoIndex : 0)
  return true
}

/**
 * Capture the current visible video frame onto an offscreen canvas,
 * respecting flipH, flipV, and rotation transforms, and encode as JPEG/PNG Blob.
 */
export async function captureVideoFrame(
  video: HTMLVideoElement,
  options: FrameCaptureOptions = {},
): Promise<CapturedFrame> {
  const srcW = video.videoWidth
  const srcH = video.videoHeight
  if (!srcW || !srcH || video.readyState < 2) {
    throw new Error('视频画面尚未加载完成，请稍后再试')
  }

  const rotation = options.rotation ?? 0
  const flipH = Boolean(options.flipH)
  const flipV = Boolean(options.flipV)
  const maxDim = options.maxDimension ?? 1600
  const quality = options.quality ?? 0.88

  const scale = Math.min(1, maxDim / Math.max(srcW, srcH))
  const drawW = Math.max(1, Math.round(srcW * scale))
  const drawH = Math.max(1, Math.round(srcH * scale))
  const rotated90 = rotation === 90 || rotation === 270
  const outW = rotated90 ? drawH : drawW
  const outH = rotated90 ? drawW : drawH

  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH

  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      throw new Error('当前浏览器不支持画布截图')
    }
    ctx.save()
    ctx.translate(outW / 2, outH / 2)
    if (flipH) ctx.scale(-1, 1)
    if (flipV) ctx.scale(1, -1)
    if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180)
    ctx.drawImage(video, -drawW / 2, -drawH / 2, drawW, drawH)
    ctx.restore()

    let blob: Blob | null = null
    try {
      blob = await new Promise<Blob | null>(resolve => {
        canvas.toBlob(b => resolve(b), 'image/jpeg', quality)
      })
      if (!blob) {
        blob = await new Promise<Blob | null>(resolve => {
          canvas.toBlob(b => resolve(b), 'image/png')
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (
        (err instanceof DOMException && err.name === 'SecurityError') ||
        /tainted|cross-origin|security/i.test(msg)
      ) {
        throw new Error('无法截取当前帧：视频受跨域限制，无法读取像素')
      }
      throw new Error('截取当前帧失败，请稍后重试')
    }

    if (!blob) {
      throw new Error('截取当前帧失败，请稍后重试')
    }

    return {
      blob,
      width: outW,
      height: outH,
      mime: blob.type || 'image/jpeg',
    }
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

/**
 * Pure A-B loop state helpers.
 */
export function emptyAbLoop(): AbLoopState {
  return { a: null, b: null, active: false }
}

export function stepAbLoop(
  state: AbLoopState,
  currentTime: number,
  duration: number,
): AbLoopStepResult {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) {
    return {
      state,
      action: 'invalid',
      message: '视频加载完成后可设置 A-B 循环',
    }
  }
  const t = Math.round(Math.min(duration, Math.max(0, currentTime)) * 100) / 100

  if (state.a === null) {
    return {
      state: { a: t, b: null, active: false },
      action: 'set-a',
      message: `已设起点 A (${formatVideoTime(t)})`,
    }
  }

  if (state.b === null) {
    if (Math.abs(t - state.a) < MIN_AB_LOOP_GAP) {
      return {
        state,
        action: 'too-short',
        message: `A-B 区间至少需要 ${MIN_AB_LOOP_GAP} 秒`,
      }
    }
    const start = Math.min(state.a, t)
    const end = Math.max(state.a, t)
    return {
      state: { a: start, b: end, active: true },
      action: 'set-b',
      message: `A-B 循环已开启 (${formatVideoTime(start)}–${formatVideoTime(end)})`,
    }
  }

  return {
    state: emptyAbLoop(),
    action: 'clear',
    message: '已清除 A-B 循环',
  }
}

export function setAbPointA(
  state: AbLoopState,
  currentTime: number,
  duration: number,
): AbLoopStepResult {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) {
    return { state, action: 'invalid', message: '视频加载完成后可设置起点 A' }
  }
  const t = Math.round(Math.min(duration, Math.max(0, currentTime)) * 100) / 100
  if (state.b !== null && Math.abs(state.b - t) >= MIN_AB_LOOP_GAP) {
    const start = Math.min(t, state.b)
    const end = Math.max(t, state.b)
    return {
      state: { a: start, b: end, active: true },
      action: 'set-b',
      message: `A-B 循环 (${formatVideoTime(start)}–${formatVideoTime(end)})`,
    }
  }
  return {
    state: { a: t, b: null, active: false },
    action: 'set-a',
    message: `已设起点 A (${formatVideoTime(t)})`,
  }
}

export function setAbPointB(
  state: AbLoopState,
  currentTime: number,
  duration: number,
): AbLoopStepResult {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) {
    return { state, action: 'invalid', message: '视频加载完成后可设置终点 B' }
  }
  if (state.a === null) {
    return setAbPointA(state, currentTime, duration)
  }
  const t = Math.round(Math.min(duration, Math.max(0, currentTime)) * 100) / 100
  if (Math.abs(t - state.a) < MIN_AB_LOOP_GAP) {
    return {
      state,
      action: 'too-short',
      message: `A-B 区间至少需要 ${MIN_AB_LOOP_GAP} 秒`,
    }
  }
  const start = Math.min(state.a, t)
  const end = Math.max(state.a, t)
  return {
    state: { a: start, b: end, active: true },
    action: 'set-b',
    message: `A-B 循环已开启 (${formatVideoTime(start)}–${formatVideoTime(end)})`,
  }
}

export function shouldLoopBackToA(state: AbLoopState, currentTime: number): boolean {
  if (!state.active || state.a === null || state.b === null) return false
  if (!Number.isFinite(currentTime)) return false
  return currentTime >= state.b - 0.05
}
