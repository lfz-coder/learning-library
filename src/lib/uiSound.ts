/**
 * Pure-local Web Audio API soft UI interaction sound engine.
 * - Zero external audio assets, zero network requests, ultra-low latency.
 * - Gentle, restrained volumes with proper attack/release envelopes (zero clicks/pops).
 * - Lazy AudioContext creation/resume strictly after user gesture (zero Autoplay warnings).
 * - Built-in 35ms global throttle to prevent duplicate sounds on bubbling or rapid double clicks.
 * - Auto-silences when any <video> or <audio> element on the page is actively playing.
 * - Gracefully degrades on prefers-reduced-motion or environments without Web Audio API.
 */

export type UiSoundKind = 'tap' | 'snap' | 'toggleOn' | 'toggleOff' | 'sheet' | 'page' | 'chime'

export interface PlayUiSoundOptions {
  /** Bypass the 35ms global throttle window when explicitly needed. */
  bypassThrottle?: boolean
  /** Play even if sound is currently disabled (e.g. toggleOff confirmation). */
  force?: boolean
}

export const SOUND_ENABLED_KEY = 'learning-library:sound-enabled'
export const SOUND_THROTTLE_MS = 35

const VALID_SOUND_KINDS: ReadonlySet<string> = new Set<UiSoundKind>([
  'tap',
  'snap',
  'toggleOn',
  'toggleOff',
  'sheet',
  'page',
  'chime',
])

const TAP_TARGET_SELECTOR =
  'button:not(:disabled), [role="button"]:not([aria-disabled="true"]), .source-card, a[href], summary'

let audioCtx: AudioContext | null = null
let noiseBuffer: AudioBuffer | null = null
let lastPlayedAt = -Infinity
let userGestureSeen = false
let delegationInstalled = false
let soundEnabledCache: boolean | null = null

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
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

function ensureAudioContext(): AudioContext | null {
  if (audioCtx) {
    if (audioCtx.state === 'closed') {
      audioCtx = null
      noiseBuffer = null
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

function getOrCreateNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
  if (noiseBuffer) return noiseBuffer
  if (typeof ctx.createBuffer !== 'function') return null
  try {
    const sampleRate = ctx.sampleRate || 44100
    const length = Math.max(1, Math.floor(sampleRate * 0.1))
    const buffer = ctx.createBuffer(1, length, sampleRate)
    const data = buffer.getChannelData(0)
    // Soft pink-ish smoothed noise for gentle paper whisper
    let prev = 0
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1
      prev = prev * 0.72 + white * 0.28
      data[i] = prev
    }
    noiseBuffer = buffer
    return buffer
  } catch {
    return null
  }
}

function scheduleTone(
  ctx: AudioContext,
  opts: {
    type: OscillatorType
    startFreq: number
    endFreq: number
    startTime: number
    attack: number
    duration: number
    peakGain: number
    filterFreq?: number
  },
): void {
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
  gain.gain.linearRampToValueAtTime(opts.peakGain, tAttack)
  gain.gain.exponentialRampToValueAtTime(0.0001, tEnd)

  if (opts.filterFreq && typeof ctx.createBiquadFilter === 'function') {
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.setValueAtTime(opts.filterFreq, t0)
    osc.connect(filter)
    filter.connect(gain)
  } else {
    osc.connect(gain)
  }

  gain.connect(ctx.destination)
  osc.start(t0)
  osc.stop(tEnd + 0.008)
}

function synthesizeSound(ctx: AudioContext, kind: UiSoundKind): void {
  const t0 = ctx.currentTime

  switch (kind) {
    case 'tap': {
      // Soft wooden / bubble tap (~30ms)
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: 520,
        endFreq: 295,
        startTime: t0,
        attack: 0.003,
        duration: 0.03,
        peakGain: 0.052,
        filterFreq: 1800,
      })
      break
    }

    case 'snap': {
      // Crisp yet gentle magnetic "da" (~26ms)
      scheduleTone(ctx, {
        type: 'triangle',
        startFreq: 840,
        endFreq: 430,
        startTime: t0,
        attack: 0.002,
        duration: 0.024,
        peakGain: 0.056,
        filterFreq: 2400,
      })
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: 350,
        endFreq: 240,
        startTime: t0,
        attack: 0.002,
        duration: 0.028,
        peakGain: 0.028,
      })
      break
    }

    case 'toggleOn': {
      // Gentle rising soft bubble (~62ms)
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: 420,
        endFreq: 680,
        startTime: t0,
        attack: 0.004,
        duration: 0.062,
        peakGain: 0.056,
        filterFreq: 2600,
      })
      break
    }

    case 'toggleOff': {
      // Gentle falling soft settle (~62ms)
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: 560,
        endFreq: 345,
        startTime: t0,
        attack: 0.004,
        duration: 0.062,
        peakGain: 0.05,
        filterFreq: 2200,
      })
      break
    }

    case 'sheet':
    case 'page': {
      // Ultra-soft paper air whisper (~65-80ms)
      const duration = kind === 'sheet' ? 0.078 : 0.058
      const buf = getOrCreateNoiseBuffer(ctx)
      if (buf && typeof ctx.createBufferSource === 'function') {
        const src = ctx.createBufferSource()
        src.buffer = buf
        const gain = ctx.createGain()
        const tAttack = t0 + 0.012
        const tEnd = t0 + duration

        gain.gain.setValueAtTime(0.0001, t0)
        gain.gain.linearRampToValueAtTime(kind === 'sheet' ? 0.036 : 0.028, tAttack)
        gain.gain.exponentialRampToValueAtTime(0.0001, tEnd)

        if (typeof ctx.createBiquadFilter === 'function') {
          const filter = ctx.createBiquadFilter()
          filter.type = 'bandpass'
          filter.frequency.setValueAtTime(kind === 'sheet' ? 1120 : 1320, t0)
          filter.frequency.exponentialRampToValueAtTime(640, tEnd)
          if (filter.Q) filter.Q.setValueAtTime(1.1, t0)
          src.connect(filter)
          filter.connect(gain)
        } else {
          src.connect(gain)
        }

        gain.connect(ctx.destination)
        src.start(t0)
        src.stop(tEnd + 0.008)
      } else {
        // Fallback when buffer source is unavailable
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 320,
          endFreq: 210,
          startTime: t0,
          attack: 0.01,
          duration,
          peakGain: 0.026,
        })
      }
      break
    }

    case 'chime': {
      // Warm gentle two-note ding (G5 -> D6)
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: 783.99,
        endFreq: 783.99,
        startTime: t0,
        attack: 0.005,
        duration: 0.17,
        peakGain: 0.048,
        filterFreq: 3200,
      })
      scheduleTone(ctx, {
        type: 'sine',
        startFreq: 1174.66,
        endFreq: 1174.66,
        startTime: t0 + 0.056,
        attack: 0.005,
        duration: 0.21,
        peakGain: 0.042,
        filterFreq: 3400,
      })
      break
    }
  }
}

/**
 * Play a soft UI interaction sound if enabled and permitted.
 * Returns true if a sound was scheduled, false if skipped or suppressed.
 */
export function playUiSound(kind: UiSoundKind, options?: PlayUiSoundOptions): boolean {
  if (!VALID_SOUND_KINDS.has(kind)) return false
  if (!options?.force && !isSoundEnabled()) return false
  if (prefersReducedMotion()) return false
  if (isAnyMediaPlaying()) return false

  // When running with DOM delegation installed, never create AudioContext before first user gesture
  if (delegationInstalled && !hasActiveUserGesture()) return false

  const now = nowMs()
  if (!options?.bypassThrottle && now - lastPlayedAt < SOUND_THROTTLE_MS) {
    return false
  }

  const ctx = ensureAudioContext()
  if (!ctx) return false

  try {
    synthesizeSound(ctx, kind)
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
 * - Supports data-sound="none|tap|snap|toggleOn|toggleOff|sheet|page|chime" for fine-grained control.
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
      if (VALID_SOUND_KINDS.has(spec)) {
        playUiSound(spec as UiSoundKind)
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

    // 3. Elements with dedicated snap handlers skip generic tap fallback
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
  noiseBuffer = null
  lastPlayedAt = -Infinity
  userGestureSeen = false
  delegationInstalled = false
  soundEnabledCache = null
}
