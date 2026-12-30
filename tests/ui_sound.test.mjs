import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  ALL_SOUND_EVENTS,
  SOUND_ENABLED_KEY,
  SOUND_PACKS,
  SOUND_PACK_IDS,
  SOUND_THROTTLE_MS,
  SOUND_VOLUME_KEY,
  getActiveSoundPackId,
  getCachedSampleCount,
  getSoundPack,
  getSoundVolume,
  isSoundEnabled,
  playUiSound,
  preloadSoundPackSamples,
  readSoundEnabled,
  readSoundVolume,
  resetUiSoundForTests,
  setActiveSoundPack,
  setSoundEnabled,
  setSoundVolume,
} from '../src/lib/uiSound.ts'
import {
  THEME_MANIFEST,
  VALID_THEME_MODES,
  getThemeDescriptor,
  resolveMaterialFamily,
  resolveSoundPackId,
} from '../src/lib/themeManifest.ts'

function createFakeAudioParam(initial = 0) {
  const ops = []
  return {
    value: initial,
    ops,
    setValueAtTime(val, t) {
      ops.push({ fn: 'setValueAtTime', val, t })
    },
    linearRampToValueAtTime(val, t) {
      ops.push({ fn: 'linearRampToValueAtTime', val, t })
    },
    exponentialRampToValueAtTime(val, t) {
      assert.ok(val > 0, `exponentialRampToValueAtTime requires positive value, got ${val}`)
      ops.push({ fn: 'exponentialRampToValueAtTime', val, t })
    },
  }
}

function createFakeAudioContextClass({ initialState = 'running', rejectResume = false } = {}) {
  const instances = []

  class FakeAudioContext {
    constructor() {
      this.state = initialState
      this.currentTime = 1.0
      this.sampleRate = 44100
      this.destination = { kind: 'destination' }
      this.oscillators = []
      this.gains = []
      this.filters = []
      this.bufferSources = []
      this.resumeCalls = 0
      instances.push(this)
    }

    resume() {
      this.resumeCalls += 1
      if (rejectResume) {
        return Promise.reject(new Error('Autoplay blocked'))
      }
      this.state = 'running'
      return Promise.resolve()
    }

    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: createFakeAudioParam(440),
        connectedTo: [],
        startedAt: null,
        stoppedAt: null,
        connect(target) {
          this.connectedTo.push(target)
          return target
        },
        start(t) {
          this.startedAt = t
        },
        stop(t) {
          this.stoppedAt = t
        },
      }
      this.oscillators.push(osc)
      return osc
    }

    createGain() {
      const g = {
        gain: createFakeAudioParam(1),
        connectedTo: [],
        connect(target) {
          this.connectedTo.push(target)
          return target
        },
      }
      this.gains.push(g)
      return g
    }

    createBiquadFilter() {
      const f = {
        type: 'lowpass',
        frequency: createFakeAudioParam(1000),
        Q: createFakeAudioParam(1),
        connectedTo: [],
        connect(target) {
          this.connectedTo.push(target)
          return target
        },
      }
      this.filters.push(f)
      return f
    }

    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length)
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData() {
          return data
        },
      }
    }

    createBufferSource() {
      const src = {
        buffer: null,
        connectedTo: [],
        startedAt: null,
        stoppedAt: null,
        connect(target) {
          this.connectedTo.push(target)
          return target
        },
        start(t) {
          this.startedAt = t
        },
        stop(t) {
          this.stoppedAt = t
        },
      }
      this.bufferSources.push(src)
      return src
    }
  }

  return { FakeAudioContext, instances }
}

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      map.set(k, String(v))
    },
    removeItem(k) {
      map.delete(k)
    },
    clear() {
      map.clear()
    },
  }
}

function withTestEnv(overrides, fn) {
  const saved = {
    AudioContext: globalThis.AudioContext,
    webkitAudioContext: globalThis.webkitAudioContext,
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    window: globalThis.window,
    performance: globalThis.performance,
  }

  try {
    resetUiSoundForTests()
    globalThis.localStorage = overrides.localStorage ?? createMemoryStorage()
    if ('AudioContext' in overrides) {
      globalThis.AudioContext = overrides.AudioContext
    } else {
      delete globalThis.AudioContext
    }
    delete globalThis.webkitAudioContext
    globalThis.document = overrides.document ?? {
      querySelectorAll: () => [],
    }
    globalThis.window = overrides.window ?? {
      matchMedia: () => ({ matches: false }),
    }
    if (overrides.performance) {
      globalThis.performance = overrides.performance
    }
    const result = fn()
    if (result && typeof result.then === 'function') {
      return result.finally(() => {
        resetUiSoundForTests()
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete globalThis[k]
          else globalThis[k] = v
        }
      })
    }
    resetUiSoundForTests()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
    return result
  } catch (err) {
    resetUiSoundForTests()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
    throw err
  }
}

test('synthesizes all 5 sound scenes with soft fade-in/out envelopes', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()
  let now = 1000
  const fakePerf = { now: () => now }

  withTestEnv({ AudioContext: FakeAudioContext, performance: fakePerf }, () => {
    assert.equal(readSoundEnabled(), true)
    assert.equal(isSoundEnabled(), true)

    const kinds = ['tap', 'snap', 'toggleOn', 'toggleOff', 'sheet', 'page', 'chime']
    for (const kind of kinds) {
      now += 100
      const played = playUiSound(kind)
      assert.equal(played, true, `expected ${kind} to play`)
    }

    assert.equal(instances.length, 1, 'AudioContext should be reused as a singleton')
    const ctx = instances[0]
    // tap(1) + snap(2) + toggleOn(1) + toggleOff(1) + chime(2) = 7 oscillators
    assert.equal(ctx.oscillators.length, 7)
    // sheet(1) + page(1) = 2 buffer sources
    assert.equal(ctx.bufferSources.length, 2)
    // Every gain envelope must fade in from 0.0001 and decay back to 0.0001 with restrained peak <= 0.1
    assert.equal(ctx.gains.length, 9)
    for (const g of ctx.gains) {
      assert.equal(g.gain.ops[0].fn, 'setValueAtTime')
      assert.equal(g.gain.ops[0].val, 0.0001)
      assert.equal(g.gain.ops[1].fn, 'linearRampToValueAtTime')
      assert.ok(g.gain.ops[1].val > 0 && g.gain.ops[1].val <= 0.1, `gain peak should be soft: ${g.gain.ops[1].val}`)
      assert.equal(g.gain.ops[2].fn, 'exponentialRampToValueAtTime')
      assert.equal(g.gain.ops[2].val, 0.0001)
    }
  })
})

test('global throttle suppresses rapid duplicate sounds within 35ms', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()
  let now = 500
  const fakePerf = { now: () => now }

  withTestEnv({ AudioContext: FakeAudioContext, performance: fakePerf }, () => {
    assert.equal(playUiSound('tap'), true)
    now += SOUND_THROTTLE_MS - 5
    assert.equal(playUiSound('tap'), false, 'second sound inside throttle window should be suppressed')
    assert.equal(playUiSound('snap', { bypassThrottle: true }), true, 'bypassThrottle should override window')
    now += SOUND_THROTTLE_MS + 1
    assert.equal(playUiSound('tap'), true, 'sound after throttle window should play')
    assert.equal(instances[0].oscillators.length, 4) // tap(1) + snap(2) + tap(1)
  })
})

test('disabling sound immediately silences playback and persists to localStorage', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()
  const storage = createMemoryStorage()
  let now = 1000
  const fakePerf = { now: () => now }

  withTestEnv({ AudioContext: FakeAudioContext, localStorage: storage, performance: fakePerf }, () => {
    setSoundEnabled(false)
    assert.equal(storage.getItem(SOUND_ENABLED_KEY), '0')
    assert.equal(isSoundEnabled(), false)
    assert.equal(playUiSound('tap'), false)
    assert.equal(instances.length, 0, 'AudioContext must not even be created while disabled')

    // Force preview (used for toggleOff feedback) still works
    assert.equal(playUiSound('toggleOff', { force: true }), true)
    assert.equal(instances.length, 1)

    now += 100
    setSoundEnabled(true)
    assert.equal(storage.getItem(SOUND_ENABLED_KEY), '1')
    assert.equal(playUiSound('chime'), true)
  })
})

test('auto-silences while any <video> or <audio> element is playing', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()
  let now = 1000
  const fakePerf = { now: () => now }
  const mediaList = [{ paused: false, ended: false }]

  withTestEnv(
    {
      AudioContext: FakeAudioContext,
      performance: fakePerf,
      document: { querySelectorAll: () => mediaList },
    },
    () => {
      assert.equal(playUiSound('tap'), false, 'must silence while video/audio is playing')
      assert.equal(instances.length, 0)

      // Once paused, sound resumes normally
      mediaList[0].paused = true
      now += 100
      assert.equal(playUiSound('tap'), true)
      assert.equal(instances.length, 1)

      // Playing but ended should also allow sounds
      mediaList[0].paused = false
      mediaList[0].ended = true
      now += 100
      assert.equal(playUiSound('snap'), true)
    },
  )
})

test('respects prefers-reduced-motion and gracefully degrades without AudioContext', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()

  withTestEnv(
    {
      AudioContext: FakeAudioContext,
      window: { matchMedia: () => ({ matches: true }) },
    },
    () => {
      assert.equal(playUiSound('tap'), false)
      assert.equal(instances.length, 0)
    },
  )

  withTestEnv({ AudioContext: undefined }, () => {
    assert.doesNotThrow(() => {
      assert.equal(playUiSound('tap'), false)
      assert.equal(playUiSound('chime'), false)
    })
  })
})

test('resumes suspended AudioContext safely without throwing on autoplay rejection', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass({
    initialState: 'suspended',
    rejectResume: true,
  })

  withTestEnv({ AudioContext: FakeAudioContext }, () => {
    assert.doesNotThrow(() => {
      assert.equal(playUiSound('tap'), true)
    })
    assert.equal(instances.length, 1)
    assert.equal(instances[0].resumeCalls, 1)
  })
})

test('all 6 theme sound packs synthesize every semantic SoundEvent offline with soft envelopes', () => {
  assert.deepEqual(
    [...SOUND_PACK_IDS].sort(),
    ['cartoon', 'classic', 'frosted', 'glass', 'manga', 'plush'],
  )

  let now = 1000
  const fakePerf = { now: () => now }

  for (const packId of SOUND_PACK_IDS) {
    const { FakeAudioContext, instances } = createFakeAudioContextClass()
    withTestEnv({ AudioContext: FakeAudioContext, performance: fakePerf }, () => {
      setActiveSoundPack(packId)
      assert.equal(getActiveSoundPackId(), packId)
      const pack = getSoundPack(packId)
      assert.equal(pack.id, packId)
      assert.ok(pack.label.length > 0)
      assert.ok(pack.shortTag.length > 0)

      for (const event of ALL_SOUND_EVENTS) {
        now += 100
        const ok = playUiSound(event)
        assert.equal(ok, true, `pack "${packId}" should play event "${event}"`)
      }

      assert.equal(instances.length, 1)
      const ctx = instances[0]
      assert.ok(ctx.gains.length >= ALL_SOUND_EVENTS.length, `pack "${packId}" must create gain nodes`)
      for (const g of ctx.gains) {
        assert.equal(g.gain.ops[0].fn, 'setValueAtTime')
        assert.equal(g.gain.ops[0].val, 0.0001)
        assert.equal(g.gain.ops[1].fn, 'linearRampToValueAtTime')
        assert.ok(g.gain.ops[1].val > 0 && g.gain.ops[1].val <= 0.1, `pack "${packId}" gain peak too loud: ${g.gain.ops[1].val}`)
        assert.equal(g.gain.ops[2].fn, 'exponentialRampToValueAtTime')
        assert.equal(g.gain.ops[2].val, 0.0001)
      }
    })
  }
})

test('sound packs have distinct acoustic signatures (plush muffled felt vs glass crystal vs cartoon bounce)', () => {
  const characters = new Set(SOUND_PACK_IDS.map(id => SOUND_PACKS[id].profile.character))
  const pitches = new Set(SOUND_PACK_IDS.map(id => SOUND_PACKS[id].profile.tapPitchHz))
  assert.equal(characters.size, 6, 'every theme family must have a distinct acoustic character')
  assert.equal(pitches.size, 6, 'every theme family must have a distinct tap pitch')

  // Plush must be warmly low-passed & lower pitched than glass
  assert.ok(SOUND_PACKS.plush.profile.brightnessHz <= 1000)
  assert.ok(SOUND_PACKS.glass.profile.brightnessHz >= 4000)
  assert.ok(SOUND_PACKS.plush.profile.tapPitchHz < SOUND_PACKS.classic.profile.tapPitchHz)
  assert.ok(SOUND_PACKS.classic.profile.tapPitchHz < SOUND_PACKS.glass.profile.tapPitchHz)

  // Inspect actual synthesized Web Audio parameters for plush vs glass vs cartoon
  const inspectTap = (packId) => {
    const { FakeAudioContext, instances } = createFakeAudioContextClass()
    let now = 2000
    withTestEnv({ AudioContext: FakeAudioContext, performance: { now: () => (now += 100) } }, () => {
      playUiSound('tap', { packId })
    })
    return instances[0]
  }

  const plushCtx = inspectTap('plush')
  const glassCtx = inspectTap('glass')
  const cartoonCtx = inspectTap('cartoon')

  // Plush tap combines low-passed thump + soft felt noise transient
  assert.equal(plushCtx.oscillators.length, 1)
  assert.equal(plushCtx.bufferSources.length, 1, 'plush tap should include soft fleece brush noise')
  assert.ok(plushCtx.filters[0].frequency.ops[0].val <= 900, 'plush tap must be softly low-passed')
  assert.ok(plushCtx.oscillators[0].frequency.ops[0].val <= 320, 'plush tap pitch should be warm and low')

  // Glass tap uses high-clarity crystalline harmonics (> 1200Hz)
  assert.equal(glassCtx.oscillators.length, 2)
  assert.ok(glassCtx.oscillators[0].frequency.ops[0].val >= 1200)
  assert.ok(glassCtx.oscillators[1].frequency.ops[0].val >= 2400)

  // Cartoon tap bends pitch UPWARD like a playful bubble pop
  const cartoonFreqOps = cartoonCtx.oscillators[0].frequency.ops
  assert.ok(cartoonFreqOps[1].val > cartoonFreqOps[0].val, 'cartoon tap should bend pitch upward')
})

test('sound volume persists, scales gain smoothly, and mutes at 0', () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()
  const storage = createMemoryStorage()
  let now = 1000

  withTestEnv({ AudioContext: FakeAudioContext, localStorage: storage, performance: { now: () => (now += 100) } }, () => {
    assert.equal(readSoundVolume(), 1)
    setSoundVolume(0.5)
    assert.equal(storage.getItem(SOUND_VOLUME_KEY), '0.5')
    assert.equal(getSoundVolume(), 0.5)

    assert.equal(playUiSound('tap', { packId: 'classic' }), true)
    const halfGain = instances[0].gains[0].gain.ops[1].val

    setSoundVolume(1)
    assert.equal(playUiSound('tap', { packId: 'classic' }), true)
    const fullGain = instances[0].gains[1].gain.ops[1].val
    assert.ok(Math.abs(fullGain - halfGain * 2) < 0.0005, `expected fullGain (${fullGain}) ≈ 2 * halfGain (${halfGain})`)

    setSoundVolume(0)
    assert.equal(playUiSound('tap', { packId: 'classic' }), false, 'volume 0 should suppress normal playback')
  })
})

test('all 24 legacy ThemeMode IDs remain 100% compatible with materialFamily & soundPackId mapping', () => {
  const LEGACY_24_THEMES = [
    'koma-paper', 'koma-sky', 'koma-grid', 'koma-night',
    'plush-cream', 'plush-cocoa',
    'cartoon-peach', 'cartoon-starlight',
    'glass-glacier', 'glass-obsidian',
    'frosted-mist', 'frosted-dusk',
    'light', 'eink', 'paper', 'mist', 'sage', 'rose', 'sepia',
    'forest', 'dark', 'mocha', 'midnight', 'dusk',
  ]
  assert.equal(THEME_MANIFEST.length, 24)
  for (const id of LEGACY_24_THEMES) {
    assert.ok(VALID_THEME_MODES.has(id), `missing legacy theme ${id}`)
    const desc = getThemeDescriptor(id)
    assert.equal(desc.id, id)
    assert.ok(SOUND_PACKS[desc.soundPackId], `theme ${id} must map to a registered SoundPack`)
  }
  assert.equal(resolveMaterialFamily('plush-cream'), 'plush')
  assert.equal(resolveSoundPackId('plush-cream'), 'plush')
  assert.equal(resolveMaterialFamily('plush-cocoa'), 'plush')
  assert.equal(resolveSoundPackId('plush-cocoa'), 'plush')
  assert.equal(resolveMaterialFamily('koma-paper'), 'manga')
  assert.equal(resolveSoundPackId('koma-paper'), 'manga')
  assert.equal(resolveMaterialFamily('glass-glacier'), 'glass')
  assert.equal(resolveMaterialFamily('frosted-mist'), 'frosted')
  assert.equal(resolveMaterialFamily('cartoon-peach'), 'cartoon')
  assert.equal(resolveMaterialFamily('paper'), 'classic')
  // Unknown ID gracefully falls back to paper / classic
  assert.equal(resolveMaterialFamily('nonexistent-theme'), 'classic')
  assert.equal(resolveSoundPackId('nonexistent-theme'), 'classic')
})

test('offline plush foley WAV sample pack exists, stays <= 120KB, and has valid non-silent PCM waveforms', () => {
  const plushPack = getSoundPack('plush')
  assert.ok(plushPack.sampleUrls, 'plush pack must declare offline sampleUrls')

  const uniqueUrls = Array.from(new Set(Object.values(plushPack.sampleUrls)))
  assert.ok(uniqueUrls.length >= 8, `expected at least 8 unique plush foley samples, got ${uniqueUrls.length}`)

  let totalBytes = 0
  for (const url of uniqueUrls) {
    assert.ok(url.startsWith('/assets/sounds/plush/'), `unexpected sample URL: ${url}`)
    const filePath = path.resolve(process.cwd(), 'public', url.slice(1))
    assert.ok(fs.existsSync(filePath), `missing offline plush sample: ${filePath}`)
    const buf = fs.readFileSync(filePath)
    totalBytes += buf.byteLength

    // Validate RIFF/WAVE header & 16-bit PCM mono format
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF', `${url} must be RIFF`)
    assert.equal(buf.toString('ascii', 8, 12), 'WAVE', `${url} must be WAVE`)
    const numChannels = buf.readUInt16LE(22)
    const sampleRate = buf.readUInt32LE(24)
    const bitsPerSample = buf.readUInt16LE(34)
    assert.equal(numChannels, 1, `${url} should be mono`)
    assert.ok(sampleRate >= 16000 && sampleRate <= 48000, `${url} unexpected sampleRate ${sampleRate}`)
    assert.equal(bitsPerSample, 16, `${url} should be 16-bit PCM`)

    // Compute RMS over PCM payload (starts at byte 44 for standard 44-byte WAV header)
    const sampleCount = Math.floor((buf.byteLength - 44) / 2)
    assert.ok(sampleCount > 400, `${url} waveform too short`)
    let sumSq = 0
    for (let i = 0; i < sampleCount; i++) {
      const s = buf.readInt16LE(44 + i * 2) / 32768
      sumSq += s * s
    }
    const rms = Math.sqrt(sumSq / sampleCount)
    assert.ok(rms > 0.04 && rms < 0.75, `${url} RMS (${rms.toFixed(4)}) should be audible and non-clipping`)
  }

  assert.ok(totalBytes <= 120 * 1024, `plush sample pack total (${totalBytes} B) exceeds 120KB budget`)
})

test('offline sample AudioBuffer loads, caches, plays, and falls back gracefully when fetch fails', async () => {
  const { FakeAudioContext, instances } = createFakeAudioContextClass()
  // Extend FakeAudioContext with decodeAudioData
  FakeAudioContext.prototype.decodeAudioData = async function decodeAudioData(arrayBuf) {
    assert.ok(arrayBuf.byteLength > 0)
    return {
      numberOfChannels: 1,
      length: 2205,
      sampleRate: 22050,
      duration: 0.1,
      getChannelData: () => new Float32Array(2205),
    }
  }

  const savedFetch = globalThis.fetch
  let fetchCalls = 0
  let failFetch = false
  let now = 5000

  try {
    globalThis.fetch = async (url) => {
      fetchCalls += 1
      if (failFetch) {
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0) } }
      }
      assert.ok(String(url).startsWith('/assets/sounds/plush/'))
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return new Uint8Array(64).buffer
        },
      }
    }

    await withTestEnv({ AudioContext: FakeAudioContext, performance: { now: () => (now += 100) } }, async () => {
      setActiveSoundPack('plush')
      const loaded = await preloadSoundPackSamples('plush')
      assert.ok(loaded >= 8, `expected >= 8 decoded samples, got ${loaded}`)
      assert.equal(getCachedSampleCount(), loaded)

      // Subsequent playUiSound uses cached AudioBufferSourceNode (zero oscillators!)
      const ctx = instances[0]
      const oscBefore = ctx.oscillators.length
      const bufBefore = ctx.bufferSources.length
      assert.equal(playUiSound('tap'), true)
      assert.equal(ctx.oscillators.length, oscBefore, 'cached foley sample should not synthesize oscillator beep')
      assert.equal(ctx.bufferSources.length, bufBefore + 1, 'cached foley sample should play via AudioBufferSourceNode')

      // Repeated preload hits cache without re-fetching
      const callsBefore = fetchCalls
      await preloadSoundPackSamples('plush')
      assert.equal(fetchCalls, callsBefore, 'cached samples must not be fetched again')
    })

    // Failure case: fetch 404 gracefully falls back to Web Audio synth without throwing
    failFetch = true
    await withTestEnv({ AudioContext: FakeAudioContext, performance: { now: () => (now += 100) } }, async () => {
      setActiveSoundPack('plush')
      const loaded = await preloadSoundPackSamples('plush')
      assert.equal(loaded, 0)
      assert.equal(playUiSound('tap'), true, 'should seamlessly fall back to Web Audio synthesis')
    })
  } finally {
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  }
})
