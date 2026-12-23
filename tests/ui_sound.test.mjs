import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SOUND_ENABLED_KEY,
  SOUND_THROTTLE_MS,
  isSoundEnabled,
  playUiSound,
  readSoundEnabled,
  resetUiSoundForTests,
  setSoundEnabled,
} from '../src/lib/uiSound.ts'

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
    return fn()
  } finally {
    resetUiSoundForTests()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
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
