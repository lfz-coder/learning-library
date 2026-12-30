/**
 * Pure-local Web Audio API themed UI interaction sound engine.
 * - Pluggable SoundPack architecture: every theme family owns a distinct, cohesive sound pack.
 * - Zero external audio assets, zero network requests, ultra-low latency (PC + Android WebView offline).
 * - Gentle, restrained volumes with proper attack/release envelopes (zero clicks/pops).
 * - Lazy AudioContext creation/resume strictly after user gesture (zero Autoplay warnings).
 * - Built-in 35ms global throttle to prevent duplicate sounds on bubbling or rapid double clicks.
 * - Auto-silences when any <video> or <audio> element on the page is actively playing.
 * - Gracefully degrades on prefers-reduced-motion or environments without Web Audio API.
 */

import {
  ALL_SOUND_EVENTS,
  DEFAULT_SOUND_PACK_ID,
  SOUND_PACKS,
  SOUND_PACK_IDS,
  getSoundPack,
  isValidSoundEvent,
  isValidSoundPackId,
  type NoiseScheduleOptions,
  type SoundEvent,
  type SoundPackDescriptor,
  type SoundPackId,
  type SoundSynthHelpers,
  type ToneScheduleOptions,
  type UiSoundKind,
} from './soundPacks'

export {
  ALL_SOUND_EVENTS,
  DEFAULT_SOUND_PACK_ID,
  SOUND_PACKS,
  SOUND_PACK_IDS,
  getSoundPack,
  isValidSoundEvent,
  isValidSoundPackId,
}
export type { SoundEvent, SoundPackDescriptor, SoundPackId, UiSoundKind }

export interface PlayUiSoundOptions {
  /** Bypass the 35ms global throttle window when explicitly needed. */
  bypassThrottle?: boolean
  /** Play even if sound is currently disabled (e.g. toggleOff confirmation). */
  force?: boolean
  /** Override the active theme's sound pack for this single event (e.g. theme preview). */
  packId?: SoundPackId
}

export const SOUND_ENABLED_KEY = 'learning-library:sound-enabled'
export const SOUND_VOLUME_KEY = 'learning-library:sound-volume'
export const SOUND_THROTTLE_MS = 35
export const DEFAULT_SOUND_VOLUME = 1

const TAP_TARGET_SELECTOR =
  'button:not(:disabled), [role="button"]:not([aria-disabled="true"]), .source-card, a[href], summary'

let audioCtx: AudioContext | null = null
const noiseBuffers: Partial<Record<'pink' | 'brown' | 'white', AudioBuffer>> = {}
const decodedSampleCache = new Map<string, AudioBuffer>()
const pendingSampleLoads = new Map<string, Promise<AudioBuffer | null>>()
let lastPlayedAt = -Infinity
let userGestureSeen = false
let delegationInstalled = false
let soundEnabledCache: boolean | null = null
let soundVolumeCache: number | null = null
let activeSoundPackId: SoundPackId = DEFAULT_SOUND_PACK_ID

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SOUND_VOLUME
  return Math.max(0, Math.min(1, value))
}

export function readSoundEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true
    const raw = localStorage.getItem(SOUND_ENABLED_KEY)
    if (raw === null) return true
    return raw !== '0' && raw !== 'false'
  } catch {
    return true
  }
}

export function isSoundEnabled(): boolean {
  if (soundEnabledCache === null) {
    soundEnabledCache = readSoundEnabled()
  }
  return soundEnabledCache
}

export function setSoundEnabled(enabled: boolean): void {
  soundEnabledCache = Boolean(enabled)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SOUND_ENABLED_KEY, soundEnabledCache ? '1' : '0')
    }
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function readSoundVolume(): number {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_SOUND_VOLUME
    const raw = localStorage.getItem(SOUND_VOLUME_KEY)
    if (raw === null) return DEFAULT_SOUND_VOLUME
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampVolume(parsed) : DEFAULT_SOUND_VOLUME
  } catch {
    return DEFAULT_SOUND_VOLUME
  }
}

export function getSoundVolume(): number {
  if (soundVolumeCache === null) {
    soundVolumeCache = readSoundVolume()
  }
  return soundVolumeCache
}

export function setSoundVolume(volume: number): void {
  soundVolumeCache = clampVolume(volume)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SOUND_VOLUME_KEY, String(Math.round(soundVolumeCache * 100) / 100))
    }
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function getActiveSoundPackId(): SoundPackId {
  return activeSoundPackId
}

export function getActiveSoundPack(): SoundPackDescriptor {
  return getSoundPack(activeSoundPackId)
}

export function setActiveSoundPack(packId: SoundPackId | string): SoundPackId {
  activeSoundPackId = isValidSoundPackId(packId) ? packId : DEFAULT_SOUND_PACK_ID
  // Lazily warm offline foley AudioBuffers if a user gesture has already unlocked AudioContext
  if (hasActiveUserGesture() && audioCtx && audioCtx.state !== 'closed') {
    void preloadSoundPackSamples(activeSoundPackId)
  }
  return activeSoundPackId
}

export function markUserGesture(): void {
  userGestureSeen = true
}

function hasActiveUserGesture(): boolean {
  if (userGestureSeen) return true
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }
    if (nav.userActivation?.hasBeenActive) {
      userGestureSeen = true
      return true
    }
  }
  return false
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

export function isAnyMediaPlaying(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false
  try {
    const mediaEls = document.querySelectorAll<HTMLMediaElement>('video, audio')
    for (let i = 0; i < mediaEls.length; i++) {
      const el = mediaEls[i]
      if (el && el.paused === false && el.ended !== true) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

type AudioContextConstructor = new () => AudioContext

function getAudioContextConstructor(): AudioContextConstructor | null {
  const g = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor
    webkitAudioContext?: AudioContextConstructor
  }
  if (typeof g.AudioContext === 'function') return g.AudioContext
  if (typeof g.webkitAudioContext === 'function') return g.webkitAudioContext
  if (typeof window !== 'undefined') {
    const w = window as Window & {
      AudioContext?: AudioContextConstructor
      webkitAudioContext?: AudioContextConstructor
    }
    if (typeof w.AudioContext === 'function') return w.AudioContext
    if (typeof w.webkitAudioContext === 'function') return w.webkitAudioContext
  }
  return null
}

function clearNoiseBuffers(): void {
  delete noiseBuffers.pink
  delete noiseBuffers.brown
  delete noiseBuffers.white
}

function clearSampleCache(): void {
  decodedSampleCache.clear()
  pendingSampleLoads.clear()
}

function canFetchAndDecode(ctx: AudioContext): boolean {
  return (
    typeof fetch === 'function' &&
    typeof ctx.decodeAudioData === 'function' &&
    typeof ctx.createBufferSource === 'function'
  )
}

function loadSampleBuffer(ctx: AudioContext, url: string): Promise<AudioBuffer | null> {
  const cached = decodedSampleCache.get(url)
  if (cached) return Promise.resolve(cached)
  const inflight = pendingSampleLoads.get(url)
  if (inflight) return inflight
  if (!canFetchAndDecode(ctx)) return Promise.resolve(null)

  const task = (async () => {
    try {
      const resp = await fetch(url)
      if (!resp.ok) return null
      const arrayBuf = await resp.arrayBuffer()
      if (!arrayBuf || arrayBuf.byteLength === 0) return null
      const decoded = await ctx.decodeAudioData(arrayBuf.slice(0))
      if (decoded) {
        decodedSampleCache.set(url, decoded)
        return decoded
      }
      return null
    } catch {
      return null
    } finally {
      pendingSampleLoads.delete(url)
    }
  })()

  pendingSampleLoads.set(url, task)
  return task
}

/**
 * Preload and decode all offline foley sample AudioBuffers for a sound pack.
 * Safe to call multiple times; deduplicates in-flight fetches and silently ignores failures.
 */
export async function preloadSoundPackSamples(packId: SoundPackId = activeSoundPackId): Promise<number> {
  const pack = getSoundPack(packId)
  const urls = pack.sampleUrls ? Array.from(new Set(Object.values(pack.sampleUrls).filter((u): u is string => Boolean(u)))) : []
  if (urls.length === 0) return 0

  const ctx = ensureAudioContext()
  if (!ctx || !canFetchAndDecode(ctx)) return 0

  const results = await Promise.all(urls.map(url => loadSampleBuffer(ctx, url)))
  return results.filter(Boolean).length
}

export function getCachedSampleCount(): number {
  return decodedSampleCache.size
}

function playSampleBuffer(ctx: AudioContext, buffer: AudioBuffer, volumeScale: number, baseGain: number): boolean {
  if (typeof ctx.createBufferSource !== 'function' || typeof ctx.createGain !== 'function') {
    return false
  }
  const src = ctx.createBufferSource()
  src.buffer = buffer
  const gain = ctx.createGain()
  const t0 = ctx.currentTime
  const dur = Math.max(0.03, buffer.duration || (buffer.length / (buffer.sampleRate || 22050)))
  const peak = Math.min(0.42, Math.max(0.0005, baseGain * clampVolume(volumeScale)))

  gain.gain.setValueAtTime(0.0001, t0)
  gain.gain.linearRampToValueAtTime(peak, t0 + 0.003)
  gain.gain.setValueAtTime(peak, t0 + Math.max(0.006, dur - 0.012))
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)

  src.connect(gain)
  gain.connect(ctx.destination)
  src.start(t0)
  src.stop(t0 + dur + 0.01)
  return true
}

function ensureAudioContext(): AudioContext | null {
  if (audioCtx) {
    if (audioCtx.state === 'closed') {
      audioCtx = null
      clearNoiseBuffers()
      clearSampleCache()
    } else {
      if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
        try {
          void Promise.resolve(audioCtx.resume()).catch(() => {})
        } catch {
          // Ignore resume errors
        }
      }
      return audioCtx
    }
  }

  const Ctor = getAudioContextConstructor()
  if (!Ctor) return null

  try {
    audioCtx = new Ctor()
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      void Promise.resolve(audioCtx.resume()).catch(() => {})
    }
    return audioCtx
  } catch {
    audioCtx = null
    return null
  }
}

function getOrCreateNoiseBuffer(ctx: AudioContext, color: 'pink' | 'brown' | 'white' = 'pink'): AudioBuffer | null {
  const cached = noiseBuffers[color]
  if (cached) return cached
  if (typeof ctx.createBuffer !== 'function') return null
  try {
    const sampleRate = ctx.sampleRate || 44100
    const length = Math.max(1, Math.floor(sampleRate * 0.12))
    const buffer = ctx.createBuffer(1, length, sampleRate)
    const data = buffer.getChannelData(0)
    if (color === 'white') {
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * 0.65
      }
    } else if (color === 'brown') {
      // Deep soft brown-ish noise for muffled fleece / cloth brush texture
      let prev = 0
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1
        prev = prev * 0.88 + white * 0.12
        data[i] = prev * 1.4
      }
    } else {
      // Soft pink-ish smoothed noise for gentle paper whisper
      let prev = 0
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1
        prev = prev * 0.72 + white * 0.28
        data[i] = prev
      }
    }
    noiseBuffers[color] = buffer
    return buffer
  } catch {
    return null
  }
}

function createSynthHelpers(volumeScale: number): SoundSynthHelpers {
  const safeScale = clampVolume(volumeScale)

  const scheduleTone = (ctx: AudioContext, opts: ToneScheduleOptions): void => {
    const scaledPeak = Math.min(0.1, Math.max(0.0002, opts.peakGain * safeScale))
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    const t0 = opts.startTime
    const tAttack = t0 + opts.attack
    const tEnd = t0 + opts.duration

    osc.type = opts.type
    osc.frequency.setValueAtTime(opts.startFreq, t0)
    if (opts.endFreq !== opts.startFreq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.endFreq), tEnd)
    }

    gain.gain.setValueAtTime(0.0001, t0)
    gain.gain.linearRampToValueAtTime(scaledPeak, tAttack)
    gain.gain.exponentialRampToValueAtTime(0.0001, tEnd)

    if (opts.filterFreq && typeof ctx.createBiquadFilter === 'function') {
      const filter = ctx.createBiquadFilter()
      filter.type = opts.filterType ?? 'lowpass'
      filter.frequency.setValueAtTime(opts.filterFreq, t0)
      if (opts.filterQ && filter.Q) {
        filter.Q.setValueAtTime(opts.filterQ, t0)
      }
      osc.connect(filter)
      filter.connect(gain)
    } else {
      osc.connect(gain)
    }

    gain.connect(ctx.destination)
    osc.start(t0)
    osc.stop(tEnd + 0.008)
  }

  const scheduleNoise = (ctx: AudioContext, opts: NoiseScheduleOptions): void => {
    const scaledPeak = Math.min(0.1, Math.max(0.0002, opts.peakGain * safeScale))
    const t0 = opts.startTime
    const tAttack = t0 + opts.attack
    const tEnd = t0 + opts.duration
    const buf = getOrCreateNoiseBuffer(ctx, opts.color ?? 'pink')
    if (buf && typeof ctx.createBufferSource === 'function') {
      const src = ctx.createBufferSource()
      src.buffer = buf
      const gain = ctx.createGain()

      gain.gain.setValueAtTime(0.0001, t0)
      gain.gain.linearRampToValueAtTime(scaledPeak, tAttack)
      gain.gain.exponentialRampToValueAtTime(0.0001, tEnd)

      if (typeof ctx.createBiquadFilter === 'function') {
        const filter = ctx.createBiquadFilter()
        filter.type = opts.filterType
        filter.frequency.setValueAtTime(opts.startFreq, t0)
        if (opts.endFreq && opts.endFreq !== opts.startFreq) {
          filter.frequency.exponentialRampToValueAtTime(Math.max(20, opts.endFreq), tEnd)
        }
        if (opts.q && filter.Q) {
          filter.Q.setValueAtTime(opts.q, t0)
        }
        src.connect(filter)
        filter.connect(gain)
      } else {
        src.connect(gain)
      }

      gain.connect(ctx.destination)
      src.start(t0)
      src.stop(tEnd + 0.008)
    } else {
      // Graceful fallback when buffer source is unavailable
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: Math.min(400, opts.startFreq * 0.4),
        endFreq: Math.max(120, (opts.endFreq ?? opts.startFreq) * 0.3),
        startTime: t0,
        attack: opts.attack,
        duration: opts.duration,
        peakGain: opts.peakGain * 0.75,
        filterType: 'lowpass',
        filterFreq: Math.min(900, opts.startFreq),
      })
    }
  }

  return { scheduleTone, scheduleNoise }
}

/**
 * Play a themed UI interaction sound if enabled and permitted.
 * Returns true if a sound was scheduled, false if skipped or suppressed.
 */
export function playUiSound(kind: SoundEvent, options?: PlayUiSoundOptions): boolean {
  if (!isValidSoundEvent(kind)) return false
  if (!options?.force && !isSoundEnabled()) return false
  if (prefersReducedMotion()) return false
  if (isAnyMediaPlaying()) return false

  const volume = getSoundVolume()
  if (!options?.force && volume <= 0.001) return false

  // When running with DOM delegation installed, never create AudioContext before first user gesture
  if (delegationInstalled && !hasActiveUserGesture()) return false

  const now = nowMs()
  if (!options?.bypassThrottle && now - lastPlayedAt < SOUND_THROTTLE_MS) {
    return false
  }

  const ctx = ensureAudioContext()
  if (!ctx) return false

  const pack = getSoundPack(options?.packId ?? activeSoundPackId)
  const effectiveVolume = options?.force && volume <= 0.001 ? 0.5 : volume

  try {
    const sampleUrl = pack.sampleUrls?.[kind]
    if (sampleUrl) {
      const cached = decodedSampleCache.get(sampleUrl)
      if (cached && playSampleBuffer(ctx, cached, effectiveVolume, pack.sampleGain ?? 0.24)) {
        lastPlayedAt = now
        return true
      }
      // Warm this pack's offline samples in the background for subsequent interactions,
      // while seamlessly falling back to zero-latency Web Audio synthesis right now.
      void preloadSoundPackSamples(pack.id)
    }
    pack.play(ctx, kind, createSynthHelpers(effectiveVolume))
    lastPlayedAt = now
    return true
  } catch {
    return false
  }
}

/**
 * Install global lightweight UI sound delegation on document:
 * - Marks first user gesture in capture phase (zero AudioContext work until actually needed).
 * - Captures bubble-phase clicks on buttons, [role="button"], .source-card, switches, and [data-sound].
 * - Supports data-sound="none|<SoundEvent>" for fine-grained control.
 * Returns a teardown function.
 */
export function initUiSoundInteractions(): () => void {
  if (typeof document === 'undefined' || delegationInstalled) {
    return () => {}
  }

  delegationInstalled = true

  const onGesture = () => {
    userGestureSeen = true
  }

  const onClick = (event: MouseEvent) => {
    userGestureSeen = true
    const target = event.target instanceof Element ? event.target : null
    if (!target) return

    // 1. Explicit data-sound attribute takes highest precedence
    const explicitEl = target.closest<HTMLElement>('[data-sound]')
    if (explicitEl) {
      const spec = explicitEl.dataset.sound?.trim()
      if (!spec || spec === 'none') return
      if (isValidSoundEvent(spec)) {
        playUiSound(spec)
      }
      return
    }

    // 2. Role="switch" checkbox controls -> toggleOn / toggleOff
    if (target instanceof HTMLInputElement && target.type === 'checkbox' && target.getAttribute('role') === 'switch') {
      if (!target.disabled) {
        playUiSound(target.checked ? 'toggleOn' : 'toggleOff')
      }
      return
    }
    const switchLabel = target.closest<HTMLLabelElement>('label')
    if (switchLabel?.querySelector('input[type="checkbox"][role="switch"]')) {
      // Wait for the forwarded click on the <input> itself to avoid double firing
      return
    }

    // 3. Elements with dedicated snap/preview handlers skip generic tap fallback
    if (target.closest('.mobile-bottom-nav, .has-mag-indicator, .koma-theme-card, .theme-card')) {
      return
    }

    // 4. Generic interactive targets -> soft tap
    const interactive = target.closest<HTMLElement>(TAP_TARGET_SELECTOR)
    if (!interactive) return
    if (interactive.matches(':disabled') || interactive.getAttribute('aria-disabled') === 'true') return
    playUiSound('tap')
  }

  document.addEventListener('pointerdown', onGesture, { capture: true, passive: true })
  document.addEventListener('keydown', onGesture, { capture: true, passive: true })
  document.addEventListener('click', onClick, { capture: false, passive: true })

  return () => {
    delegationInstalled = false
    document.removeEventListener('pointerdown', onGesture, { capture: true })
    document.removeEventListener('keydown', onGesture, { capture: true })
    document.removeEventListener('click', onClick, { capture: false })
  }
}

/** Reset internal singleton state — intended for unit tests only. */
export function resetUiSoundForTests(): void {
  audioCtx = null
  clearNoiseBuffers()
  clearSampleCache()
  lastPlayedAt = -Infinity
  userGestureSeen = false
  delegationInstalled = false
  soundEnabledCache = null
  soundVolumeCache = null
  activeSoundPackId = DEFAULT_SOUND_PACK_ID
}
