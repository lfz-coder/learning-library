import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { DictionaryLookupResult, DictionaryMeaning } from '../dictionary'

export interface EcdictRow {
  word: string
  phonetic?: string | null
  definition?: string | null
  translation?: string | null
  pos?: string | null
  collins?: number | null
  oxford?: number | null
  tag?: string | null
  bnc?: number | null
  frq?: number | null
  exchange?: string | null
}

export interface OfflineDictionaryStatus {
  available: boolean
  entries: number
  sizeBytes: number
  fileName: string
}

export interface OfflineDictionaryStore {
  status(): Promise<OfflineDictionaryStatus>
  queryExact(word: string): Promise<EcdictRow | null>
  pickAndInstall(): Promise<OfflineDictionaryStatus>
  installFromBytes(bytes: Uint8Array, fileName?: string): Promise<OfflineDictionaryStatus>
  remove(): Promise<{ removed: boolean; freedBytes: number }>
}

interface OfflineDictionaryPluginInterface {
  status(): Promise<OfflineDictionaryStatus>
  queryWord(options: { word: string }): Promise<{ rows: EcdictRow[] }>
  pickAndInstall(): Promise<OfflineDictionaryStatus>
  installFromBase64(options: { base64: string; fileName?: string }): Promise<OfflineDictionaryStatus>
  installFromPath(options: { path: string; fileName?: string }): Promise<OfflineDictionaryStatus>
  downloadAndInstall(options: {
    url: string
    headers?: Record<string, string>
    taskId?: string
  }): Promise<OfflineDictionaryStatus>
  cancelDownload(): Promise<{ cancelled: boolean }>
  remove(): Promise<{ removed: boolean; freedBytes: number }>
  addListener(
    eventName: 'dictionaryDownloadProgress',
    listenerFunc: (event: { taskId: string; loadedBytes: number; totalBytes: number; percent: number }) => void,
  ): Promise<PluginListenerHandle>
}

const OfflineDictionaryNative = registerPlugin<OfflineDictionaryPluginInterface>('OfflineDictionary')

export async function downloadAndInstallOfflineDictionaryNative(
  url: string,
  headers?: Record<string, string>,
  onProgress?: (ev: { loadedBytes: number; totalBytes: number; percent: number }) => void,
): Promise<OfflineDictionaryStatus> {
  if (typeof window === 'undefined' || !Capacitor.isNativePlatform()) {
    throw new Error('一键同步离线词典仅在安卓客户端支持')
  }
  const taskId = `dict-${Date.now()}`
  let listener: PluginListenerHandle | null = null
  try {
    if (onProgress) {
      listener = await OfflineDictionaryNative.addListener('dictionaryDownloadProgress', ev => {
        if (ev.taskId === taskId) {
          onProgress({
            loadedBytes: ev.loadedBytes,
            totalBytes: ev.totalBytes,
            percent: ev.percent,
          })
        }
      })
    }
    return await OfflineDictionaryNative.downloadAndInstall({ url, headers, taskId })
  } finally {
    if (listener) {
      await listener.remove().catch(() => {})
    }
  }
}

export async function cancelOfflineDictionaryDownloadNative(): Promise<void> {
  if (typeof window === 'undefined' || !Capacitor.isNativePlatform()) return
  await OfflineDictionaryNative.cancelDownload().catch(() => {})
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

function pickBestRow(rows: EcdictRow[], word: string): EcdictRow | null {
  if (!rows.length) return null
  for (const r of rows) {
    if (r.word === word && (r.translation || '').trim()) return r
  }
  for (const r of rows) {
    if ((r.translation || '').trim()) return r
  }
  return rows[0]
}

/** Native Android implementation backed by OfflineDictionaryPlugin.java (read-only SQLite + streaming SAF copy). */
export class CapacitorOfflineDictionaryStore implements OfflineDictionaryStore {
  private isNative(): boolean {
    return typeof window !== 'undefined' && Capacitor.isNativePlatform()
  }

  async status(): Promise<OfflineDictionaryStatus> {
    if (!this.isNative()) {
      return { available: false, entries: 0, sizeBytes: 0, fileName: '' }
    }
    return OfflineDictionaryNative.status()
  }

  async queryExact(word: string): Promise<EcdictRow | null> {
    if (!this.isNative()) return null
    const res = await OfflineDictionaryNative.queryWord({ word })
    return pickBestRow(res.rows || [], word)
  }

  async pickAndInstall(): Promise<OfflineDictionaryStatus> {
    if (!this.isNative()) {
      throw new Error('离线词典挂载仅在安卓客户端支持')
    }
    return OfflineDictionaryNative.pickAndInstall()
  }

  async installFromBytes(bytes: Uint8Array, fileName = 'ecdict.db'): Promise<OfflineDictionaryStatus> {
    if (!this.isNative()) {
      throw new Error('离线词典挂载仅在安卓客户端支持')
    }
    return OfflineDictionaryNative.installFromBase64({
      base64: uint8ToBase64(bytes),
      fileName,
    })
  }

  async remove(): Promise<{ removed: boolean; freedBytes: number }> {
    if (!this.isNative()) {
      return { removed: false, freedBytes: 0 }
    }
    return OfflineDictionaryNative.remove()
  }
}

// ==================== ECDICT Lookup Logic (ported from server/dictionary.py) ====================

const TAG_LABELS: Record<string, string> = {
  cet4: 'CET4',
  cet6: 'CET6',
  ky: '考研',
  ielts: 'IELTS',
  toefl: 'TOEFL',
  gre: 'GRE',
  gk: '高考',
  zk: '中考',
}

const TAG_PRIORITY = ['cet4', 'cet6', 'ky', 'ielts', 'toefl', 'gre', 'gk', 'zk'] as const

const EXCHANGE_FORM_LABELS: Record<string, string> = {
  p: '过去式',
  d: '过去分词',
  i: '现在分词',
  '3': '第三人称单数',
  s: '复数',
  r: '比较级',
  t: '最高级',
}

const EDGE_TRIM_RE =
  /^[\s"'`“”‘’()\[\]{}<>《》【】（）,.;:!?，。；：！？·•\-—–_/\\|*~]+|[\s"'`“”‘’()\[\]{}<>《》【】（）,.;:!?，。；：！？·•\-—–_/\\|*~]+$/g
const HAS_ENGLISH_RE = /[A-Za-z]/
const POS_PREFIX_RE =
  /^(vt\.\s*&\s*vi|vi\.\s*&\s*vt|n|v|vt|vi|adj|adv|prep|conj|pron|art|num|int|interj|aux|abbr|pl|det|modal|a|ad|na)\.\s*(.+)$/i
const REDIRECT_ONLY_RE =
  /^(?:[a-zA-Z\-']+的)?(?:过去式|过去分词|现在分词|复数|第三人称单数|比较级|最高级)(?:和|与|及|、)?(?:过去式|过去分词|现在分词|复数|第三人称单数|比较级|最高级)?[。.]?$/

const POS_NORMALIZE: Record<string, string> = {
  a: 'adj.',
  ad: 'adv.',
  na: 'n./adj.',
  interj: 'int.',
}

export function cleanDictQuery(raw: string): string {
  if (!raw) return ''
  return raw
    .slice(0, 512)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u00a0/g, ' ')
    .replace(EDGE_TRIM_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseDictMeanings(translation?: string | null): DictionaryMeaning[] {
  if (!translation) return []
  const normalized = translation.replace(/\\n/g, '\n').replace(/\\r/g, '')
  const items: DictionaryMeaning[] = []
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const m = line.match(POS_PREFIX_RE)
    if (m) {
      const rawPos = m[1].replace(/\s+/g, '').toLowerCase()
      const pos = POS_NORMALIZE[rawPos] ?? `${rawPos}.`
      const text = m[2].trim()
      if (text) items.push({ pos, text })
    } else {
      items.push({ pos: '', text: line })
    }
  }
  return items
}

export function parseDictTags(tagStr?: string | null, limit = 4): string[] {
  if (!tagStr) return []
  const codes = new Set(tagStr.split(/\s+/).map(s => s.trim().toLowerCase()).filter(Boolean))
  const out: string[] = []
  for (const code of TAG_PRIORITY) {
    if (codes.has(code)) {
      out.push(TAG_LABELS[code])
      if (out.length >= limit) break
    }
  }
  return out
}

function parseExchange(exchange?: string | null): Record<string, string> {
  const result: Record<string, string> = {}
  if (!exchange) return result
  for (const part of exchange.split('/')) {
    const idx = part.indexOf(':')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k && v) result[k] = v
  }
  return result
}

function describeExchangeForms(codeStr: string): string {
  const labels: string[] = []
  for (const ch of codeStr) {
    const lbl = EXCHANGE_FORM_LABELS[ch]
    if (lbl && !labels.includes(lbl)) labels.push(lbl)
  }
  return labels.join(' / ')
}

function isRedirectOnly(meanings: DictionaryMeaning[]): boolean {
  if (!meanings.length) return true
  if (meanings.length > 2) return false
  return meanings.every(m => REDIRECT_ONLY_RE.test(m.text.trim()))
}

function generateLemmaCandidates(word: string): Array<[string, string]> {
  const low = word.toLowerCase()
  if (low.length <= 2 || low.includes(' ')) return []
  const out: Array<[string, string]> = []
  const seen = new Set<string>([low])
  const add = (cand: string, label: string) => {
    if (cand.length >= 2 && !seen.has(cand)) {
      seen.add(cand)
      out.push([cand, label])
    }
  }
  if (low.endsWith("'s")) add(low.slice(0, -2), '所有格')
  if (low.endsWith('ies') && low.length > 4) add(low.slice(0, -3) + 'y', '复数 / 第三人称单数')
  if (low.endsWith('ves') && low.length > 4) {
    add(low.slice(0, -3) + 'f', '复数')
    add(low.slice(0, -3) + 'fe', '复数')
  }
  if (/(?:ses|xes|zes|ches|shes|oes)$/.test(low) && low.length > 4) add(low.slice(0, -2), '复数 / 第三人称单数')
  if (low.endsWith('s') && !low.endsWith('ss') && low.length > 3) add(low.slice(0, -1), '复数 / 第三人称单数')
  if (low.endsWith('ied') && low.length > 4) add(low.slice(0, -3) + 'y', '过去式 / 过去分词')
  if (low.endsWith('ed') && low.length > 4) {
    const stem = low.slice(0, -2)
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2] && !'aeiou'.includes(stem[stem.length - 1])) {
      add(stem.slice(0, -1), '过去式 / 过去分词')
    }
    add(stem, '过去式 / 过去分词')
    add(low.slice(0, -1), '过去式 / 过去分词')
  }
  if (low.endsWith('ying') && low.length > 5) add(low.slice(0, -4) + 'ie', '现在分词')
  if (low.endsWith('ing') && low.length > 5) {
    const stem = low.slice(0, -3)
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2] && !'aeiou'.includes(stem[stem.length - 1])) {
      add(stem.slice(0, -1), '现在分词')
    }
    add(stem, '现在分词')
    add(stem + 'e', '现在分词')
  }
  return out
}

export async function lookupOfflineDictionary(
  store: OfflineDictionaryStore,
  rawQuery: string,
): Promise<DictionaryLookupResult> {
  let cleaned = cleanDictQuery(rawQuery)
  if (!cleaned || !HAS_ENGLISH_RE.test(cleaned)) {
    throw new Error('请输入需要查询的英文单词或短语')
  }
  if (cleaned.length > 120) cleaned = cleaned.slice(0, 120).trim()
  const isPhrase = cleaned.split(/\s+/).length > 1

  const st = await store.status()
  if (!st.available) {
    return {
      found: false,
      available: false,
      query: cleaned,
      word: cleaned,
      isPhrase,
      phonetic: '',
      meanings: [],
      tags: [],
      lemma: null,
      lemmaHint: null,
      message: '尚未挂载离线词典（ecdict.db），可在「资料管理 → 存储与路径」导入本地词典文件后离线秒查。',
    }
  }

  let row = await store.queryExact(cleaned)
  if (!row && cleaned.includes('_')) row = await store.queryExact(cleaned.replace(/_/g, ' '))
  if (!row && cleaned.includes('-')) row = await store.queryExact(cleaned.replace(/-/g, ' '))

  let lemmaWord: string | null = null
  let lemmaHint: string | null = null
  let lemmaRow: EcdictRow | null = null

  if (row) {
    const ex = parseExchange(row.exchange)
    const baseLemma = ex['0']
    if (baseLemma && baseLemma.toLowerCase() !== row.word.toLowerCase()) {
      lemmaWord = baseLemma
      const formDesc = describeExchangeForms(ex['1'] || '')
      lemmaHint = formDesc ? `${formDesc} · 原形 ${baseLemma}` : `原形 ${baseLemma}`
      lemmaRow = await store.queryExact(baseLemma)
    }

    let meanings = parseDictMeanings(row.translation)
    let phonetic = (row.phonetic || '').trim()
    let tags = parseDictTags(row.tag)

    const isProperNounMismatch =
      cleaned[0] === cleaned[0].toLowerCase() &&
      Boolean(row.word) &&
      row.word[0] === row.word[0].toUpperCase() &&
      lemmaRow !== null &&
      Boolean(lemmaRow.word) &&
      lemmaRow.word[0] === lemmaRow.word[0].toLowerCase()

    if (lemmaRow && (isRedirectOnly(meanings) || isProperNounMismatch)) {
      const lemmaMeanings = parseDictMeanings(lemmaRow.translation)
      if (lemmaMeanings.length) {
        meanings = lemmaMeanings
        if (!phonetic || isProperNounMismatch) phonetic = (lemmaRow.phonetic || '').trim() || phonetic
        if (!tags.length || isProperNounMismatch) tags = parseDictTags(lemmaRow.tag)
      }
    }

    return {
      found: meanings.length > 0,
      available: true,
      query: cleaned,
      word: row.word,
      isPhrase,
      phonetic,
      meanings,
      tags,
      lemma: lemmaWord,
      lemmaHint,
      collins: row.collins ? Number(row.collins) : undefined,
      oxford: Boolean(row.oxford),
    }
  }

  // Fallback: rule-based lemmatization
  if (!isPhrase) {
    for (const [cand, label] of generateLemmaCandidates(cleaned)) {
      const candRow = await store.queryExact(cand)
      if (candRow) {
        const meanings = parseDictMeanings(candRow.translation)
        if (meanings.length) {
          return {
            found: true,
            available: true,
            query: cleaned,
            word: cleaned,
            isPhrase: false,
            phonetic: (candRow.phonetic || '').trim(),
            meanings,
            tags: parseDictTags(candRow.tag),
            lemma: candRow.word,
            lemmaHint: `${label} · 原形 ${candRow.word}`,
          }
        }
      }
    }
  }

  return {
    found: false,
    available: true,
    query: cleaned,
    word: cleaned,
    isPhrase,
    phonetic: '',
    meanings: [],
    tags: [],
    lemma: null,
    lemmaHint: null,
    message: '离线词典暂未收录该词条，可直接点击上方 US / UK 按钮朗读或手动加入生词本。',
  }
}
