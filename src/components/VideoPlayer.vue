<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  clearVideoProgress,
  formatVideoTime,
  loadVideoProgress,
  saveVideoProgress,
  videoProgressKey,
} from '../lib/videoProgress'
import {
  deleteChapterSubtitle,
  fetchSubtitleTrackCues,
  findActiveCueIndex,
  uploadChapterSubtitle,
  type SubtitleCue,
  type SubtitleTrackItem,
} from '../lib/subtitles'
import { uploadMedia } from '../lib/noteStorage'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import {
  buildVideoTimestampNoteMarkdown,
  captureVideoFrame,
  emptyAbLoop,
  formatTimestampToken,
  setAbPointA,
  setAbPointB,
  shouldLoopBackToA,
  stepAbLoop,
  VIDEO_SEEK_EVENT,
  type AbLoopState,
  type VideoSeekDetail,
} from '../lib/videoStudy'

export interface VideoSourceItem {
  src: string
  type?: string
}

const props = withDefaults(
  defineProps<{
    sources: VideoSourceItem[]
    tracks?: SubtitleTrackItem[]
    poster?: string
    initialMuted?: boolean
    qualityLabel?: string
    hasAudioHint?: boolean | null
    sourceId?: string | null
    pageId?: string | null
    maxWidthPx?: number | null
    videoIndex?: number
    videoCount?: number
    onAppendNote?: (markdown: string) => void
  }>(),
  {
    tracks: () => [],
    poster: '',
    initialMuted: false,
    qualityLabel: '',
    hasAudioHint: null,
    sourceId: null,
    pageId: null,
    maxWidthPx: null,
    videoIndex: 0,
    videoCount: 1,
    onAppendNote: undefined,
  },
)

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const
const ROTATIONS = [0, 90, 180, 270] as const
const TRANSPARENT_POSTER_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

const hasRealPoster = computed(() => Boolean(props.poster && props.poster.trim()))
const effectivePoster = computed(() => (hasRealPoster.value ? props.poster!.trim() : TRANSPARENT_POSTER_DATA_URI))
const frameReady = ref(false)
let previewPrimed = false
let previewSeekPending = false

const playerEl = ref<HTMLElement>()
const stageEl = ref<HTMLElement>()
const videoEl = ref<HTMLVideoElement>()
const progressEl = ref<HTMLElement>()
const volumeTrackEl = ref<HTMLElement>()
const noteInputEl = ref<HTMLTextAreaElement>()
const subtitleFileInputEl = ref<HTMLInputElement>()
const transcriptListEl = ref<HTMLElement>()

const playing = ref(false)
const ended = ref(false)
const loading = ref(false)
const duration = ref(0)
const currentTime = ref(0)
const bufferedPercent = ref(0)
const muted = ref(props.initialMuted)
const volume = ref(props.initialMuted ? 0 : 0.85)
const lastNonZeroVolume = ref(0.85)
const playbackRate = ref(1)
const speedMenuOpen = ref(false)
const settingsOpen = ref(false)
const volumeOpen = ref(false)
const volumeDragging = ref(false)
const isFullscreen = ref(false)
const pointerInside = ref(false)
const controlsVisible = ref(false)
const videoWidth = ref(0)
const videoHeight = ref(0)
const hasAudio = ref<boolean | null>(props.hasAudioHint)
const restoredFrom = ref<number | null>(null)
const hasSavedBreakpoint = ref(false)
const seeking = ref(false)
const progressHovering = ref(false)
const hoverRatio = ref<number | null>(null)
const hoverPixelX = ref(0)
const seekFeedback = ref<string | null>(null)

// Extended player settings
const flipH = ref(false)
const flipV = ref(false)
const rotation = ref<(typeof ROTATIONS)[number]>(0)
const loop = ref(false)
const objectFit = ref<'contain' | 'cover'>('contain')
const eyeCare = ref(false)
const brightness = ref(100)
const contrast = ref(100)

// Phase 2: A-B Loop
const abLoop = ref<AbLoopState>(emptyAbLoop())

// Phase 2: Timestamp Note & Frame Capture Popover
const notePopoverOpen = ref(false)
const noteTimestamp = ref(0)
const noteText = ref('')
const noteError = ref('')
const noteSaving = ref(false)
const capturingFrame = ref(false)
const capturedBlob = ref<Blob | null>(null)
const capturedPreviewUrl = ref<string | null>(null)
const capturedDimensions = ref<{ width: number; height: number } | null>(null)
const seekPulse = ref(false)

// Phase 2: Subtitles & Transcript
const localTracks = ref<SubtitleTrackItem[]>([...(props.tracks ?? [])])
const initialTrackIdx = Math.max(
  0,
  localTracks.value.findIndex(t => t.default),
)
const activeTrackIndex = ref(initialTrackIdx)
const subtitlesEnabled = ref(localTracks.value.length > 0)
const cues = ref<SubtitleCue[]>([])
const transcriptOpen = ref(false)
const transcriptQuery = ref('')
const subtitleUploading = ref(false)
const subtitleClearing = ref(false)
const subtitleError = ref('')
let subtitleAbortCtrl: AbortController | null = null

const {
  isMobileViewport,
  sheetDragStyle: settingsDragStyle,
  onHandlePointerDown: onSettingsSheetDrag,
} = useBottomSheetDrag({
  onClose: () => { settingsOpen.value = false },
})

const {
  sheetDragStyle: noteDragStyle,
  onHandlePointerDown: onNoteSheetDrag,
} = useBottomSheetDrag({
  onClose: () => closeNotePopover(),
  disabled: () => noteSaving.value,
})

function onCloseMobileOverlay(event: Event) {
  if (notePopoverOpen.value) {
    event.preventDefault()
    closeNotePopover()
    return
  }
  if (settingsOpen.value) {
    event.preventDefault()
    settingsOpen.value = false
    return
  }
  if (speedMenuOpen.value) {
    event.preventDefault()
    speedMenuOpen.value = false
    return
  }
  if (volumeOpen.value) {
    event.preventDefault()
    volumeOpen.value = false
  }
}

let hideTimer: number | undefined
let feedbackTimer: number | undefined
let seekPulseTimer: number | undefined
let pendingSeekTime: number | null = null
let lastSavedAt = 0
let restoredOnce = false

const primarySrc = computed(() => props.sources[0]?.src ?? '')
const storageKey = computed(() => videoProgressKey(props.sourceId, props.pageId, primarySrc.value))

const playedPercent = computed(() => {
  if (!duration.value || duration.value <= 0) return 0
  return Math.min(100, Math.max(0, (currentTime.value / duration.value) * 100))
})

const effectiveVolume = computed(() => (muted.value ? 0 : volume.value))
const volumePercent = computed(() => Math.round(effectiveVolume.value * 100))

const resolutionBadge = computed(() => {
  if (videoWidth.value > 0 && videoHeight.value > 0) {
    return `${videoWidth.value}×${videoHeight.value}`
  }
  return ''
})

const qualityBadgeText = computed(() => {
  if (props.qualityLabel && resolutionBadge.value) {
    return `${props.qualityLabel} · ${resolutionBadge.value}`
  }
  return props.qualityLabel || resolutionBadge.value
})

const aspectRatioStyle = computed(() => {
  if (videoWidth.value > 0 && videoHeight.value > 0) {
    const ratio = Math.max(0.56, Math.min(2.4, videoWidth.value / videoHeight.value))
    return `${ratio.toFixed(4)} / 1`
  }
  return '16 / 9'
})

const containerMaxWidth = computed(() => {
  if (props.maxWidthPx && props.maxWidthPx >= 320 && props.maxWidthPx <= 960) {
    return `${Math.max(props.maxWidthPx, 520)}px`
  }
  return undefined
})

const pipSupported = computed(() => {
  return typeof document !== 'undefined' && 'pictureInPictureEnabled' in document && !!document.pictureInPictureEnabled
})

const hoverTimeText = computed(() => {
  if (hoverRatio.value === null || !duration.value) return ''
  return formatVideoTime(hoverRatio.value * duration.value)
})

const effectiveNoAudio = computed(() => hasAudio.value === false)

const isInteractionPinned = computed(
  () =>
    seeking.value ||
    volumeDragging.value ||
    speedMenuOpen.value ||
    settingsOpen.value ||
    volumeOpen.value ||
    notePopoverOpen.value,
)

const canSaveNotes = computed(() => typeof props.onAppendNote === 'function')
const canManageSubtitles = computed(() => Boolean(props.sourceId && props.pageId))
const hasSubtitles = computed(() => localTracks.value.length > 0 && cues.value.length > 0)
const activeTrack = computed<SubtitleTrackItem | null>(() => {
  if (!localTracks.value.length) return null
  return localTracks.value[activeTrackIndex.value] ?? localTracks.value[0] ?? null
})
const activeCueIndex = computed(() => findActiveCueIndex(cues.value, currentTime.value))
const activeCueText = computed(() => {
  if (!subtitlesEnabled.value || activeCueIndex.value < 0) return ''
  return cues.value[activeCueIndex.value]?.text ?? ''
})
const filteredCues = computed(() => {
  const q = transcriptQuery.value.trim().toLocaleLowerCase()
  const list = cues.value.map((cue, index) => ({ cue, index }))
  if (!q) return list
  return list.filter(item => item.cue.text.toLocaleLowerCase().includes(q))
})

const abStartPercent = computed(() => {
  if (abLoop.value.a === null || !duration.value || duration.value <= 0) return null
  return Math.min(100, Math.max(0, (abLoop.value.a / duration.value) * 100))
})

const abEndPercent = computed(() => {
  if (abLoop.value.b === null || !duration.value || duration.value <= 0) return null
  return Math.min(100, Math.max(0, (abLoop.value.b / duration.value) * 100))
})

const abRangeStyle = computed<Record<string, string> | null>(() => {
  if (abStartPercent.value === null || abEndPercent.value === null) return null
  const left = Math.min(abStartPercent.value, abEndPercent.value)
  const width = Math.max(0.4, Math.abs(abEndPercent.value - abStartPercent.value))
  return {
    left: `${left.toFixed(3)}%`,
    width: `${width.toFixed(3)}%`,
  }
})

const abButtonLabel = computed(() => {
  if (abLoop.value.active) return 'A-B'
  if (abLoop.value.a !== null) return 'A…'
  return 'A-B'
})

const abButtonTitle = computed(() => {
  if (abLoop.value.active && abLoop.value.a !== null && abLoop.value.b !== null) {
    return `A-B 循环中 (${formatVideoTime(abLoop.value.a)}–${formatVideoTime(abLoop.value.b)})，点击清除`
  }
  if (abLoop.value.a !== null) {
    return `已设起点 A (${formatVideoTime(abLoop.value.a)})，点击设置终点 B`
  }
  return 'A-B 区间循环：点击设置起点 A'
})

const noteTimestampBadge = computed(() =>
  formatTimestampToken(noteTimestamp.value, props.videoIndex, props.videoCount).replace(/^\[|\]$/g, ''),
)

const topOverlayVisible = computed(() => {
  if (playing.value) return false
  if (isTouchMode.value) {
    return controlsVisible.value || isInteractionPinned.value || restoredFrom.value !== null
  }
  return pointerInside.value || isInteractionPinned.value || restoredFrom.value !== null
})

const bottomControlsVisible = computed(() => {
  if (isInteractionPinned.value) return true
  if (isTouchMode.value) return controlsVisible.value
  if (playing.value) return pointerInside.value && controlsVisible.value
  return pointerInside.value
})

const hasCustomSettings = computed(() => {
  return (
    flipH.value ||
    flipV.value ||
    rotation.value !== 0 ||
    loop.value ||
    abLoop.value.a !== null ||
    objectFit.value !== 'contain' ||
    eyeCare.value ||
    brightness.value !== 100 ||
    contrast.value !== 100 ||
    playbackRate.value !== 1
  )
})

const activeSettingBadges = computed<string[]>(() => {
  const badges: string[] = []
  if (abLoop.value.active && abLoop.value.a !== null && abLoop.value.b !== null) {
    badges.push(`A-B ${formatVideoTime(abLoop.value.a)}–${formatVideoTime(abLoop.value.b)}`)
  } else if (abLoop.value.a !== null) {
    badges.push(`起点 A ${formatVideoTime(abLoop.value.a)}`)
  }
  if (flipH.value) badges.push('水平镜像')
  if (flipV.value) badges.push('垂直反转')
  if (rotation.value !== 0) badges.push(`旋转 ${rotation.value}°`)
  if (loop.value) badges.push('循环')
  if (objectFit.value === 'cover') badges.push('铺满')
  if (eyeCare.value) badges.push('柔光护眼')
  if (brightness.value !== 100 || contrast.value !== 100) {
    badges.push(`画面 ${brightness.value}%/${contrast.value}%`)
  }
  return badges
})

const videoStyle = computed<Record<string, string>>(() => {
  const transforms: string[] = []
  if (flipH.value) transforms.push('scaleX(-1)')
  if (flipV.value) transforms.push('scaleY(-1)')
  if (rotation.value !== 0) {
    transforms.push(`rotate(${rotation.value}deg)`)
    if (rotation.value === 90 || rotation.value === 270) {
      const stage = stageEl.value
      const ratio =
        stage && stage.clientWidth > 0 && stage.clientHeight > 0
          ? Math.min(stage.clientWidth / stage.clientHeight, stage.clientHeight / stage.clientWidth)
          : videoWidth.value > 0 && videoHeight.value > 0
            ? Math.min(videoWidth.value / videoHeight.value, videoHeight.value / videoWidth.value)
            : 9 / 16
      transforms.push(`scale(${Math.max(0.45, Math.min(1, ratio)).toFixed(4)})`)
    }
  }

  const filters: string[] = []
  const effBright = eyeCare.value ? Math.round(brightness.value * 0.94) : brightness.value
  if (effBright !== 100) filters.push(`brightness(${(effBright / 100).toFixed(2)})`)
  if (contrast.value !== 100) filters.push(`contrast(${(contrast.value / 100).toFixed(2)})`)
  if (eyeCare.value) {
    filters.push('sepia(0.16)', 'saturate(0.9)')
  }

  const style: Record<string, string> = {
    objectFit: objectFit.value,
  }
  if (transforms.length) style.transform = transforms.join(' ')
  if (filters.length) style.filter = filters.join(' ')
  return style
})

function showFeedback(text: string) {
  seekFeedback.value = text
  window.clearTimeout(feedbackTimer)
  feedbackTimer = window.setTimeout(() => {
    seekFeedback.value = null
  }, 1100)
}

const isTouchMode = ref(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(pointer: coarse)').matches
    : false,
)
let lastVideoPointerType = ''
let lastVolumePointerType = ''

function scheduleHideControls(delayMs?: number) {
  window.clearTimeout(hideTimer)
  if (isInteractionPinned.value) {
    controlsVisible.value = true
    return
  }
  if (!isTouchMode.value && !pointerInside.value) {
    controlsVisible.value = false
    return
  }
  if (!playing.value) {
    controlsVisible.value = isTouchMode.value ? controlsVisible.value : true
    return
  }
  const wait = delayMs ?? (isTouchMode.value ? 3200 : 2000)
  hideTimer = window.setTimeout(() => {
    if (playing.value && !isInteractionPinned.value) {
      controlsVisible.value = false
    }
  }, wait)
}

function revealControls() {
  controlsVisible.value = true
  scheduleHideControls()
}

function onPlayerPointerEnter(event: PointerEvent) {
  if (event.pointerType === 'touch') {
    isTouchMode.value = true
    return
  }
  isTouchMode.value = false
  pointerInside.value = true
  revealControls()
}

function onPlayerPointerMove(event: PointerEvent | MouseEvent) {
  if ('pointerType' in event && event.pointerType === 'touch') return
  if (isTouchMode.value) return
  if (!pointerInside.value) pointerInside.value = true
  revealControls()
}

function onPlayerPointerLeave(event: PointerEvent | MouseEvent) {
  if ('pointerType' in event && event.pointerType === 'touch') return
  if (isTouchMode.value) return
  pointerInside.value = false
  window.clearTimeout(hideTimer)
  if (!isInteractionPinned.value) {
    controlsVisible.value = false
  }
}

function onVideoPointerDown(event: PointerEvent) {
  lastVideoPointerType = event.pointerType || ''
  if (event.pointerType === 'touch') {
    isTouchMode.value = true
  } else if (event.pointerType === 'mouse') {
    isTouchMode.value = false
  }
}

function onVideoClick() {
  if (lastVideoPointerType === 'touch' || isTouchMode.value) {
    if (isInteractionPinned.value) {
      speedMenuOpen.value = false
      settingsOpen.value = false
      volumeOpen.value = false
      closeNotePopover()
      return
    }
    const nextVisible = !controlsVisible.value
    controlsVisible.value = nextVisible
    if (nextVisible) {
      scheduleHideControls(3200)
    } else {
      window.clearTimeout(hideTimer)
    }
    return
  }
  togglePlay()
}

function onVolumeButtonPointerDown(event: PointerEvent) {
  lastVolumePointerType = event.pointerType || ''
  if (event.pointerType === 'touch') {
    isTouchMode.value = true
  } else if (event.pointerType === 'mouse') {
    isTouchMode.value = false
  }
}

function onVolumeButtonClick() {
  if (effectiveNoAudio.value) return
  if (lastVolumePointerType === 'touch' || isTouchMode.value) {
    const next = !volumeOpen.value
    if (next) {
      speedMenuOpen.value = false
      settingsOpen.value = false
      closeNotePopover()
    }
    volumeOpen.value = next
    if (next) {
      revealControls()
    } else {
      scheduleHideControls()
    }
    return
  }
  toggleMute()
}

function detectAudioTrack(el: HTMLVideoElement, duringPlayback = false) {
  if (props.hasAudioHint === false) {
    hasAudio.value = false
    return
  }
  const anyEl = el as HTMLVideoElement & {
    audioTracks?: { length: number }
    mozHasAudio?: boolean
    webkitAudioDecodedByteCount?: number
  }
  if (anyEl.audioTracks && typeof anyEl.audioTracks.length === 'number') {
    hasAudio.value = anyEl.audioTracks.length > 0
    return
  }
  if (typeof anyEl.mozHasAudio === 'boolean') {
    hasAudio.value = anyEl.mozHasAudio
    return
  }
  if (duringPlayback && el.currentTime > 0.35 && typeof anyEl.webkitAudioDecodedByteCount === 'number') {
    if (anyEl.webkitAudioDecodedByteCount > 0) {
      hasAudio.value = true
    } else if (hasAudio.value === null) {
      hasAudio.value = false
    }
  }
}

function updateBuffered() {
  const el = videoEl.value
  if (!el || !el.duration || !el.buffered.length) {
    bufferedPercent.value = 0
    return
  }
  const end = el.buffered.end(el.buffered.length - 1)
  bufferedPercent.value = Math.min(100, Math.max(0, (end / el.duration) * 100))
}

function persistProgress(force = false) {
  const el = videoEl.value
  if (!el || !el.duration || !Number.isFinite(el.duration)) return
  const now = Date.now()
  if (!force && now - lastSavedAt < 1800) return
  lastSavedAt = now
  saveVideoProgress(storageKey.value, el.currentTime, el.duration)
  hasSavedBreakpoint.value = el.currentTime >= 1 && el.duration - el.currentTime >= 1.5
}

function onLoadedMetadata() {
  const el = videoEl.value
  if (!el) return
  duration.value = Number.isFinite(el.duration) ? el.duration : 0
  videoWidth.value = el.videoWidth || 0
  videoHeight.value = el.videoHeight || 0
  el.muted = muted.value
  if (!muted.value) {
    el.volume = volume.value
  }
  el.playbackRate = playbackRate.value
  el.loop = loop.value
  detectAudioTrack(el, false)
  updateBuffered()

  if (!restoredOnce && duration.value > 0) {
    restoredOnce = true
    if (pendingSeekTime !== null) {
      const target = Math.min(duration.value, Math.max(0, pendingSeekTime))
      pendingSeekTime = null
      el.currentTime = target
      currentTime.value = target
      restoredFrom.value = null
      persistProgress(true)
    } else {
      const saved = loadVideoProgress(storageKey.value)
      if (saved && saved.time >= 2 && saved.time < duration.value - 1.5) {
        el.currentTime = saved.time
        currentTime.value = saved.time
        restoredFrom.value = saved.time
        hasSavedBreakpoint.value = true
      } else {
        hasSavedBreakpoint.value = false
        primeFirstFramePreview(el)
      }
    }
  } else if (pendingSeekTime !== null && duration.value > 0) {
    const target = Math.min(duration.value, Math.max(0, pendingSeekTime))
    pendingSeekTime = null
    el.currentTime = target
    currentTime.value = target
    restoredFrom.value = null
    persistProgress(true)
  } else {
    primeFirstFramePreview(el)
  }
}

function primeFirstFramePreview(el: HTMLVideoElement) {
  if (hasRealPoster.value || previewPrimed || !el.paused) return
  if (el.readyState >= 2 && el.videoWidth > 0) {
    frameReady.value = true
    previewPrimed = true
    return
  }
  if (!Number.isFinite(el.duration) || el.duration <= 0) return
  previewPrimed = true
  previewSeekPending = true
  try {
    // Gently nudge the decoder to paint an initial preview frame while paused & silent
    const target = Math.min(0.1, Math.max(0.001, el.duration * 0.02))
    if (el.currentTime < target) {
      el.currentTime = target
    }
  } catch {
    previewSeekPending = false
  }
}

function onLoadedData() {
  const el = videoEl.value
  if (!el) return
  if (el.readyState >= 2 && el.videoWidth > 0) {
    frameReady.value = true
  }
  if (!hasRealPoster.value && !previewPrimed) {
    primeFirstFramePreview(el)
  }
}

function onVideoSeeked() {
  const el = videoEl.value
  if (previewSeekPending) {
    previewSeekPending = false
    if (el && el.readyState >= 2 && el.videoWidth > 0) {
      frameReady.value = true
    }
    return
  }
  onTimeUpdate()
}

function onTimeUpdate() {
  const el = videoEl.value
  if (!el) return
  if (!seeking.value) {
    if (shouldLoopBackToA(abLoop.value, el.currentTime)) {
      const start = abLoop.value.a!
      el.currentTime = start
      currentTime.value = start
      return
    }
    currentTime.value = el.currentTime
  }
  detectAudioTrack(el, playing.value)
  persistProgress(false)
}

function onPlay() {
  previewSeekPending = false
  frameReady.value = true
  playing.value = true
  ended.value = false
  restoredFrom.value = null
  scheduleHideControls()
}

function onPause() {
  playing.value = false
  window.clearTimeout(hideTimer)
  controlsVisible.value = pointerInside.value || isInteractionPinned.value
  persistProgress(true)
}

function onEnded() {
  if (abLoop.value.active && abLoop.value.a !== null && videoEl.value) {
    videoEl.value.currentTime = abLoop.value.a
    currentTime.value = abLoop.value.a
    void videoEl.value.play().catch(() => {
      playing.value = !videoEl.value?.paused
    })
    return
  }
  if (loop.value) return
  playing.value = false
  ended.value = true
  window.clearTimeout(hideTimer)
  controlsVisible.value = pointerInside.value || isInteractionPinned.value
  clearVideoProgress(storageKey.value)
  hasSavedBreakpoint.value = false
  restoredFrom.value = null
}

function togglePlay() {
  const el = videoEl.value
  if (!el) return
  speedMenuOpen.value = false
  settingsOpen.value = false
  volumeOpen.value = false
  closeNotePopover()
  if (el.paused || el.ended) {
    if (el.ended) el.currentTime = 0
    void el.play().catch(() => {
      playing.value = !el.paused
    })
  } else {
    el.pause()
  }
}

function seekBy(delta: number) {
  const el = videoEl.value
  if (!el || !duration.value) return
  const next = Math.min(duration.value, Math.max(0, el.currentTime + delta))
  el.currentTime = next
  currentTime.value = next
  restoredFrom.value = null
  persistProgress(true)
  revealControls()
  showFeedback(delta > 0 ? `+${delta}s` : `${delta}s`)
}

function resetProgress() {
  const el = videoEl.value
  if (!el) return
  el.currentTime = 0
  currentTime.value = 0
  restoredFrom.value = null
  abLoop.value = emptyAbLoop()
  clearVideoProgress(storageKey.value)
  hasSavedBreakpoint.value = false
  showFeedback('已重置至起点')
}

function applyVolume(nextVal: number) {
  const el = videoEl.value
  if (!el || effectiveNoAudio.value) return
  const clamped = Math.min(1, Math.max(0, nextVal))
  volume.value = clamped
  if (clamped > 0.005) {
    lastNonZeroVolume.value = clamped
    muted.value = false
    el.muted = false
  } else {
    muted.value = true
    el.muted = true
  }
  el.volume = clamped
}

function toggleMute() {
  const el = videoEl.value
  if (!el || effectiveNoAudio.value) return
  if (muted.value || volume.value === 0) {
    const target = lastNonZeroVolume.value > 0.05 ? lastNonZeroVolume.value : 0.85
    applyVolume(target)
  } else {
    lastNonZeroVolume.value = volume.value
    muted.value = true
    el.muted = true
  }
}

function volumeRatioFromClientX(clientX: number): number {
  const track = volumeTrackEl.value
  if (!track) return 0
  const rect = track.getBoundingClientRect()
  if (rect.width <= 0) return 0
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
}

function onVolumePointerDown(event: PointerEvent) {
  const track = volumeTrackEl.value
  if (!track || effectiveNoAudio.value) return
  event.preventDefault()
  volumeDragging.value = true
  try {
    track.setPointerCapture(event.pointerId)
  } catch {
    // Ignore pointer capture errors when pointer is synthetic or detached
  }
  applyVolume(volumeRatioFromClientX(event.clientX))
}

function onVolumePointerMove(event: PointerEvent) {
  if (!volumeDragging.value) return
  applyVolume(volumeRatioFromClientX(event.clientX))
}

function onVolumePointerUp(event: PointerEvent) {
  const track = volumeTrackEl.value
  if (volumeDragging.value) {
    volumeDragging.value = false
    if (track?.hasPointerCapture(event.pointerId)) {
      track.releasePointerCapture(event.pointerId)
    }
    scheduleHideControls()
  }
}

function onVolumeWrapLeave() {
  if (!volumeDragging.value) {
    volumeOpen.value = false
  }
}

function setSpeed(rate: number) {
  const el = videoEl.value
  playbackRate.value = rate
  if (el) el.playbackRate = rate
  speedMenuOpen.value = false
  showFeedback(`${rate}x 倍速`)
}

function toggleSpeedMenu() {
  settingsOpen.value = false
  closeNotePopover()
  speedMenuOpen.value = !speedMenuOpen.value
  revealControls()
}

function toggleSettingsPanel() {
  speedMenuOpen.value = false
  closeNotePopover()
  settingsOpen.value = !settingsOpen.value
  revealControls()
}

// Phase 2: A-B Loop controls
function handleAbStep() {
  const el = videoEl.value
  const now = el ? el.currentTime : currentTime.value
  const res = stepAbLoop(abLoop.value, now, duration.value)
  abLoop.value = res.state
  showFeedback(res.message)
  revealControls()
}

function handleSetAbA() {
  const el = videoEl.value
  const now = el ? el.currentTime : currentTime.value
  const res = setAbPointA(abLoop.value, now, duration.value)
  abLoop.value = res.state
  showFeedback(res.message)
}

function handleSetAbB() {
  const el = videoEl.value
  const now = el ? el.currentTime : currentTime.value
  const res = setAbPointB(abLoop.value, now, duration.value)
  abLoop.value = res.state
  showFeedback(res.message)
}

function handleClearAbLoop() {
  if (abLoop.value.a === null && abLoop.value.b === null && !abLoop.value.active) return
  abLoop.value = emptyAbLoop()
  showFeedback('已清除 A-B 循环')
}

// Phase 2: Timestamp Note & Frame Capture
function clearCapturedFrame() {
  if (capturedPreviewUrl.value) {
    URL.revokeObjectURL(capturedPreviewUrl.value)
    capturedPreviewUrl.value = null
  }
  capturedBlob.value = null
  capturedDimensions.value = null
}

function closeNotePopover() {
  if (!notePopoverOpen.value && !capturedPreviewUrl.value) return
  notePopoverOpen.value = false
  noteText.value = ''
  noteError.value = ''
  clearCapturedFrame()
  scheduleHideControls()
}

async function captureCurrentFrameForNote() {
  const el = videoEl.value
  if (!el || capturingFrame.value) return
  capturingFrame.value = true
  noteError.value = ''
  try {
    const result = await captureVideoFrame(el, {
      flipH: flipH.value,
      flipV: flipV.value,
      rotation: rotation.value,
    })
    clearCapturedFrame()
    capturedBlob.value = result.blob
    capturedPreviewUrl.value = URL.createObjectURL(result.blob)
    capturedDimensions.value = { width: result.width, height: result.height }
  } catch (err) {
    noteError.value = err instanceof Error ? err.message : '截取当前帧失败'
  } finally {
    capturingFrame.value = false
  }
}

async function openNotePopover(withCapture = false) {
  if (!canSaveNotes.value) {
    showFeedback('导入到本地后可记时间戳笔记')
    return
  }
  speedMenuOpen.value = false
  settingsOpen.value = false
  volumeOpen.value = false

  const el = videoEl.value
  if (el && !el.paused) {
    el.pause()
  }
  noteTimestamp.value = el ? el.currentTime : currentTime.value
  noteError.value = ''
  if (!notePopoverOpen.value) {
    noteText.value = ''
    clearCapturedFrame()
    notePopoverOpen.value = true
  }
  revealControls()

  if (withCapture) {
    await captureCurrentFrameForNote()
  }
  await nextTick()
  noteInputEl.value?.focus()
}

async function saveTimestampNote() {
  if (!props.onAppendNote || noteSaving.value) return
  const text = noteText.value.trim()
  const blob = capturedBlob.value
  if (!text && !blob) {
    noteError.value = '请输入笔记内容或截取当前画面'
    return
  }

  noteSaving.value = true
  noteError.value = ''
  try {
    let imageUrl: string | null = null
    if (blob) {
      const stamp = formatVideoTime(noteTimestamp.value).replace(/:/g, '-')
      const ext = blob.type === 'image/png' ? 'png' : 'jpg'
      imageUrl = await uploadMedia(blob, `video-frame-${stamp}.${ext}`)
      if (!imageUrl) {
        noteError.value = '截图上传失败，请检查本地服务连接后重试'
        return
      }
    }

    const md = buildVideoTimestampNoteMarkdown({
      time: noteTimestamp.value,
      text,
      imageUrl,
      videoIndex: props.videoIndex,
      videoCount: props.videoCount,
    })
    props.onAppendNote(md)
    closeNotePopover()
    showFeedback(imageUrl ? '已保存截图与时间戳笔记' : '已保存时间戳笔记')
  } finally {
    noteSaving.value = false
  }
}

function onNoteKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeNotePopover()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    void saveTimestampNote()
  }
}

function triggerSeekPulse() {
  seekPulse.value = true
  window.clearTimeout(seekPulseTimer)
  seekPulseTimer = window.setTimeout(() => {
    seekPulse.value = false
  }, 950)
}

function onVideoSeekEvent(event: Event) {
  const detail = (event as CustomEvent<VideoSeekDetail>).detail
  if (!detail || typeof detail.time !== 'number' || !Number.isFinite(detail.time)) return
  const targetIdx = typeof detail.videoIndex === 'number' ? detail.videoIndex : 0
  const matches =
    targetIdx === props.videoIndex ||
    (props.videoIndex === 0 && targetIdx >= props.videoCount)
  if (!matches) return

  const el = videoEl.value
  const safeTime = Math.max(0, detail.time)
  playerEl.value?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  triggerSeekPulse()

  if (el && duration.value > 0) {
    const clamped = Math.min(duration.value, safeTime)
    el.currentTime = clamped
    currentTime.value = clamped
    restoredFrom.value = null
    persistProgress(true)
  } else {
    pendingSeekTime = safeTime
  }

  revealControls()
  showFeedback(`已跳转至 ${formatVideoTime(safeTime)}`)
}

// Phase 2: Subtitle & Transcript handlers
async function loadTrackCues(track: SubtitleTrackItem | null) {
  if (subtitleAbortCtrl) {
    subtitleAbortCtrl.abort()
    subtitleAbortCtrl = null
  }
  if (!track?.src) {
    cues.value = []
    return
  }
  const ctrl = new AbortController()
  subtitleAbortCtrl = ctrl
  subtitleError.value = ''
  try {
    const loaded = await fetchSubtitleTrackCues(track.src, ctrl.signal)
    if (ctrl.signal.aborted) return
    cues.value = loaded
  } catch (err) {
    if (ctrl.signal.aborted) return
    cues.value = []
    subtitleError.value = err instanceof Error ? err.message : '字幕加载失败'
  } finally {
    if (subtitleAbortCtrl === ctrl) {
      subtitleAbortCtrl = null
    }
  }
}

function toggleSubtitles() {
  if (!localTracks.value.length) {
    settingsOpen.value = true
    revealControls()
    showFeedback('请先导入 .srt / .vtt 字幕')
    return
  }
  subtitlesEnabled.value = !subtitlesEnabled.value
  showFeedback(subtitlesEnabled.value ? '已开启字幕' : '已关闭字幕')
}

function selectSubtitleTrack(idx: number) {
  if (idx < 0 || idx >= localTracks.value.length) return
  activeTrackIndex.value = idx
  subtitlesEnabled.value = true
  void loadTrackCues(localTracks.value[idx])
  showFeedback(`字幕：${localTracks.value[idx].label}`)
}

function toggleTranscriptPanel() {
  transcriptOpen.value = !transcriptOpen.value
  if (transcriptOpen.value) {
    void nextTick(() => scrollActiveCueIntoTranscript())
  }
}

function scrollActiveCueIntoTranscript() {
  const idx = activeCueIndex.value
  const list = transcriptListEl.value
  if (!transcriptOpen.value || idx < 0 || !list) return
  const row = list.querySelector(`[data-cue-index="${idx}"]`) as HTMLElement | null
  if (!row) return
  const rowTop = row.offsetTop
  const rowBottom = rowTop + row.offsetHeight
  const viewTop = list.scrollTop
  const viewBottom = viewTop + list.clientHeight
  if (rowTop < viewTop + 12 || rowBottom > viewBottom - 12) {
    list.scrollTo({
      top: Math.max(0, rowTop - list.clientHeight * 0.35),
      behavior: 'smooth',
    })
  }
}

function seekToCue(cue: SubtitleCue) {
  const el = videoEl.value
  if (!el) return
  const target = duration.value > 0 ? Math.min(duration.value, Math.max(0, cue.start)) : Math.max(0, cue.start)
  el.currentTime = target
  currentTime.value = target
  restoredFrom.value = null
  persistProgress(true)
  // Strictly respect current muted state — never unmute on cue jump
  showFeedback(`已跳转至 ${formatVideoTime(target)}`)
}

function triggerSubtitleUpload() {
  if (!canManageSubtitles.value || subtitleUploading.value) return
  subtitleError.value = ''
  subtitleFileInputEl.value?.click()
}

async function onSubtitleFileSelected(event: Event) {
  const input = event.target as HTMLInputElement | null
  const file = input?.files?.[0]
  if (input) input.value = ''
  if (!file || !props.sourceId || !props.pageId) return

  subtitleUploading.value = true
  subtitleError.value = ''
  try {
    const content = await file.text()
    const res = await uploadChapterSubtitle(props.sourceId, props.pageId, {
      filename: file.name,
      content,
    })
    localTracks.value = [res.track]
    activeTrackIndex.value = 0
    cues.value = res.cues
    subtitlesEnabled.value = true
    showFeedback(`已导入字幕（${res.cueCount} 条）`)
  } catch (err) {
    subtitleError.value = err instanceof Error ? err.message : '导入字幕失败'
  } finally {
    subtitleUploading.value = false
  }
}

async function handleClearSubtitles() {
  if (!props.sourceId || !props.pageId || subtitleClearing.value) return
  subtitleClearing.value = true
  subtitleError.value = ''
  try {
    await deleteChapterSubtitle(props.sourceId, props.pageId)
    localTracks.value = []
    activeTrackIndex.value = 0
    cues.value = []
    subtitlesEnabled.value = false
    transcriptQuery.value = ''
    showFeedback('已清除字幕')
  } catch (err) {
    subtitleError.value = err instanceof Error ? err.message : '清除字幕失败'
  } finally {
    subtitleClearing.value = false
  }
}

watch(activeCueIndex, () => {
  if (transcriptOpen.value && !transcriptQuery.value.trim()) {
    scrollActiveCueIntoTranscript()
  }
})

function toggleFlipH() {
  flipH.value = !flipH.value
  showFeedback(flipH.value ? '已开启水平镜像' : '已关闭水平镜像')
}

function toggleFlipV() {
  flipV.value = !flipV.value
  showFeedback(flipV.value ? '已开启垂直反转' : '已关闭垂直反转')
}

function setRotation(deg: (typeof ROTATIONS)[number]) {
  rotation.value = deg
  showFeedback(deg === 0 ? '画面已回正' : `画面旋转 ${deg}°`)
}

function toggleLoop() {
  loop.value = !loop.value
  if (videoEl.value) videoEl.value.loop = loop.value
  showFeedback(loop.value ? '已开启循环播放' : '已关闭循环播放')
}

function setObjectFit(mode: 'contain' | 'cover') {
  objectFit.value = mode
  showFeedback(mode === 'cover' ? '画面铺满' : '画面适应')
}

function toggleEyeCare() {
  eyeCare.value = !eyeCare.value
  showFeedback(eyeCare.value ? '已开启柔光护眼' : '已关闭柔光护眼')
}

function resetAllSettings() {
  flipH.value = false
  flipV.value = false
  rotation.value = 0
  loop.value = false
  abLoop.value = emptyAbLoop()
  objectFit.value = 'contain'
  eyeCare.value = false
  brightness.value = 100
  contrast.value = 100
  playbackRate.value = 1
  if (videoEl.value) {
    videoEl.value.loop = false
    videoEl.value.playbackRate = 1
  }
  showFeedback('已恢复默认设置')
}

async function togglePip() {
  const el = videoEl.value
  if (!el || !pipSupported.value) return
  try {
    if (document.pictureInPictureElement === el) {
      await document.exitPictureInPicture()
    } else {
      await el.requestPictureInPicture()
    }
  } catch {
    // Ignore PiP rejection
  }
}

async function toggleFullscreen() {
  const container = playerEl.value
  if (!container) return
  try {
    if (document.fullscreenElement === container) {
      await document.exitFullscreen()
    } else if (container.requestFullscreen) {
      await container.requestFullscreen()
    }
  } catch {
    // Ignore fullscreen rejection
  }
}

function ratioFromClientX(clientX: number): number {
  const track = progressEl.value
  if (!track) return 0
  const rect = track.getBoundingClientRect()
  if (rect.width <= 0) return 0
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
}

function clampTipX(ratio: number, trackWidth: number): number {
  const pad = 28
  return Math.min(Math.max(pad, ratio * trackWidth), Math.max(pad, trackWidth - pad))
}

function applySeekRatio(ratio: number) {
  const el = videoEl.value
  if (!el || !duration.value) return
  const next = ratio * duration.value
  if (abLoop.value.active && abLoop.value.b !== null && next > abLoop.value.b + 0.15) {
    abLoop.value = emptyAbLoop()
    showFeedback('已拖出区间，清除 A-B 循环')
  }
  el.currentTime = next
  currentTime.value = next
  restoredFrom.value = null
}

function onProgressPointerDown(event: PointerEvent) {
  const track = progressEl.value
  if (!track || !duration.value) return
  event.preventDefault()
  seeking.value = true
  try {
    track.setPointerCapture(event.pointerId)
  } catch {
    // Ignore pointer capture errors when pointer is synthetic or detached
  }
  const ratio = ratioFromClientX(event.clientX)
  applySeekRatio(ratio)
  hoverRatio.value = ratio
  hoverPixelX.value = clampTipX(ratio, track.clientWidth)
}

function onProgressPointerMove(event: PointerEvent) {
  const track = progressEl.value
  if (!track || !duration.value) return
  const ratio = ratioFromClientX(event.clientX)
  hoverRatio.value = ratio
  hoverPixelX.value = clampTipX(ratio, track.clientWidth)
  if (seeking.value) {
    applySeekRatio(ratio)
  }
}

function onProgressPointerUp(event: PointerEvent) {
  const track = progressEl.value
  if (seeking.value) {
    seeking.value = false
    if (track?.hasPointerCapture(event.pointerId)) {
      track.releasePointerCapture(event.pointerId)
    }
    if (!progressHovering.value) {
      hoverRatio.value = null
    }
    persistProgress(true)
    scheduleHideControls()
  }
}

function onProgressEnter() {
  progressHovering.value = true
}

function onProgressLeave() {
  progressHovering.value = false
  if (!seeking.value) {
    hoverRatio.value = null
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const tag = (event.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA') return
  switch (event.key) {
    case ' ':
    case 'k':
    case 'K':
      event.preventDefault()
      togglePlay()
      break
    case 'ArrowLeft':
      event.preventDefault()
      seekBy(-10)
      break
    case 'ArrowRight':
      event.preventDefault()
      seekBy(10)
      break
    case 'm':
    case 'M':
      event.preventDefault()
      toggleMute()
      break
    case 'f':
    case 'F':
      event.preventDefault()
      void toggleFullscreen()
      break
    case 'Escape':
      speedMenuOpen.value = false
      settingsOpen.value = false
      volumeOpen.value = false
      closeNotePopover()
      break
  }
}

function onFullscreenChange() {
  isFullscreen.value = document.fullscreenElement === playerEl.value
}

function onDocumentClick(event: MouseEvent) {
  const target = event.target as Element | null
  if (target && typeof target.closest === 'function' && target.closest('.ll-vp-settings-panel, .ll-vp-note-popover')) {
    return
  }
  if (!playerEl.value || !target || !playerEl.value.contains(target)) {
    speedMenuOpen.value = false
    settingsOpen.value = false
    volumeOpen.value = false
    closeNotePopover()
    if (!pointerInside.value && !seeking.value && !volumeDragging.value) {
      controlsVisible.value = false
    }
  }
}

onMounted(() => {
  document.addEventListener('fullscreenchange', onFullscreenChange)
  document.addEventListener('click', onDocumentClick)
  window.addEventListener(VIDEO_SEEK_EVENT, onVideoSeekEvent)
  window.addEventListener('ll:close-mobile-overlay', onCloseMobileOverlay)
  if (activeTrack.value) {
    void loadTrackCues(activeTrack.value)
  }
})

onBeforeUnmount(() => {
  if (subtitleAbortCtrl) {
    subtitleAbortCtrl.abort()
    subtitleAbortCtrl = null
  }
  persistProgress(true)
  clearCapturedFrame()
  abLoop.value = emptyAbLoop()
  window.clearTimeout(hideTimer)
  window.clearTimeout(feedbackTimer)
  window.clearTimeout(seekPulseTimer)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  document.removeEventListener('click', onDocumentClick)
  window.removeEventListener(VIDEO_SEEK_EVENT, onVideoSeekEvent)
  window.removeEventListener('ll:close-mobile-overlay', onCloseMobileOverlay)
  const el = videoEl.value
  if (el) {
    try {
      el.pause()
    } catch {
      // Ignore pause errors during teardown
    }
    if (typeof document !== 'undefined' && document.pictureInPictureElement === el) {
      void document.exitPictureInPicture().catch(() => {})
    }
    if (typeof document !== 'undefined' && document.fullscreenElement === playerEl.value) {
      void document.exitFullscreen().catch(() => {})
    }
    el.removeAttribute('src')
    el.querySelectorAll('source').forEach(s => s.remove())
    try {
      el.load()
    } catch {
      // Ignore load errors during teardown
    }
  }
})
</script>

<template>
  <div
    ref="playerEl"
    class="ll-video-player"
    :class="{
      'is-playing': playing,
      'is-fullscreen': isFullscreen,
      'is-seeking': seeking,
      'is-seek-pulse': seekPulse,
      'controls-hidden': !bottomControlsVisible,
    }"
    :style="containerMaxWidth ? { maxWidth: containerMaxWidth } : undefined"
    tabindex="0"
    role="region"
    aria-label="自定义视频播放器"
    data-snapshot-ui="video"
    @pointerenter="onPlayerPointerEnter"
    @mousemove="onPlayerPointerMove"
    @pointerleave="onPlayerPointerLeave"
    @mouseleave="onPlayerPointerLeave"
    @keydown="onKeydown"
  >
    <div
      ref="stageEl"
      class="ll-video-stage"
      :class="{ 'no-real-poster': !hasRealPoster && !frameReady && !playing }"
      :style="{ aspectRatio: aspectRatioStyle }"
    >
      <video
        ref="videoEl"
        class="ll-video-el"
        :style="videoStyle"
        :poster="effectivePoster"
        :muted="muted"
        :loop="loop"
        preload="metadata"
        playsinline
        @pointerdown="onVideoPointerDown"
        @click="onVideoClick"
        @dblclick="toggleFullscreen"
        @loadedmetadata="onLoadedMetadata"
        @loadeddata="onLoadedData"
        @timeupdate="onTimeUpdate"
        @seeked="onVideoSeeked"
        @progress="updateBuffered"
        @play="onPlay"
        @pause="onPause"
        @ended="onEnded"
        @waiting="loading = true"
        @canplay="loading = false"
      >
        <source v-for="(s, idx) in sources" :key="idx" :src="s.src" :type="s.type || undefined" />
      </video>

      <!-- Top Floating Metadata, Active Settings & Resume Pill (absolute: zero layout shift) -->
      <div
        class="ll-video-top-overlay"
        :class="{ visible: topOverlayVisible }"
      >
        <div class="ll-video-badges">
          <span v-if="qualityBadgeText" class="ll-video-pill ll-video-res-badge" title="视频分辨率与清晰度">
            {{ qualityBadgeText }}
          </span>
          <span
            v-if="effectiveNoAudio"
            class="ll-video-pill ll-video-no-audio-badge"
            title="当前视频为纯视频轨（不含音频），播放无声属正常现象"
          >
            无音轨
          </span>
          <span
            v-for="badge in activeSettingBadges"
            :key="badge"
            class="ll-video-pill ll-video-setting-badge"
          >
            {{ badge }}
          </span>
        </div>

        <div v-if="restoredFrom !== null" class="ll-video-pill ll-video-resume-pill" role="status">
          <span>已恢复至 {{ formatVideoTime(restoredFrom) }}</span>
          <button type="button" class="ll-video-resume-reset" @click.stop="resetProgress">
            从头播放
          </button>
        </div>
      </div>

      <!-- Center Feedback Toast / Play Button -->
      <div v-if="seekFeedback" class="ll-video-feedback" aria-live="polite">{{ seekFeedback }}</div>
      <div v-else-if="loading" class="ll-video-spinner" aria-label="视频加载中" />
      <button
        v-if="!playing && !loading"
        type="button"
        class="ll-video-center-play"
        aria-label="播放视频"
        @click.stop="togglePlay"
      >
        <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true">
          <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14z" />
        </svg>
      </button>

      <!-- Custom Subtitle Overlay (above control bar, smoothly adjusts on hide) -->
      <div
        v-if="activeCueText"
        class="ll-video-subtitle-overlay"
        :class="{ 'above-controls': bottomControlsVisible }"
        data-testid="video-subtitle-overlay"
        aria-live="polite"
      >
        <span class="ll-video-subtitle-text">{{ activeCueText }}</span>
      </div>

      <!-- Bottom Frosted Control Bar (absolute: zero layout shift) -->
      <div class="ll-video-controls" @click.stop>
        <!-- Seek Bar with Dynamic Scrubber Thumb -->
        <div
          ref="progressEl"
          class="ll-video-progress"
          :class="{ 'is-seeking': seeking, 'is-hovering': progressHovering }"
          role="slider"
          aria-label="播放进度"
          :aria-valuemin="0"
          :aria-valuemax="Math.round(duration)"
          :aria-valuenow="Math.round(currentTime)"
          @pointerenter="onProgressEnter"
          @pointerdown="onProgressPointerDown"
          @pointermove="onProgressPointerMove"
          @pointerup="onProgressPointerUp"
          @pointercancel="onProgressPointerUp"
          @lostpointercapture="onProgressPointerUp"
          @pointerleave="onProgressLeave"
        >
          <div class="ll-video-progress-track">
            <div class="ll-video-progress-buffered" :style="{ width: bufferedPercent + '%' }" />
            <div
              v-if="abRangeStyle"
              class="ll-video-ab-range"
              data-testid="video-ab-range"
              :style="abRangeStyle"
            />
            <div class="ll-video-progress-played" :style="{ width: playedPercent + '%' }" />
            <div
              v-if="abStartPercent !== null"
              class="ll-video-ab-marker is-a"
              data-testid="video-ab-marker-a"
              :style="{ left: abStartPercent + '%' }"
              aria-hidden="true"
            >
              <span class="ll-video-ab-tag">A</span>
            </div>
            <div
              v-if="abEndPercent !== null"
              class="ll-video-ab-marker is-b"
              data-testid="video-ab-marker-b"
              :style="{ left: abEndPercent + '%' }"
              aria-hidden="true"
            >
              <span class="ll-video-ab-tag">B</span>
            </div>
            <div class="ll-video-progress-thumb" :style="{ left: playedPercent + '%' }">
              <span class="ll-video-thumb-core" />
            </div>
          </div>
          <div
            v-if="hoverRatio !== null && hoverTimeText"
            class="ll-video-hover-tip"
            :class="{ 'is-seeking': seeking }"
            :style="{ left: hoverPixelX + 'px' }"
          >
            {{ hoverTimeText }}
          </div>
        </div>

        <!-- Controls Row -->
        <div class="ll-video-bar">
          <div class="ll-video-bar-left">
            <button
              type="button"
              class="ll-vp-btn"
              :aria-label="playing ? '暂停' : '播放'"
              :title="playing ? '暂停 (Space)' : '播放 (Space)'"
              @click="togglePlay"
            >
              <svg v-if="playing" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <rect x="6" y="5" width="4" height="14" rx="1" />
                <rect x="14" y="5" width="4" height="14" rx="1" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14z" />
              </svg>
            </button>

            <button
              type="button"
              class="ll-vp-btn ll-vp-skip-btn"
              aria-label="快退 10 秒"
              title="快退 10 秒 (←)"
              @click="seekBy(-10)"
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5" />
              </svg>
              <span class="ll-vp-skip-num">10</span>
            </button>

            <button
              type="button"
              class="ll-vp-btn ll-vp-skip-btn"
              aria-label="快进 10 秒"
              title="快进 10 秒 (→)"
              @click="seekBy(10)"
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
              <span class="ll-vp-skip-num">10</span>
            </button>

            <!-- Volume / No-Audio Control with Dynamic Thumb Slider -->
            <div
              class="ll-vp-volume-wrap"
              @mouseenter="!effectiveNoAudio && !isTouchMode && (volumeOpen = true)"
              @mouseleave="!isTouchMode && onVolumeWrapLeave()"
            >
              <button
                type="button"
                class="ll-vp-btn"
                :class="{ 'is-disabled': effectiveNoAudio, 'is-active': volumeOpen && isTouchMode }"
                :disabled="effectiveNoAudio"
                :aria-expanded="isTouchMode ? volumeOpen : undefined"
                :aria-label="effectiveNoAudio ? '视频无音轨' : (isTouchMode ? '展开或收起音量控制' : (muted || volume === 0 ? '取消静音' : '静音'))"
                :title="effectiveNoAudio ? '该视频为纯视频轨（无音频）' : (isTouchMode ? '音量调节' : (muted || volume === 0 ? '取消静音 (M)' : '静音 (M)'))"
                @pointerdown="onVolumeButtonPointerDown"
                @click="onVolumeButtonClick"
              >
                <svg v-if="effectiveNoAudio || muted || volume === 0" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M11 5 6 9H2v6h4l5 4V5z" />
                  <line x1="22" y1="9" x2="16" y2="15" />
                  <line x1="16" y1="9" x2="22" y2="15" />
                </svg>
                <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M11 5 6 9H2v6h4l5 4V5z" />
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                  <path v-if="volume > 0.5" d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                </svg>
              </button>
              <div v-if="!effectiveNoAudio && (volumeOpen || volumeDragging)" class="ll-vp-volume-popover">
                <button
                  v-if="isTouchMode"
                  type="button"
                  class="ll-vp-btn ll-vp-volume-mute-mini"
                  :aria-label="muted || volume === 0 ? '取消静音' : '静音'"
                  @click.stop="toggleMute"
                >
                  {{ muted || volume === 0 ? '取消静音' : '静音' }}
                </button>
                <div
                  ref="volumeTrackEl"
                  class="ll-vp-volume-bar"
                  :class="{ 'is-dragging': volumeDragging }"
                  role="slider"
                  aria-label="音量调节"
                  :aria-valuemin="0"
                  :aria-valuemax="100"
                  :aria-valuenow="volumePercent"
                  @pointerdown="onVolumePointerDown"
                  @pointermove="onVolumePointerMove"
                  @pointerup="onVolumePointerUp"
                  @pointercancel="onVolumePointerUp"
                  @lostpointercapture="onVolumePointerUp"
                >
                  <div class="ll-vp-volume-rail">
                    <div class="ll-vp-volume-fill" :style="{ width: volumePercent + '%' }" />
                    <div class="ll-vp-volume-thumb" :style="{ left: volumePercent + '%' }" />
                  </div>
                </div>
                <span class="ll-vp-volume-val">{{ volumePercent }}%</span>
              </div>
            </div>

            <span class="ll-vp-time" aria-label="播放时间">
              <span>{{ formatVideoTime(currentTime) }}</span>
              <span class="ll-vp-time-sep">/</span>
              <span>{{ formatVideoTime(duration) }}</span>
            </span>
          </div>

          <div class="ll-video-bar-right">
            <!-- A-B Loop Controls -->
            <div class="ll-vp-ab-group">
              <button
                type="button"
                class="ll-vp-btn ll-vp-text-btn ll-vp-ab-btn"
                :class="{
                  'is-pending': abLoop.a !== null && !abLoop.active,
                  'is-active': abLoop.active,
                }"
                data-testid="video-ab-btn"
                :aria-pressed="abLoop.active"
                :aria-label="abButtonTitle"
                :title="abButtonTitle"
                @click="handleAbStep"
              >
                {{ abButtonLabel }}
              </button>
              <button
                v-if="abLoop.a !== null"
                type="button"
                class="ll-vp-btn ll-vp-ab-clear"
                data-testid="video-ab-clear-btn"
                aria-label="清除 A-B 循环"
                title="清除 A-B 循环"
                @click="handleClearAbLoop"
              >
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            <!-- Timestamp Note & Screenshot Popover -->
            <div v-if="canSaveNotes" class="ll-vp-menu-wrap">
              <button
                type="button"
                class="ll-vp-btn ll-vp-study-btn"
                :class="{ 'is-active': notePopoverOpen }"
                data-testid="video-note-btn"
                :aria-expanded="notePopoverOpen"
                aria-label="记录时间戳笔记"
                title="记笔记 / 插入时间戳"
                @click="notePopoverOpen ? closeNotePopover() : void openNotePopover(false)"
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                </svg>
              </button>

              <button
                type="button"
                class="ll-vp-btn ll-vp-study-btn ll-vp-capture-btn"
                :disabled="capturingFrame"
                data-testid="video-capture-btn"
                aria-label="截取当前帧插入笔记"
                title="截取当前帧插入笔记"
                @click="void openNotePopover(true)"
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <circle cx="12" cy="13" r="4" />
                </svg>
              </button>

              <Teleport :to="isFullscreen && playerEl ? playerEl : 'body'" :disabled="!isMobileViewport">
                <div
                  v-if="notePopoverOpen"
                  class="ll-vp-sheet-backdrop"
                  @click.stop="closeNotePopover"
                />
                <div
                  v-if="notePopoverOpen"
                  class="ll-vp-note-popover"
                  :style="noteDragStyle"
                  data-testid="video-note-popover"
                  role="dialog"
                  aria-label="记录视频时间戳笔记"
                  @click.stop
                  @keydown="onNoteKeydown"
                >
                <div class="mobile-sheet-grabber-wrap" @pointerdown="onNoteSheetDrag">
                  <span class="mobile-sheet-grabber" aria-hidden="true" />
                </div>
                <div class="ll-vp-note-head" @pointerdown="onNoteSheetDrag">
                  <span class="ll-vp-note-ts">
                    <span class="ll-ts-icon" aria-hidden="true">▶</span>
                    <span>{{ noteTimestampBadge }}</span>
                  </span>
                  <span class="ll-vp-note-sub">已暂停 · 保存至本章学习笔记</span>
                  <button
                    type="button"
                    class="ll-vp-note-close"
                    aria-label="关闭笔记浮层"
                    title="关闭 (Esc)"
                    @click="closeNotePopover"
                  >
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>

                <textarea
                  ref="noteInputEl"
                  v-model="noteText"
                  class="ll-vp-note-textarea"
                  data-testid="video-note-input"
                  rows="3"
                  placeholder="记下此刻要点、疑问或公式… (⌘/Ctrl+Enter 保存)"
                />

                <div v-if="capturedPreviewUrl" class="ll-vp-note-preview" data-testid="video-note-preview">
                  <img :src="capturedPreviewUrl" alt="当前视频帧预览" class="ll-vp-note-thumb" />
                  <div class="ll-vp-note-preview-meta">
                    <span v-if="capturedDimensions" class="ll-vp-note-dims">
                      当前帧 · {{ capturedDimensions.width }}×{{ capturedDimensions.height }}
                    </span>
                    <div class="ll-vp-note-preview-actions">
                      <button
                        type="button"
                        class="ll-vp-mini-btn"
                        :disabled="capturingFrame || noteSaving"
                        @click="void captureCurrentFrameForNote()"
                      >
                        重截
                      </button>
                      <button
                        type="button"
                        class="ll-vp-mini-btn is-danger"
                        :disabled="noteSaving"
                        @click="clearCapturedFrame"
                      >
                        移除
                      </button>
                    </div>
                  </div>
                </div>
                <div v-else class="ll-vp-note-attach-row">
                  <button
                    type="button"
                    class="ll-vp-attach-btn"
                    data-testid="video-note-capture-btn"
                    :disabled="capturingFrame || noteSaving"
                    @click="void captureCurrentFrameForNote()"
                  >
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="4" />
                    </svg>
                    <span>{{ capturingFrame ? '正在截取当前帧…' : '附带当前帧截图' }}</span>
                  </button>
                </div>

                <p v-if="noteError" class="ll-vp-note-error" role="alert">{{ noteError }}</p>

                <div class="ll-vp-note-footer">
                  <button
                    type="button"
                    class="ll-vp-note-cancel"
                    :disabled="noteSaving"
                    @click="closeNotePopover"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="ll-vp-note-save"
                    data-testid="video-note-save-btn"
                    :disabled="noteSaving || capturingFrame || (!noteText.trim() && !capturedBlob)"
                    @click="void saveTimestampNote()"
                  >
                    {{ noteSaving ? '保存中…' : '保存到笔记' }}
                  </button>
                </div>
                </div>
              </Teleport>
            </div>

            <button
              v-if="currentTime >= 1 || hasSavedBreakpoint"
              type="button"
              class="ll-vp-btn ll-vp-text-btn ll-vp-reset-btn"
              aria-label="从头播放并清除断点"
              title="从头播放并清除断点记忆"
              @click="resetProgress"
            >
              重置
            </button>

            <!-- Subtitle Toggle (CC) -->
            <button
              v-if="localTracks.length > 0 || canManageSubtitles"
              type="button"
              class="ll-vp-btn ll-vp-text-btn ll-vp-cc-btn"
              :class="{ 'is-active': subtitlesEnabled && hasSubtitles }"
              data-testid="video-cc-btn"
              :aria-pressed="subtitlesEnabled && hasSubtitles"
              :aria-label="localTracks.length ? (subtitlesEnabled ? '关闭字幕' : '开启字幕') : '导入字幕'"
              :title="localTracks.length ? (subtitlesEnabled ? '关闭字幕' : '开启字幕') : '在设置中导入字幕'"
              @click="toggleSubtitles"
            >
              CC
            </button>

            <!-- Transcript Panel Toggle -->
            <button
              v-if="localTracks.length > 0 || canManageSubtitles"
              type="button"
              class="ll-vp-btn ll-vp-text-btn ll-vp-transcript-btn"
              :class="{ 'is-active': transcriptOpen }"
              data-testid="video-transcript-btn"
              :aria-expanded="transcriptOpen"
              aria-label="展开或收起字幕逐字稿"
              title="字幕逐字稿"
              @click="toggleTranscriptPanel"
            >
              逐字稿
            </button>

            <!-- Speed Menu -->
            <div class="ll-vp-menu-wrap">
              <button
                type="button"
                class="ll-vp-btn ll-vp-text-btn"
                :aria-expanded="speedMenuOpen"
                aria-label="切换播放倍速"
                title="播放倍速"
                @click="toggleSpeedMenu"
              >
                {{ playbackRate === 1 ? '1x' : `${playbackRate}x` }}
              </button>
              <div v-if="speedMenuOpen" class="ll-vp-speed-menu" role="menu" aria-label="倍速选项">
                <button
                  v-for="rate in SPEEDS"
                  :key="rate"
                  type="button"
                  role="menuitemradio"
                  class="ll-vp-speed-item"
                  :class="{ active: playbackRate === rate }"
                  :aria-checked="playbackRate === rate"
                  @click="setSpeed(rate)"
                >
                  {{ rate }}x
                </button>
              </div>
            </div>

            <!-- Extended Settings Panel -->
            <div class="ll-vp-menu-wrap">
              <button
                type="button"
                class="ll-vp-btn ll-vp-settings-btn"
                :class="{ 'is-active': settingsOpen || hasCustomSettings }"
                :aria-expanded="settingsOpen"
                aria-label="播放器设置"
                title="画面与播放设置"
                @click="toggleSettingsPanel"
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
                <span v-if="hasCustomSettings" class="ll-vp-settings-dot" aria-hidden="true" />
              </button>

              <Teleport :to="isFullscreen && playerEl ? playerEl : 'body'" :disabled="!isMobileViewport">
                <div
                  v-if="settingsOpen"
                  class="ll-vp-sheet-backdrop"
                  @click.stop="settingsOpen = false"
                />
                <div
                  v-if="settingsOpen"
                  class="ll-vp-settings-panel"
                  :style="settingsDragStyle"
                  data-testid="video-settings-panel"
                  role="dialog"
                  aria-label="播放设置"
                  @click.stop
                >
                <div class="mobile-sheet-grabber-wrap" @pointerdown="onSettingsSheetDrag">
                  <span class="mobile-sheet-grabber" aria-hidden="true" />
                </div>
                <div class="ll-vp-settings-head" @pointerdown="onSettingsSheetDrag">
                  <span class="ll-vp-settings-title">播放设置</span>
                  <div class="ll-vp-settings-head-actions">
                    <button
                      type="button"
                      class="ll-vp-settings-reset"
                      data-testid="video-settings-reset"
                      :disabled="!hasCustomSettings"
                      @click="resetAllSettings"
                    >
                      恢复默认
                    </button>
                    <button
                      type="button"
                      class="ll-vp-note-close ll-vp-settings-close"
                      aria-label="关闭播放设置"
                      title="关闭 (Esc)"
                      @click="settingsOpen = false"
                    >
                      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                </div>

                <div class="ll-vp-settings-body">
                  <!-- Mobile Quick Actions (visible on narrow screens) -->
                  <div class="ll-vp-settings-section ll-vp-mobile-quick">
                    <span class="ll-vp-section-label">快捷操作</span>
                    <div class="ll-vp-toggle-row">
                      <button type="button" class="ll-vp-chip" @click="seekBy(-10)">快退 10s</button>
                      <button type="button" class="ll-vp-chip" @click="seekBy(10)">快进 10s</button>
                      <button
                        v-if="localTracks.length > 0 || canManageSubtitles"
                        type="button"
                        class="ll-vp-chip"
                        :class="{ active: transcriptOpen }"
                        @click="toggleTranscriptPanel(); settingsOpen = false"
                      >
                        逐字稿
                      </button>
                    </div>
                  </div>

                  <!-- 画面变换 -->
                  <div class="ll-vp-settings-section">
                    <span class="ll-vp-section-label">画面变换</span>
                    <div class="ll-vp-toggle-row">
                      <button
                        type="button"
                        class="ll-vp-chip"
                        :class="{ active: flipH }"
                        :aria-pressed="flipH"
                        @click="toggleFlipH"
                      >
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M12 3v18" />
                          <path d="M8 7 3 12l5 5V7z" />
                          <path d="m16 7 5 5-5 5V7z" />
                        </svg>
                        <span>水平反转</span>
                      </button>
                      <button
                        type="button"
                        class="ll-vp-chip"
                        :class="{ active: flipV }"
                        :aria-pressed="flipV"
                        @click="toggleFlipV"
                      >
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M3 12h18" />
                          <path d="m7 8 5-5 5 5H7z" />
                          <path d="m7 16 5 5 5-5H7z" />
                        </svg>
                        <span>垂直反转</span>
                      </button>
                    </div>
                    <div class="ll-vp-seg-group" role="radiogroup" aria-label="画面旋转角度">
                      <button
                        v-for="deg in ROTATIONS"
                        :key="deg"
                        type="button"
                        role="radio"
                        class="ll-vp-seg-btn"
                        :class="{ active: rotation === deg }"
                        :aria-checked="rotation === deg"
                        @click="setRotation(deg)"
                      >
                        {{ deg }}°
                      </button>
                    </div>
                  </div>

                  <!-- 播放控制 -->
                  <div class="ll-vp-settings-section">
                    <span class="ll-vp-section-label">播放控制</span>
                    <div class="ll-vp-switch-row">
                      <span class="ll-vp-row-label">循环播放</span>
                      <button
                        type="button"
                        role="switch"
                        class="ll-vp-switch"
                        :class="{ on: loop }"
                        :aria-checked="loop"
                        aria-label="循环播放"
                        @click="toggleLoop"
                      >
                        <span class="ll-vp-switch-knob" />
                      </button>
                    </div>
                    <div class="ll-vp-ab-panel-row">
                      <div class="ll-vp-ab-panel-head">
                        <span class="ll-vp-row-label">A-B 区间循环</span>
                        <span
                          class="ll-vp-status-pill"
                          data-testid="video-ab-status-pill"
                          :class="{ 'is-active': abLoop.a !== null }"
                        >
                          <template v-if="abLoop.a !== null && abLoop.b !== null">
                            {{ formatVideoTime(abLoop.a) }}–{{ formatVideoTime(abLoop.b) }}
                          </template>
                          <template v-else-if="abLoop.a !== null">
                            A {{ formatVideoTime(abLoop.a) }}
                          </template>
                          <template v-else>未设置</template>
                        </span>
                      </div>
                      <div class="ll-vp-ab-panel-actions">
                        <button type="button" class="ll-vp-chip" :class="{ active: abLoop.a !== null }" @click="handleSetAbA">
                          设起点 A
                        </button>
                        <button type="button" class="ll-vp-chip" :class="{ active: abLoop.b !== null }" @click="handleSetAbB">
                          设终点 B
                        </button>
                        <button
                          type="button"
                          class="ll-vp-chip is-clear"
                          :disabled="abLoop.a === null && abLoop.b === null"
                          @click="handleClearAbLoop"
                        >
                          清除
                        </button>
                      </div>
                    </div>
                    <div class="ll-vp-switch-row">
                      <span class="ll-vp-row-label">画面适配</span>
                      <div class="ll-vp-seg-group is-compact" role="radiogroup" aria-label="画面适配模式">
                        <button
                          type="button"
                          role="radio"
                          class="ll-vp-seg-btn"
                          :class="{ active: objectFit === 'contain' }"
                          :aria-checked="objectFit === 'contain'"
                          @click="setObjectFit('contain')"
                        >
                          适应
                        </button>
                        <button
                          type="button"
                          role="radio"
                          class="ll-vp-seg-btn"
                          :class="{ active: objectFit === 'cover' }"
                          :aria-checked="objectFit === 'cover'"
                          @click="setObjectFit('cover')"
                        >
                          铺满
                        </button>
                      </div>
                    </div>
                    <div class="ll-vp-seg-group is-speed" role="radiogroup" aria-label="设置面板倍速调节">
                      <button
                        v-for="rate in SPEEDS"
                        :key="rate"
                        type="button"
                        role="radio"
                        class="ll-vp-seg-btn"
                        :class="{ active: playbackRate === rate }"
                        :aria-checked="playbackRate === rate"
                        @click="setSpeed(rate)"
                      >
                        {{ rate }}x
                      </button>
                    </div>
                  </div>

                  <!-- 字幕与逐字稿 -->
                  <div v-if="localTracks.length > 0 || canManageSubtitles" class="ll-vp-settings-section">
                    <span class="ll-vp-section-label">字幕与逐字稿</span>
                    <div v-if="localTracks.length > 0" class="ll-vp-switch-row">
                      <span class="ll-vp-row-label">画面字幕</span>
                      <button
                        type="button"
                        role="switch"
                        class="ll-vp-switch"
                        :class="{ on: subtitlesEnabled }"
                        :aria-checked="subtitlesEnabled"
                        aria-label="画面字幕开关"
                        @click="toggleSubtitles"
                      >
                        <span class="ll-vp-switch-knob" />
                      </button>
                    </div>
                    <div v-if="localTracks.length > 1" class="ll-vp-toggle-row">
                      <button
                        v-for="(track, idx) in localTracks"
                        :key="track.src"
                        type="button"
                        class="ll-vp-chip"
                        :class="{ active: idx === activeTrackIndex && subtitlesEnabled }"
                        @click="selectSubtitleTrack(idx)"
                      >
                        {{ track.label }}
                      </button>
                    </div>
                    <div v-if="canManageSubtitles" class="ll-vp-toggle-row">
                      <button
                        type="button"
                        class="ll-vp-chip"
                        data-testid="video-subtitle-upload-btn"
                        :disabled="subtitleUploading"
                        @click="triggerSubtitleUpload"
                      >
                        {{ subtitleUploading ? '导入中…' : (localTracks.length ? '替换字幕 (.srt/.vtt)' : '导入字幕 (.srt/.vtt)') }}
                      </button>
                      <button
                        v-if="localTracks.length > 0"
                        type="button"
                        class="ll-vp-chip is-clear"
                        data-testid="video-subtitle-clear-btn"
                        :disabled="subtitleClearing"
                        @click="void handleClearSubtitles()"
                      >
                        {{ subtitleClearing ? '清除中…' : '清除字幕' }}
                      </button>
                    </div>
                    <p v-if="subtitleError" class="ll-vp-note-error" role="alert">{{ subtitleError }}</p>
                  </div>

                  <!-- 视觉柔和调节 -->
                  <div class="ll-vp-settings-section">
                    <span class="ll-vp-section-label">视觉柔和调节</span>
                    <div class="ll-vp-switch-row">
                      <span class="ll-vp-row-label">柔光护眼</span>
                      <button
                        type="button"
                        role="switch"
                        class="ll-vp-switch"
                        :class="{ on: eyeCare }"
                        :aria-checked="eyeCare"
                        aria-label="柔光护眼"
                        @click="toggleEyeCare"
                      >
                        <span class="ll-vp-switch-knob" />
                      </button>
                    </div>
                    <label class="ll-vp-range-row">
                      <span class="ll-vp-range-head">
                        <span class="ll-vp-row-label">亮度</span>
                        <span class="ll-vp-status-pill" :class="{ 'is-active': brightness !== 100 }">{{ brightness }}%</span>
                      </span>
                      <input
                        v-model.number="brightness"
                        type="range"
                        class="ll-vp-soft-range"
                        min="60"
                        max="140"
                        step="5"
                        aria-label="画面亮度"
                      />
                    </label>
                    <label class="ll-vp-range-row">
                      <span class="ll-vp-range-head">
                        <span class="ll-vp-row-label">对比度</span>
                        <span class="ll-vp-status-pill" :class="{ 'is-active': contrast !== 100 }">{{ contrast }}%</span>
                      </span>
                      <input
                        v-model.number="contrast"
                        type="range"
                        class="ll-vp-soft-range"
                        min="70"
                        max="140"
                        step="5"
                        aria-label="画面对比度"
                      />
                    </label>
                  </div>
                </div>
                </div>
              </Teleport>
            </div>

            <button
              v-if="pipSupported"
              type="button"
              class="ll-vp-btn ll-vp-pip-btn"
              aria-label="画中画"
              title="画中画"
              @click="togglePip"
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="4" width="18" height="14" rx="2" />
                <rect x="12" y="10" width="7" height="6" rx="1" fill="currentColor" stroke="none" />
              </svg>
            </button>

            <button
              type="button"
              class="ll-vp-btn"
              :aria-label="isFullscreen ? '退出全屏' : '全屏播放'"
              :title="isFullscreen ? '退出全屏 (F)' : '全屏 (F)'"
              @click="toggleFullscreen"
            >
              <svg v-if="isFullscreen" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M8 3v3a2 2 0 0 1-2 2H3" />
                <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
                <path d="M3 16h3a2 2 0 0 1 2 2v3" />
                <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Mobile Portrait Minimal Quick-Action Capsule Dock (hidden on desktop & fullscreen) -->
    <div
      v-if="!isFullscreen"
      class="ll-vp-mobile-dock"
      data-testid="video-mobile-dock"
      role="toolbar"
      aria-label="视频学习快捷操作"
      @click.stop
    >
      <button
        v-if="canSaveNotes"
        type="button"
        class="ll-vp-dock-pill"
        :class="{ 'is-active': notePopoverOpen }"
        data-testid="video-mobile-note-btn"
        @click="notePopoverOpen ? closeNotePopover() : void openNotePopover(false)"
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
        </svg>
        <span>记笔记</span>
      </button>

      <button
        v-if="canSaveNotes"
        type="button"
        class="ll-vp-dock-pill"
        :disabled="capturingFrame"
        data-testid="video-mobile-capture-btn"
        @click="void openNotePopover(true)"
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
        <span>截帧</span>
      </button>

      <button
        type="button"
        class="ll-vp-dock-pill"
        :class="{ 'is-active': abLoop.active, 'is-pending': abLoop.a !== null && !abLoop.active }"
        data-testid="video-mobile-ab-btn"
        @click="handleAbStep"
      >
        <span>{{ abLoop.active ? 'A-B 循环中' : abLoop.a !== null ? '设终点 B' : 'A-B 循环' }}</span>
      </button>

      <button
        v-if="localTracks.length > 0 || canManageSubtitles"
        type="button"
        class="ll-vp-dock-pill"
        :class="{ 'is-active': transcriptOpen || (subtitlesEnabled && hasSubtitles) }"
        data-testid="video-mobile-transcript-btn"
        @click="toggleTranscriptPanel"
      >
        <span>字幕/逐字稿</span>
      </button>

      <button
        type="button"
        class="ll-vp-dock-pill"
        :class="{ 'is-active': settingsOpen || hasCustomSettings }"
        data-testid="video-mobile-settings-btn"
        @click="toggleSettingsPanel"
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
        <span>画面设置</span>
      </button>
    </div>

    <!-- Hidden subtitle file input -->
    <input
      ref="subtitleFileInputEl"
      type="file"
      accept=".srt,.vtt,.json"
      style="display: none"
      data-testid="video-subtitle-file-input"
      @change="onSubtitleFileSelected"
    />

    <!-- Collapsible Soft Transcript Panel (default collapsed, zero layout shift) -->
    <section
      v-if="transcriptOpen"
      class="ll-video-transcript"
      data-testid="video-transcript-panel"
      aria-label="字幕逐字稿"
      @click.stop
    >
      <div class="ll-vt-head">
        <div class="ll-vt-title-group">
          <strong class="ll-vt-title">字幕逐字稿</strong>
          <span v-if="cues.length" class="ll-vt-count">{{ filteredCues.length }} / {{ cues.length }} 条</span>
        </div>
        <div class="ll-vt-actions">
          <input
            v-if="cues.length"
            v-model="transcriptQuery"
            type="search"
            class="ll-vt-search"
            data-testid="video-transcript-search"
            placeholder="过滤逐字稿关键词…"
            aria-label="过滤逐字稿关键词"
          />
          <button
            v-if="canManageSubtitles"
            type="button"
            class="ll-vt-btn"
            data-testid="transcript-upload-btn"
            :disabled="subtitleUploading"
            @click="triggerSubtitleUpload"
          >
            {{ subtitleUploading ? '导入中…' : (localTracks.length ? '替换字幕' : '导入字幕') }}
          </button>
          <button
            v-if="canManageSubtitles && localTracks.length > 0"
            type="button"
            class="ll-vt-btn is-danger"
            data-testid="transcript-clear-btn"
            :disabled="subtitleClearing"
            @click="void handleClearSubtitles()"
          >
            清除字幕
          </button>
          <button
            type="button"
            class="ll-vt-close"
            aria-label="收起逐字稿"
            title="收起逐字稿"
            @click="transcriptOpen = false"
          >
            收起
          </button>
        </div>
      </div>

      <p v-if="subtitleError" class="ll-vt-error" role="alert">{{ subtitleError }}</p>

      <div v-if="filteredCues.length" ref="transcriptListEl" class="ll-vt-list" role="list">
        <button
          v-for="item in filteredCues"
          :key="item.index"
          type="button"
          role="listitem"
          class="ll-vt-cue"
          :class="{ 'is-active': item.index === activeCueIndex }"
          :data-cue-index="item.index"
          data-testid="video-transcript-cue"
          @click="seekToCue(item.cue)"
        >
          <span class="ll-vt-ts">{{ formatVideoTime(item.cue.start) }}</span>
          <span class="ll-vt-text">{{ item.cue.text }}</span>
        </button>
      </div>
      <div v-else class="ll-vt-empty">
        <template v-if="cues.length">未找到包含「{{ transcriptQuery }}」的字幕</template>
        <template v-else>
          当前视频暂无字幕，点击上方「导入字幕」即可加载本地 .srt 或 .vtt 字幕文件。
        </template>
      </div>
    </section>
  </div>
</template>
