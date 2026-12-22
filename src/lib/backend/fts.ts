/**
 * TypeScript port of server/search_index.py tokenization, FTS5 query builder,
 * plain-text extraction, and snippet highlighting for on-device SQLite FTS5.
 */

const CJK_CHAR_RE = /([\u3400-\u9fff\uf900-\ufaff])/g
const CJK_RUN_FULL_RE = /^[\u3400-\u9fff\uf900-\ufaff]+$/
const QUERY_TOKEN_RE = /[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9+#_\u00c0-\u024f\u0400-\u04ff]+/g
const WS_RE = /\s+/g

const BASE64_URI_RE = /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]+/gi
const SCRIPT_STYLE_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi
const HTML_BLOCK_TAG_RE = /<\/?(?:p|div|section|article|header|footer|aside|main|nav|blockquote|pre|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|hr|br|figure|figcaption|details|summary)\b[^>]*>/gi
const HTML_ANY_TAG_RE = /<[^>]+>/g

export function tokenizeForFts(text: string): string {
  if (!text) return ''
  return text.replace(CJK_CHAR_RE, ' $1 ').replace(WS_RE, ' ').trim()
}

export function extractQueryTerms(query: string): string[] {
  if (!query) return []
  return query.trim().match(QUERY_TOKEN_RE) ?? []
}

export function buildFtsQuery(query: string): string {
  const tokens = extractQueryTerms(query)
  if (!tokens.length) return ''
  const clauses: string[] = []
  for (const tok of tokens) {
    if (CJK_RUN_FULL_RE.test(tok)) {
      const phrase = Array.from(tok).join(' ')
      clauses.push(`"${phrase}"`)
    } else {
      const escaped = tok.replaceAll('"', '""')
      clauses.push(`"${escaped}"*`)
    }
  }
  return clauses.join(' ')
}

function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
}

export function extractSearchableText(rawHtml: string): string {
  if (!rawHtml) return ''
  let text = rawHtml.replace(BASE64_URI_RE, ' ')
  text = text.replace(SCRIPT_STYLE_RE, ' ')
  text = text.replace(HTML_BLOCK_TAG_RE, ' ')
  text = text.replace(HTML_ANY_TAG_RE, '')
  text = decodeHtmlEntities(text)
  return text.replace(WS_RE, ' ').trim()
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (!ranges.length) return []
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = [[ranges[0][0], ranges[0][1]]]
  for (let i = 1; i < ranges.length; i++) {
    const [start, end] = ranges[i]
    const last = merged[merged.length - 1]
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

export function buildSnippet(body: string, query: string, windowSize = 140): {
  snippet: string
  highlights: Array<[number, number]>
} {
  const cleanBody = (body || '').replace(WS_RE, ' ').trim()
  if (!cleanBody) return { snippet: '', highlights: [] }

  const terms = extractQueryTerms(query)
  const uniqueTerms: string[] = []
  const seen = new Set<string>()
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const low = term.toLowerCase()
    if (low && !seen.has(low)) {
      seen.add(low)
      uniqueTerms.push(term)
    }
  }

  const lowerBody = cleanBody.toLowerCase()
  let firstPos = -1
  for (const term of uniqueTerms) {
    const idx = lowerBody.indexOf(term.toLowerCase())
    if (idx >= 0 && (firstPos < 0 || idx < firstPos)) {
      firstPos = idx
    }
  }

  let start = 0
  if (firstPos >= 0) {
    start = Math.max(0, firstPos - Math.floor(windowSize / 3))
  }
  let end = Math.min(cleanBody.length, start + windowSize)
  if (end - start < windowSize && start > 0) {
    start = Math.max(0, end - windowSize)
  }

  let slice = cleanBody.slice(start, end)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < cleanBody.length ? '…' : ''
  const snippet = `${prefix}${slice}${suffix}`
  const lowerSnippet = snippet.toLowerCase()

  const ranges: Array<[number, number]> = []
  for (const term of uniqueTerms) {
    const low = term.toLowerCase()
    let pos = 0
    while (pos < lowerSnippet.length) {
      const idx = lowerSnippet.indexOf(low, pos)
      if (idx < 0) break
      ranges.push([idx, idx + low.length])
      pos = idx + Math.max(1, low.length)
    }
  }

  return { snippet, highlights: mergeRanges(ranges) }
}

export function formatDisplayTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const h = Math.floor(safe / 3600)
  const m = Math.floor((safe % 3600) / 60)
  const s = safe % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
