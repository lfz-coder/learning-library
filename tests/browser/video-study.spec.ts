import { expect, test } from '@playwright/test'
import {
  buildVideoTimestampNoteMarkdown,
  emptyAbLoop,
  extractVideoTimestamps,
  formatTimestampToken,
  parseVideoTimestampText,
  setAbPointA,
  setAbPointB,
  shouldLoopBackToA,
  stepAbLoop,
} from '../../src/lib/videoStudy'

test.describe('videoStudy pure logic', () => {
  test('parses valid MM:SS and HH:MM:SS timestamps and rejects invalid ones', () => {
    expect(parseVideoTimestampText('00:00')).toBe(0)
    expect(parseVideoTimestampText('01:24')).toBe(84)
    expect(parseVideoTimestampText('1:02:05')).toBe(3725)
    expect(parseVideoTimestampText('12:59')).toBe(779)

    expect(parseVideoTimestampText('01:60')).toBeNull()
    expect(parseVideoTimestampText('1:60:00')).toBeNull()
    expect(parseVideoTimestampText('99:99')).toBeNull()
    expect(parseVideoTimestampText('abc')).toBeNull()
    expect(parseVideoTimestampText('')).toBeNull()
  })

  test('extracts single-video and multi-video timestamp tokens', () => {
    const tokens = extractVideoTimestamps('先看 [00:12] 再看 [#2 01:05] 忽略 [99:99] 和 [1:02:03]')
    expect(tokens).toHaveLength(3)
    expect(tokens[0]).toMatchObject({ label: '00:12', seconds: 12, videoIndex: 0, explicitVideo: false })
    expect(tokens[1]).toMatchObject({ label: '01:05', seconds: 65, videoIndex: 1, explicitVideo: true })
    expect(tokens[2]).toMatchObject({ label: '1:02:03', seconds: 3723, videoIndex: 0, explicitVideo: false })
  })

  test('formats timestamp tokens and builds markdown with optional screenshot', () => {
    expect(formatTimestampToken(84, 0, 1)).toBe('[01:24]')
    expect(formatTimestampToken(84, 1, 2)).toBe('[#2 01:24]')

    const textOnly = buildVideoTimestampNoteMarkdown({ time: 15, text: '关键推导' })
    expect(textOnly).toBe('- [00:15] 关键推导')

    const withImage = buildVideoTimestampNoteMarkdown({
      time: 84,
      text: '关键帧分析',
      imageUrl: '/content/_media/frame.jpg',
    })
    expect(withImage).toBe('- [01:24] 关键帧分析\n  ![视频截图 01:24](/content/_media/frame.jpg)')

    const imageOnly = buildVideoTimestampNoteMarkdown({
      time: 5,
      imageUrl: '/content/_media/frame.jpg',
    })
    expect(imageOnly).toBe('- [00:05] 视频帧截图\n  ![视频截图 00:05](/content/_media/frame.jpg)')
  })

  test('A-B loop state machine handles set A, too-short guard, swap when B < A, loop check, and clear', () => {
    let state = emptyAbLoop()
    expect(state).toEqual({ a: null, b: null, active: false })

    // Invalid duration
    const inv = stepAbLoop(state, 5, 0)
    expect(inv.action).toBe('invalid')

    // Set A at 10s
    const stepA = stepAbLoop(state, 10, 60)
    expect(stepA.action).toBe('set-a')
    expect(stepA.state).toEqual({ a: 10, b: null, active: false })
    state = stepA.state

    // Too short (< 0.5s)
    const tooShort = stepAbLoop(state, 10.2, 60)
    expect(tooShort.action).toBe('too-short')
    expect(tooShort.state).toEqual(state)

    // Set B < A (auto-swaps to [4, 10])
    const stepBSwap = stepAbLoop(state, 4, 60)
    expect(stepBSwap.action).toBe('set-b')
    expect(stepBSwap.state).toEqual({ a: 4, b: 10, active: true })
    state = stepBSwap.state

    // Loop back boundary
    expect(shouldLoopBackToA(state, 9.5)).toBe(false)
    expect(shouldLoopBackToA(state, 9.96)).toBe(true)
    expect(shouldLoopBackToA(state, 10.1)).toBe(true)

    // Clear on third step
    const cleared = stepAbLoop(state, 6, 60)
    expect(cleared.action).toBe('clear')
    expect(cleared.state).toEqual({ a: null, b: null, active: false })
    expect(shouldLoopBackToA(cleared.state, 10)).toBe(false)

    // Explicit set A then set B
    const explicitA = setAbPointA(emptyAbLoop(), 8, 60)
    expect(explicitA.state).toEqual({ a: 8, b: null, active: false })
    const explicitB = setAbPointB(explicitA.state, 14, 60)
    expect(explicitB.state).toEqual({ a: 8, b: 14, active: true })
  })
})
