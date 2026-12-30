/**
 * Pluggable Theme Sound Pack Registry (Pure Web Audio API, 100% Offline)
 *
 * Each theme material family owns a cohesive, procedurally synthesized sound pack:
 *  - `plush`   : Low-passed muffled felt/cotton thumps, gentle fleece brush noise, warm muted wool chimes
 *  - `glass`   : Crystalline high-clarity bell harmonics & translucent droplet pings
 *  - `frosted` : Diffused satin-glass mid-high knocks & silky mist sweeps
 *  - `cartoon` : Playful bouncy pitch-bend bubbles, rubbery hops & upbeat staccato chimes
 *  - `manga`   : Crisp comic-pen nib taps, snappy panel clicks & bright paper flips
 *  - `classic` : Restrained warm woodblock taps & soft unobtrusive reading whispers
 *
 * Adding a new sound pack requires only adding an entry to `SOUND_PACKS` and referencing its ID
 * in `themeManifest.ts` — zero changes to Vue components.
 */

import type { SoundPackId } from './themeManifest'

export type { SoundPackId }

/** Legacy core sound kinds (100% preserved for existing callers). */
export type UiSoundKind = 'tap' | 'snap' | 'toggleOn' | 'toggleOff' | 'sheet' | 'page' | 'chime'

/** Full semantic UI sound events supported by every SoundPack. */
export type SoundEvent =
  | UiSoundKind
  | 'button'
  | 'tabSwitch'
  | 'modalOpen'
  | 'modalClose'
  | 'success'
  | 'bookmark'
  | 'error'
  | 'themePreview'

export const ALL_SOUND_EVENTS: readonly SoundEvent[] = [
  'tap',
  'button',
  'snap',
  'tabSwitch',
  'toggleOn',
  'toggleOff',
  'sheet',
  'modalOpen',
  'modalClose',
  'page',
  'chime',
  'success',
  'bookmark',
  'error',
  'themePreview',
] as const

export const SOUND_PACK_IDS: readonly SoundPackId[] = [
  'plush',
  'glass',
  'frosted',
  'cartoon',
  'manga',
  'classic',
] as const

export const DEFAULT_SOUND_PACK_ID: SoundPackId = 'classic'

export interface ToneScheduleOptions {
  type: OscillatorType
  startFreq: number
  endFreq: number
  startTime: number
  attack: number
  duration: number
  peakGain: number
  filterType?: BiquadFilterType
  filterFreq?: number
  filterQ?: number
}

export interface NoiseScheduleOptions {
  startTime: number
  attack: number
  duration: number
  peakGain: number
  filterType: BiquadFilterType
  startFreq: number
  endFreq?: number
  q?: number
  color?: 'pink' | 'brown' | 'white'
}

export interface SoundSynthHelpers {
  scheduleTone: (ctx: AudioContext, opts: ToneScheduleOptions) => void
  scheduleNoise: (ctx: AudioContext, opts: NoiseScheduleOptions) => void
}

export interface SoundPackProfile {
  /** Representative low-pass / brightness ceiling in Hz */
  brightnessHz: number
  /** Typical base pitch for tap/button in Hz */
  tapPitchHz: number
  /** Typical envelope softness (attack in ms) */
  attackMs: number
  /** Acoustic character tag */
  character: 'muffled-felt' | 'crystalline' | 'satin-mist' | 'bouncy-bubble' | 'crisp-paper' | 'warm-wood'
}

export interface SoundPackDescriptor {
  id: SoundPackId
  label: string
  shortTag: string
  description: string
  profile: SoundPackProfile
  /**
   * Optional offline foley sample URLs (e.g. `/assets/sounds/plush/tap.wav`).
   * When present, `uiSound.ts` decodes and caches these AudioBuffers locally for
   * realistic physical audio, falling back seamlessly to `play()` while loading or
   * in environments without fetch/decodeAudioData.
   */
  sampleUrls?: Partial<Record<SoundEvent, string>>
  /** Per-pack gain trim applied when playing sampled AudioBuffers (keeps volume gentle). */
  sampleGain?: number
  play: (ctx: AudioContext, event: SoundEvent, helpers: SoundSynthHelpers) => void
}

const PLUSH_SAMPLE_BASE = '/assets/sounds/plush'

/**
 * 1. PLUSH (软糯毛绒 · 绒布闷音) — Signature tactile wool/cotton pack
 *    - Primary: offline physically modeled fabric/cotton/felt/wool-mallet foley WAV samples
 *    - Fallback: low-pass muffled felt/cotton Web Audio synthesis (480–1180 Hz)
 */
const plushPack: SoundPackDescriptor = {
  id: 'plush',
  label: '软糯毛绒',
  shortTag: '绒布闷音',
  description: '离线实录感绒布摩擦、棉垫轻按与羊毛槌轻叩拟音，柔和治愈不刺耳',
  profile: {
    brightnessHz: 860,
    tapPitchHz: 270,
    attackMs: 7,
    character: 'muffled-felt',
  },
  sampleGain: 0.24,
  sampleUrls: {
    tap: `${PLUSH_SAMPLE_BASE}/tap.wav`,
    button: `${PLUSH_SAMPLE_BASE}/tap.wav`,
    snap: `${PLUSH_SAMPLE_BASE}/tab-switch.wav`,
    tabSwitch: `${PLUSH_SAMPLE_BASE}/tab-switch.wav`,
    page: `${PLUSH_SAMPLE_BASE}/tab-switch.wav`,
    toggleOn: `${PLUSH_SAMPLE_BASE}/toggle-on.wav`,
    toggleOff: `${PLUSH_SAMPLE_BASE}/toggle-off.wav`,
    sheet: `${PLUSH_SAMPLE_BASE}/modal-open.wav`,
    modalOpen: `${PLUSH_SAMPLE_BASE}/modal-open.wav`,
    modalClose: `${PLUSH_SAMPLE_BASE}/modal-close.wav`,
    chime: `${PLUSH_SAMPLE_BASE}/success.wav`,
    success: `${PLUSH_SAMPLE_BASE}/success.wav`,
    bookmark: `${PLUSH_SAMPLE_BASE}/success.wav`,
    themePreview: `${PLUSH_SAMPLE_BASE}/success.wav`,
    error: `${PLUSH_SAMPLE_BASE}/error.wav`,
  },
  play(ctx, event, { scheduleTone, scheduleNoise }) {
    const t0 = ctx.currentTime
    switch (event) {
      case 'tap':
      case 'button': {
        // Soft muffled cotton cushion thump + whisper felt brush
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 275,
          endFreq: 142,
          startTime: t0,
          attack: 0.007,
          duration: 0.046,
          peakGain: 0.062,
          filterType: 'lowpass',
          filterFreq: 760,
        })
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.006,
          duration: 0.032,
          peakGain: 0.022,
          filterType: 'lowpass',
          startFreq: 680,
          endFreq: 420,
          color: 'brown',
        })
        break
      }

      case 'snap':
      case 'tabSwitch': {
        // Pillowy squish-and-rebound puff
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 245,
          endFreq: 330,
          startTime: t0,
          attack: 0.006,
          duration: 0.052,
          peakGain: 0.058,
          filterType: 'lowpass',
          filterFreq: 900,
        })
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.005,
          duration: 0.036,
          peakGain: 0.024,
          filterType: 'bandpass',
          startFreq: 560,
          endFreq: 380,
          q: 0.9,
          color: 'brown',
        })
        break
      }

      case 'toggleOn': {
        // Warm cozy puff-up with muted wool overtone
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 265,
          endFreq: 420,
          startTime: t0,
          attack: 0.009,
          duration: 0.082,
          peakGain: 0.06,
          filterType: 'lowpass',
          filterFreq: 980,
        })
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 530,
          endFreq: 630,
          startTime: t0 + 0.012,
          attack: 0.01,
          duration: 0.072,
          peakGain: 0.02,
          filterType: 'lowpass',
          filterFreq: 950,
        })
        break
      }

      case 'toggleOff': {
        // Soft sinking settle into plush cushion
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 390,
          endFreq: 215,
          startTime: t0,
          attack: 0.009,
          duration: 0.084,
          peakGain: 0.056,
          filterType: 'lowpass',
          filterFreq: 740,
        })
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.008,
          duration: 0.044,
          peakGain: 0.018,
          filterType: 'lowpass',
          startFreq: 540,
          color: 'brown',
        })
        break
      }

      case 'sheet':
      case 'modalOpen': {
        // Gentle fleece blanket rustle + soft pillow thud
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.018,
          duration: 0.095,
          peakGain: 0.036,
          filterType: 'bandpass',
          startFreq: 520,
          endFreq: 310,
          q: 0.85,
          color: 'brown',
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 190,
          endFreq: 132,
          startTime: t0 + 0.006,
          attack: 0.012,
          duration: 0.072,
          peakGain: 0.034,
          filterType: 'lowpass',
          filterFreq: 520,
        })
        break
      }

      case 'modalClose': {
        // Softer descending cloth tuck
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.014,
          duration: 0.078,
          peakGain: 0.028,
          filterType: 'lowpass',
          startFreq: 460,
          endFreq: 260,
          color: 'brown',
        })
        break
      }

      case 'page': {
        // Soft woven cloth turn whisper
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.014,
          duration: 0.072,
          peakGain: 0.03,
          filterType: 'bandpass',
          startFreq: 600,
          endFreq: 340,
          q: 0.9,
          color: 'brown',
        })
        break
      }

      case 'error': {
        // Double muffled soft wool thump (never harsh)
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 210,
          endFreq: 150,
          startTime: t0,
          attack: 0.008,
          duration: 0.06,
          peakGain: 0.052,
          filterType: 'lowpass',
          filterFreq: 580,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 185,
          endFreq: 135,
          startTime: t0 + 0.072,
          attack: 0.008,
          duration: 0.07,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 540,
        })
        break
      }

      case 'themePreview': {
        // Signature plush preview: soft cushion squish + muted warm wool fifth (C5 -> G5)
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.008,
          duration: 0.042,
          peakGain: 0.026,
          filterType: 'lowpass',
          startFreq: 620,
          color: 'brown',
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 523.25,
          endFreq: 520,
          startTime: t0 + 0.01,
          attack: 0.014,
          duration: 0.18,
          peakGain: 0.052,
          filterType: 'lowpass',
          filterFreq: 1080,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 783.99,
          endFreq: 780,
          startTime: t0 + 0.068,
          attack: 0.014,
          duration: 0.22,
          peakGain: 0.044,
          filterType: 'lowpass',
          filterFreq: 1160,
        })
        break
      }

      case 'chime':
      case 'success':
      case 'bookmark': {
        // Warm muted felt-mallet two-note chime (C5 -> G5, heavily low-passed)
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 523.25,
          endFreq: 523.25,
          startTime: t0,
          attack: 0.012,
          duration: 0.19,
          peakGain: 0.05,
          filterType: 'lowpass',
          filterFreq: 1120,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 783.99,
          endFreq: 783.99,
          startTime: t0 + 0.068,
          attack: 0.012,
          duration: 0.23,
          peakGain: 0.044,
          filterType: 'lowpass',
          filterFreq: 1180,
        })
        break
      }
    }
  },
}

/**
 * 2. GLASS (透明玻璃 · 水晶泛音) — Crystalline clear high harmonics
 */
const glassPack: SoundPackDescriptor = {
  id: 'glass',
  label: '透明玻璃',
  shortTag: '水晶泛音',
  description: '清透高频水晶轻敲与铃音泛音，澄澈空灵',
  profile: {
    brightnessHz: 4600,
    tapPitchHz: 1480,
    attackMs: 2,
    character: 'crystalline',
  },
  play(ctx, event, { scheduleTone, scheduleNoise }) {
    const t0 = ctx.currentTime
    switch (event) {
      case 'tap':
      case 'button': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1480,
          endFreq: 1340,
          startTime: t0,
          attack: 0.002,
          duration: 0.036,
          peakGain: 0.044,
          filterType: 'lowpass',
          filterFreq: 4600,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 2960,
          endFreq: 2680,
          startTime: t0,
          attack: 0.001,
          duration: 0.024,
          peakGain: 0.016,
        })
        break
      }

      case 'snap':
      case 'tabSwitch': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1860,
          endFreq: 1560,
          startTime: t0,
          attack: 0.0015,
          duration: 0.034,
          peakGain: 0.046,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 3720,
          endFreq: 3120,
          startTime: t0,
          attack: 0.001,
          duration: 0.022,
          peakGain: 0.016,
        })
        break
      }

      case 'toggleOn': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1175,
          endFreq: 1760,
          startTime: t0,
          attack: 0.002,
          duration: 0.068,
          peakGain: 0.046,
        })
        break
      }

      case 'toggleOff': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1568,
          endFreq: 1046,
          startTime: t0,
          attack: 0.002,
          duration: 0.064,
          peakGain: 0.042,
        })
        break
      }

      case 'sheet':
      case 'modalOpen':
      case 'modalClose':
      case 'page': {
        const dur = event === 'page' ? 0.056 : 0.076
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.008,
          duration: dur,
          peakGain: 0.024,
          filterType: 'bandpass',
          startFreq: 2800,
          endFreq: 1850,
          q: 1.8,
          color: 'white',
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: event === 'modalClose' ? 1660 : 1975,
          endFreq: event === 'modalClose' ? 1318 : 2349,
          startTime: t0,
          attack: 0.004,
          duration: dur,
          peakGain: 0.018,
        })
        break
      }

      case 'error': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 988,
          endFreq: 740,
          startTime: t0,
          attack: 0.002,
          duration: 0.065,
          peakGain: 0.042,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 880,
          endFreq: 659,
          startTime: t0 + 0.065,
          attack: 0.002,
          duration: 0.075,
          peakGain: 0.038,
        })
        break
      }

      case 'chime':
      case 'success':
      case 'bookmark':
      case 'themePreview': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1318.5,
          endFreq: 1318.5,
          startTime: t0,
          attack: 0.003,
          duration: 0.18,
          peakGain: 0.042,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1975.5,
          endFreq: 1975.5,
          startTime: t0 + 0.052,
          attack: 0.003,
          duration: 0.22,
          peakGain: 0.036,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 2637.0,
          endFreq: 2637.0,
          startTime: t0 + 0.052,
          attack: 0.004,
          duration: 0.14,
          peakGain: 0.014,
        })
        break
      }
    }
  },
}

/**
 * 3. FROSTED (磨砂毛玻璃 · 柔雾轻叩) — Diffused satin-glass resonance
 */
const frostedPack: SoundPackDescriptor = {
  id: 'frosted',
  label: '磨砂毛玻璃',
  shortTag: '柔雾轻叩',
  description: '半透磨砂玻璃轻叩与柔雾丝滑气声，冷静克制',
  profile: {
    brightnessHz: 1950,
    tapPitchHz: 740,
    attackMs: 5,
    character: 'satin-mist',
  },
  play(ctx, event, { scheduleTone, scheduleNoise }) {
    const t0 = ctx.currentTime
    switch (event) {
      case 'tap':
      case 'button': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 740,
          endFreq: 510,
          startTime: t0,
          attack: 0.005,
          duration: 0.038,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 1680,
        })
        break
      }

      case 'snap':
      case 'tabSwitch': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 960,
          endFreq: 690,
          startTime: t0,
          attack: 0.004,
          duration: 0.034,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 1900,
        })
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.004,
          duration: 0.024,
          peakGain: 0.018,
          filterType: 'bandpass',
          startFreq: 1550,
          endFreq: 1100,
          q: 1.4,
          color: 'pink',
        })
        break
      }

      case 'toggleOn': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 610,
          endFreq: 910,
          startTime: t0,
          attack: 0.006,
          duration: 0.07,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 1850,
        })
        break
      }

      case 'toggleOff': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 840,
          endFreq: 540,
          startTime: t0,
          attack: 0.006,
          duration: 0.07,
          peakGain: 0.044,
          filterType: 'lowpass',
          filterFreq: 1650,
        })
        break
      }

      case 'sheet':
      case 'modalOpen':
      case 'modalClose':
      case 'page': {
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.014,
          duration: event === 'page' ? 0.064 : 0.084,
          peakGain: 0.032,
          filterType: 'bandpass',
          startFreq: 1480,
          endFreq: 920,
          q: 1.2,
          color: 'pink',
        })
        break
      }

      case 'error': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 460,
          endFreq: 320,
          startTime: t0,
          attack: 0.006,
          duration: 0.08,
          peakGain: 0.044,
          filterType: 'lowpass',
          filterFreq: 1200,
        })
        break
      }

      case 'chime':
      case 'success':
      case 'bookmark':
      case 'themePreview': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 659.25,
          endFreq: 659.25,
          startTime: t0,
          attack: 0.008,
          duration: 0.17,
          peakGain: 0.044,
          filterType: 'lowpass',
          filterFreq: 1950,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 987.77,
          endFreq: 987.77,
          startTime: t0 + 0.06,
          attack: 0.008,
          duration: 0.21,
          peakGain: 0.038,
          filterType: 'lowpass',
          filterFreq: 2050,
        })
        break
      }
    }
  },
}

/**
 * 4. CARTOON (明快卡通 · 泡泡弹跳) — Bouncy playful upward pitch-bend pops
 */
const cartoonPack: SoundPackDescriptor = {
  id: 'cartoon',
  label: '明快卡通',
  shortTag: '泡泡弹跳',
  description: '灵动弹跳泡泡音与轻快绘本三连音，活泼有趣',
  profile: {
    brightnessHz: 2900,
    tapPitchHz: 420,
    attackMs: 3,
    character: 'bouncy-bubble',
  },
  play(ctx, event, { scheduleTone, scheduleNoise }) {
    const t0 = ctx.currentTime
    switch (event) {
      case 'tap':
      case 'button': {
        // Cute upward bubble bloop!
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 380,
          endFreq: 760,
          startTime: t0,
          attack: 0.003,
          duration: 0.036,
          peakGain: 0.056,
          filterType: 'lowpass',
          filterFreq: 2800,
        })
        break
      }

      case 'snap':
      case 'tabSwitch': {
        // Bouncy rubber pop
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 420,
          endFreq: 860,
          startTime: t0,
          attack: 0.002,
          duration: 0.034,
          peakGain: 0.054,
          filterType: 'lowpass',
          filterFreq: 2900,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 680,
          endFreq: 520,
          startTime: t0 + 0.024,
          attack: 0.002,
          duration: 0.026,
          peakGain: 0.032,
        })
        break
      }

      case 'toggleOn': {
        // Double-hop cheerful bloop
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 440,
          endFreq: 740,
          startTime: t0,
          attack: 0.003,
          duration: 0.044,
          peakGain: 0.052,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 660,
          endFreq: 990,
          startTime: t0 + 0.036,
          attack: 0.003,
          duration: 0.05,
          peakGain: 0.048,
        })
        break
      }

      case 'toggleOff': {
        // Playful downward plop
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 760,
          endFreq: 310,
          startTime: t0,
          attack: 0.003,
          duration: 0.062,
          peakGain: 0.052,
          filterType: 'lowpass',
          filterFreq: 2400,
        })
        break
      }

      case 'sheet':
      case 'modalOpen':
      case 'modalClose':
      case 'page': {
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.008,
          duration: 0.058,
          peakGain: 0.026,
          filterType: 'bandpass',
          startFreq: 1650,
          endFreq: 720,
          q: 1.1,
          color: 'pink',
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: event === 'modalClose' ? 620 : 390,
          endFreq: event === 'modalClose' ? 350 : 660,
          startTime: t0 + 0.01,
          attack: 0.003,
          duration: 0.04,
          peakGain: 0.03,
        })
        break
      }

      case 'error': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 340,
          endFreq: 210,
          startTime: t0,
          attack: 0.004,
          duration: 0.075,
          peakGain: 0.05,
          filterType: 'lowpass',
          filterFreq: 1400,
        })
        break
      }

      case 'chime':
      case 'success':
      case 'bookmark':
      case 'themePreview': {
        // Upbeat 3-note cartoon hop (C5 -> E5 -> G5)
        const notes = [523.25, 659.25, 783.99]
        notes.forEach((freq, idx) => {
          scheduleTone(ctx, {
            type: 'sine',
            startFreq: freq * 0.94,
            endFreq: freq,
            startTime: t0 + idx * 0.048,
            attack: 0.004,
            duration: idx === 2 ? 0.17 : 0.085,
            peakGain: idx === 2 ? 0.048 : 0.042,
            filterType: 'lowpass',
            filterFreq: 2900,
          })
        })
        break
      }
    }
  },
}

/**
 * 5. MANGA (漫格轻漫 · 漫纸笔触) — Crisp ink-pen & comic page texture
 */
const mangaPack: SoundPackDescriptor = {
  id: 'manga',
  label: '漫格轻漫',
  shortTag: '漫纸笔触',
  description: '清脆蘸水笔轻点、漫格磁吸咔嗒与翻页纸沙沙声',
  profile: {
    brightnessHz: 2600,
    tapPitchHz: 640,
    attackMs: 2,
    character: 'crisp-paper',
  },
  play(ctx, event, { scheduleTone, scheduleNoise }) {
    const t0 = ctx.currentTime
    switch (event) {
      case 'tap':
      case 'button': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 640,
          endFreq: 340,
          startTime: t0,
          attack: 0.002,
          duration: 0.025,
          peakGain: 0.052,
          filterType: 'lowpass',
          filterFreq: 2400,
        })
        break
      }

      case 'snap':
      case 'tabSwitch': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 900,
          endFreq: 450,
          startTime: t0,
          attack: 0.002,
          duration: 0.024,
          peakGain: 0.056,
          filterType: 'lowpass',
          filterFreq: 2600,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 370,
          endFreq: 245,
          startTime: t0,
          attack: 0.002,
          duration: 0.028,
          peakGain: 0.028,
        })
        break
      }

      case 'toggleOn': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 480,
          endFreq: 760,
          startTime: t0,
          attack: 0.003,
          duration: 0.056,
          peakGain: 0.052,
          filterType: 'lowpass',
          filterFreq: 2500,
        })
        break
      }

      case 'toggleOff': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 620,
          endFreq: 370,
          startTime: t0,
          attack: 0.003,
          duration: 0.056,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 2200,
        })
        break
      }

      case 'sheet':
      case 'modalOpen':
      case 'modalClose':
      case 'page': {
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.01,
          duration: event === 'page' ? 0.062 : 0.08,
          peakGain: 0.036,
          filterType: 'bandpass',
          startFreq: 1560,
          endFreq: 820,
          q: 1.25,
          color: 'pink',
        })
        break
      }

      case 'error': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 320,
          endFreq: 210,
          startTime: t0,
          attack: 0.003,
          duration: 0.064,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 1500,
        })
        break
      }

      case 'chime':
      case 'success':
      case 'bookmark':
      case 'themePreview': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 880,
          endFreq: 880,
          startTime: t0,
          attack: 0.004,
          duration: 0.14,
          peakGain: 0.042,
          filterType: 'lowpass',
          filterFreq: 2600,
        })
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 1318.5,
          endFreq: 1318.5,
          startTime: t0 + 0.052,
          attack: 0.004,
          duration: 0.19,
          peakGain: 0.04,
          filterType: 'lowpass',
          filterFreq: 2900,
        })
        break
      }
    }
  },
}

/**
 * 6. CLASSIC (经典护眼 · 温润木韵) — Restrained, quiet wooden/paper tactile baseline
 */
const classicPack: SoundPackDescriptor = {
  id: 'classic',
  label: '经典护眼',
  shortTag: '温润木韵',
  description: '温润克制的木质轻点与柔和纸页气声，适合专注长文阅读',
  profile: {
    brightnessHz: 1800,
    tapPitchHz: 520,
    attackMs: 3,
    character: 'warm-wood',
  },
  play(ctx, event, { scheduleTone, scheduleNoise }) {
    const t0 = ctx.currentTime
    switch (event) {
      case 'tap':
      case 'button': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 520,
          endFreq: 295,
          startTime: t0,
          attack: 0.003,
          duration: 0.03,
          peakGain: 0.052,
          filterType: 'lowpass',
          filterFreq: 1800,
        })
        break
      }

      case 'snap':
      case 'tabSwitch': {
        scheduleTone(ctx, {
          type: 'triangle',
          startFreq: 840,
          endFreq: 430,
          startTime: t0,
          attack: 0.002,
          duration: 0.024,
          peakGain: 0.056,
          filterType: 'lowpass',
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
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 420,
          endFreq: 680,
          startTime: t0,
          attack: 0.004,
          duration: 0.062,
          peakGain: 0.056,
          filterType: 'lowpass',
          filterFreq: 2600,
        })
        break
      }

      case 'toggleOff': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 560,
          endFreq: 345,
          startTime: t0,
          attack: 0.004,
          duration: 0.062,
          peakGain: 0.05,
          filterType: 'lowpass',
          filterFreq: 2200,
        })
        break
      }

      case 'sheet':
      case 'modalOpen':
      case 'modalClose':
      case 'page': {
        const isPage = event === 'page'
        scheduleNoise(ctx, {
          startTime: t0,
          attack: 0.012,
          duration: isPage ? 0.058 : 0.078,
          peakGain: isPage ? 0.028 : 0.036,
          filterType: 'bandpass',
          startFreq: isPage ? 1320 : 1120,
          endFreq: 640,
          q: 1.1,
          color: 'pink',
        })
        break
      }

      case 'error': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 330,
          endFreq: 220,
          startTime: t0,
          attack: 0.005,
          duration: 0.075,
          peakGain: 0.048,
          filterType: 'lowpass',
          filterFreq: 1200,
        })
        break
      }

      case 'chime':
      case 'success':
      case 'bookmark':
      case 'themePreview': {
        scheduleTone(ctx, {
          type: 'sine',
          startFreq: 783.99,
          endFreq: 783.99,
          startTime: t0,
          attack: 0.005,
          duration: 0.17,
          peakGain: 0.048,
          filterType: 'lowpass',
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
          filterType: 'lowpass',
          filterFreq: 3400,
        })
        break
      }
    }
  },
}

export const SOUND_PACKS: Readonly<Record<SoundPackId, SoundPackDescriptor>> = {
  plush: plushPack,
  glass: glassPack,
  frosted: frostedPack,
  cartoon: cartoonPack,
  manga: mangaPack,
  classic: classicPack,
}

const VALID_SOUND_PACK_SET: ReadonlySet<string> = new Set(SOUND_PACK_IDS)
const VALID_SOUND_EVENT_SET: ReadonlySet<string> = new Set(ALL_SOUND_EVENTS)

export function isValidSoundPackId(value: string | null | undefined): value is SoundPackId {
  return Boolean(value && VALID_SOUND_PACK_SET.has(value))
}

export function isValidSoundEvent(value: string | null | undefined): value is SoundEvent {
  return Boolean(value && VALID_SOUND_EVENT_SET.has(value))
}

export function getSoundPack(id: SoundPackId | string | null | undefined): SoundPackDescriptor {
  if (id && isValidSoundPackId(id)) {
    return SOUND_PACKS[id]
  }
  return SOUND_PACKS[DEFAULT_SOUND_PACK_ID]
}
