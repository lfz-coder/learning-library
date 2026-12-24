import { backendFetch } from './backend'
import { resolveDesktopUrlWithToken } from './desktopBridge'

export type DictionaryAccent = 'us' | 'uk'

export interface DictionaryMeaning {
  pos: string
  text: string
}

export interface DictionaryLookupResult {
  found: boolean
  available: boolean
  query: string
  word: string
  isPhrase: boolean
  phonetic: string
  meanings: DictionaryMeaning[]
  tags: string[]
  lemma: string | null
  lemmaHint: string | null
  collins?: number
  oxford?: boolean
  message?: string
}

const EDGE_TRIM = /^[\s"'`“”‘’()\[\]{}<>《》【】（）,.;:!?，。；：！？·•\-—–_/\\|*~]+|[\s"'`“”‘’()\[\]{}<>《》【】（）,.;:!?，。；：！？·•\-—–_/\\|*~]+$/g
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/
const ENGLISH_WORD_RE = /[A-Za-z]/

/**
 * Determine whether a selected text snippet is a valid English word or short English phrase
 * suitable for the dictionary lookup button.
 */
export function extractLookupCandidate(rawText: string): string | null {
  if (!rawText) return null
  const cleaned = rawText
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u00a0/g, ' ')
    .replace(EDGE_TRIM, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || cleaned.length > 64) return null
  if (CJK_RE.test(cleaned)) return null
  if (!ENGLISH_WORD_RE.test(cleaned)) return null
  const tokens = cleaned.split(' ')
  if (tokens.length > 6) return null
  // Reject code-like strings full of symbols
  if (/[{}[\]=<>@#$%^&*\\|;`~]/.test(cleaned)) return null
  return cleaned
}

const lookupCache = new Map<string, DictionaryLookupResult>()
const MAX_CACHE_ENTRIES = 120

export function clearDictionaryLookupCache(): void {
  lookupCache.clear()
}

export async function lookupDictionary(query: string, signal?: AbortSignal): Promise<DictionaryLookupResult> {
  const key = query.trim().toLowerCase()
  const cached = lookupCache.get(key)
  if (cached) return cached

  const res = await backendFetch(`/api/dictionary/lookup?q=${encodeURIComponent(query)}`, { signal })
  if (!res.ok) {
    let msg = '查词服务暂时不可用'
    try {
      const err = (await res.json()) as { error?: string }
      if (err?.error) msg = err.error
    } catch { /* ignore */ }
    throw new Error(msg)
  }
  const data = (await res.json()) as DictionaryLookupResult
  if (data.available !== false) {
    if (lookupCache.size >= MAX_CACHE_ENTRIES) {
      const firstKey = lookupCache.keys().next().value
      if (firstKey !== undefined) lookupCache.delete(firstKey)
    }
    lookupCache.set(key, data)
  }
  return data
}

export function formatDictionaryPlainText(entry: DictionaryLookupResult): string {
  const header = entry.phonetic ? `${entry.word} /${entry.phonetic}/` : entry.word
  if (!entry.found || !entry.meanings.length) return header
  const body = entry.meanings.map(m => (m.pos ? `${m.pos} ${m.text}` : m.text)).join('；')
  return `${header} — ${body}`
}

export function formatDictionaryNoteMarkdown(entry: DictionaryLookupResult): string {
  const parts: string[] = [`- **${entry.word}**`]
  if (entry.phonetic) parts.push(`\`/${entry.phonetic}/\``)
  if (entry.lemmaHint) parts.push(`*（${entry.lemmaHint}）*`)
  if (entry.found && entry.meanings.length) {
    const summary = entry.meanings
      .slice(0, 4)
      .map(m => (m.pos ? `${m.pos} ${m.text}` : m.text))
      .join('；')
    parts.push(`— ${summary}`)
  }
  return parts.join(' ')
}

let activeStop: (() => void) | null = null

export function stopSpeaking(): void {
  if (activeStop) {
    const stop = activeStop
    activeStop = null
    stop()
  }
}

function speakWithWebSpeech(
  text: string,
  accent: DictionaryAccent,
  onDone: () => void,
): () => void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    const t = window.setTimeout(onDone, 220)
    return () => window.clearTimeout(t)
  }
  const synth = window.speechSynthesis
  try {
    synth.cancel()
  } catch { /* ignore */ }

  let finished = false
  let safetyTimer: number | undefined
  const finish = () => {
    if (finished) return
    finished = true
    if (safetyTimer !== undefined) {
      window.clearTimeout(safetyTimer)
      safetyTimer = undefined
    }
    onDone()
  }

  const utterance = new SpeechSynthesisUtterance(text)
  const targetLang = accent === 'uk' ? 'en-GB' : 'en-US'
  utterance.lang = targetLang
  utterance.rate = 0.96

  try {
    const voices = synth.getVoices()
    const exact = voices.find(v => v.lang.toLowerCase() === targetLang.toLowerCase())
    const prefix = voices.find(v => v.lang.toLowerCase().startsWith(targetLang.toLowerCase().slice(0, 2)))
    if (exact) utterance.voice = exact
    else if (prefix) utterance.voice = prefix
  } catch { /* ignore */ }

  utterance.onend = finish
  utterance.onerror = finish
  // Headless or silent browsers may never fire onend; guarantee UI state resets cleanly
  safetyTimer = window.setTimeout(finish, Math.max(2500, text.length * 140))

  try {
    synth.speak(utterance)
  } catch {
    finish()
  }

  return () => {
    if (!finished) {
      finished = true
      if (safetyTimer !== undefined) window.clearTimeout(safetyTimer)
      try {
        synth.cancel()
      } catch { /* ignore */ }
    }
  }
}

/**
 * Dual-layer US/UK English pronunciation:
 * 1. For single words / short phrases, try backend cached human audio proxy.
 * 2. Seamlessly fall back to browser Web Speech API (en-US / en-GB) on failure,
 *    offline mode, timeout, or longer multi-word phrases.
 */
export function speakEnglish(
  text: string,
  accent: DictionaryAccent,
  callbacks: { onStart?: () => void; onEnd?: () => void } = {},
): () => void {
  stopSpeaking()
  const cleaned = text.trim()
  if (!cleaned) {
    callbacks.onEnd?.()
    return () => {}
  }

  let cancelled = false
  let innerStop: (() => void) | null = null
  const finish = () => {
    if (cancelled) return
    cancelled = true
    if (activeStop === stop) activeStop = null
    callbacks.onEnd?.()
  }

  const stop = () => {
    if (cancelled) return
    cancelled = true
    if (activeStop === stop) activeStop = null
    innerStop?.()
    innerStop = null
    callbacks.onEnd?.()
  }

  activeStop = stop
  callbacks.onStart?.()

  const wordCount = cleaned.split(/\s+/).length
  const preferWebSpeech = wordCount > 3 || cleaned.length > 40 || (typeof navigator !== 'undefined' && navigator.onLine === false)

  if (preferWebSpeech || typeof Audio === 'undefined') {
    innerStop = speakWithWebSpeech(cleaned, accent, finish)
    return stop
  }

  const audioUrl = resolveDesktopUrlWithToken(
    `/api/dictionary/audio?word=${encodeURIComponent(cleaned)}&accent=${accent}`,
  )
  const audio = new Audio()
  audio.preload = 'auto'
  let fellBack = false
  let fallbackTimer: number | undefined

  const cleanupAudio = () => {
    if (fallbackTimer !== undefined) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = undefined
    }
    audio.onplaying = null
    audio.onended = null
    audio.onerror = null
    try {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    } catch { /* ignore */ }
  }

  const triggerFallback = () => {
    if (cancelled || fellBack) return
    fellBack = true
    cleanupAudio()
    innerStop = speakWithWebSpeech(cleaned, accent, finish)
  }

  audio.onplaying = () => {
    if (fallbackTimer !== undefined) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = undefined
    }
  }
  audio.onended = () => {
    cleanupAudio()
    finish()
  }
  audio.onerror = triggerFallback

  innerStop = () => {
    cleanupAudio()
  }

  fallbackTimer = window.setTimeout(triggerFallback, 2400)
  audio.src = audioUrl
  const playPromise = audio.play()
  if (playPromise && typeof playPromise.catch === 'function') {
    playPromise.catch(triggerFallback)
  }

  return stop
}
