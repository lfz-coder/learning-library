import { createVNode, render } from 'vue'
import VideoPlayer, { type VideoSourceItem } from '../components/VideoPlayer.vue'
import { isLocalBackend } from './backend'
import type { SubtitleTrackItem } from './subtitles'

export interface SnapshotVideoOptions {
  sourceId?: string | null
  pageId?: string | null
  onAppendNote?: (markdown: string) => void
}

export interface SnapshotVideoController {
  destroy: () => void
}

function parseWidthHint(video: HTMLVideoElement): number | null {
  const styleWidth = video.style.width || ''
  const pxMatch = styleWidth.match(/^(\d+(?:\.\d+)?)px$/i)
  if (pxMatch) return Math.round(Number(pxMatch[1]))
  const attrWidth = video.getAttribute('width')
  if (attrWidth && /^\d+$/.test(attrWidth.trim())) return Number(attrWidth.trim())
  return null
}

function inferNoAudioFromSibling(video: HTMLVideoElement): boolean | null {
  const attr = video.getAttribute('data-has-audio')
  if (attr === 'false') return false
  if (attr === 'true') return true
  const nextText = (video.nextElementSibling?.textContent || '').trim()
  if (/无音频|纯视频轨|无音轨/.test(nextText)) return false
  return null
}

export function enhanceSnapshotVideos(
  root: HTMLElement,
  options: SnapshotVideoOptions = {},
): SnapshotVideoController {
  const mounts: HTMLElement[] = []
  const candidates: Array<{
    video: HTMLVideoElement
    sources: VideoSourceItem[]
    tracks: SubtitleTrackItem[]
  }> = []

  for (const video of Array.from(root.querySelectorAll('video'))) {
    if (video.closest('.ll-video-mount')) continue
    const sources: VideoSourceItem[] = []
    const directSrc = video.getAttribute('src')?.trim()
    if (directSrc) {
      sources.push({ src: directSrc })
    }
    for (const srcEl of Array.from(video.querySelectorAll('source[src]'))) {
      const s = srcEl.getAttribute('src')?.trim()
      if (s && !sources.some(item => item.src === s)) {
        sources.push({ src: s, type: srcEl.getAttribute('type') || undefined })
      }
    }
    if (!sources.length) continue

    const tracks: SubtitleTrackItem[] = []
    for (const trackEl of Array.from(video.querySelectorAll('track[src]'))) {
      const kind = (trackEl.getAttribute('kind') || 'subtitles').trim().toLowerCase()
      if (kind && kind !== 'subtitles' && kind !== 'captions') continue
      const tSrc = trackEl.getAttribute('src')?.trim()
      if (!tSrc) continue
      tracks.push({
        src: tSrc,
        srclang: trackEl.getAttribute('srclang')?.trim() || 'zh',
        label: trackEl.getAttribute('label')?.trim() || '字幕',
        default: trackEl.hasAttribute('default'),
      })
    }

    candidates.push({ video, sources, tracks })
  }

  const videoCount = candidates.length
  candidates.forEach(({ video, sources, tracks }, videoIndex) => {
    const poster = video.getAttribute('poster')?.trim() || ''
    const initialMuted = isLocalBackend() ? true : (video.hasAttribute('muted') || video.muted)
    const qualityLabel = video.getAttribute('data-quality-label')?.trim() || ''
    const hasAudioHint = inferNoAudioFromSibling(video)
    const maxWidthPx = parseWidthHint(video)

    const mount = document.createElement('div')
    mount.className = 'll-video-mount'
    mount.setAttribute('data-snapshot-ui', 'video')
    mount.setAttribute('data-video-index', String(videoIndex))
    if (video.id) {
      mount.setAttribute('data-video-id', video.id)
    }
    video.replaceWith(mount)

    const vnode = createVNode(VideoPlayer, {
      sources,
      tracks,
      poster,
      initialMuted,
      qualityLabel,
      hasAudioHint,
      sourceId: options.sourceId ?? null,
      pageId: options.pageId ?? null,
      maxWidthPx,
      videoIndex,
      videoCount,
      onAppendNote: options.onAppendNote,
    })
    render(vnode, mount)
    mounts.push(mount)
  })

  return {
    destroy() {
      for (const mount of mounts) {
        render(null, mount)
      }
      mounts.length = 0
    },
  }
}
