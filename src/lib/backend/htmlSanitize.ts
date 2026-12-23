import DOMPurify from 'dompurify'

const SAFE_MEDIA_URL_RE = /^(?:\/content\/|assets\/|\.\.\/assets\/|https?:\/\/|capacitor:\/\/|file:\/\/)/i
const DANGEROUS_URI_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function decodeBasicEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function isSafeMediaUrl(raw: string): boolean {
  const trimmed = decodeBasicEntities(raw).trim()
  if (!trimmed || DANGEROUS_URI_RE.test(trimmed)) return false
  return SAFE_MEDIA_URL_RE.test(trimmed) || !trimmed.includes(':')
}

function extractAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = attrs.match(re)
  if (!m) return null
  return decodeBasicEntities(m[1] ?? m[2] ?? '')
}

function hasBoolAttr(attrs: string, name: string): boolean {
  const re = new RegExp(`(?:^|\\s)${name}(?:\\s*=|\\s|$)`, 'i')
  return re.test(attrs)
}

/**
 * Strictly sanitize a `<video>...</video>` or `<audio>...</audio>` block by rebuilding it
 * from whitelisted tags (`video`, `audio`, `source`, `track`) and safe attributes only.
 * Any nested `<script>`, `<img>`, event handlers (`on*`), or `javascript:` URLs are stripped.
 */
export function sanitizeMediaBlockHtml(rawBlock: string): string {
  const openMatch = rawBlock.match(/^<(video|audio)\b([^>]*)>([\s\S]*?)<\/\1>$/i)
  if (!openMatch) return ''
  const tag = openMatch[1].toLowerCase() as 'video' | 'audio'
  const outerAttrs = openMatch[2] || ''
  const innerHtml = openMatch[3] || ''

  const attrs: string[] = ['controls']
  if (tag === 'video') {
    attrs.push('playsinline')
    if (hasBoolAttr(outerAttrs, 'muted')) attrs.push('muted')
  }
  const preload = extractAttr(outerAttrs, 'preload')
  if (preload && /^(?:none|metadata|auto)$/i.test(preload.trim())) {
    attrs.push(`preload="${escapeAttr(preload.trim().toLowerCase())}"`)
  }
  const src = extractAttr(outerAttrs, 'src')
  if (src && isSafeMediaUrl(src)) {
    attrs.push(`src="${escapeAttr(src.trim())}"`)
  }
  if (tag === 'video') {
    const poster = extractAttr(outerAttrs, 'poster')
    if (poster && isSafeMediaUrl(poster)) {
      attrs.push(`poster="${escapeAttr(poster.trim())}"`)
    }
  }
  for (const dataAttr of ['data-quality-label', 'data-has-audio']) {
    const val = extractAttr(outerAttrs, dataAttr)
    if (val && val.trim()) {
      attrs.push(`${dataAttr}="${escapeAttr(val.trim().slice(0, 64))}"`)
    }
  }

  const children: string[] = []
  const sourceRe = /<source\b([^>]*)\/?>/gi
  let sm: RegExpExecArray | null
  while ((sm = sourceRe.exec(innerHtml)) !== null) {
    const sSrc = extractAttr(sm[1], 'src')
    if (!sSrc || !isSafeMediaUrl(sSrc)) continue
    const sType = extractAttr(sm[1], 'type')
    const safeType = sType && /^[a-z0-9.+/-]+(?:;\s*[a-z0-9.=_-]+)*$/i.test(sType.trim())
      ? ` type="${escapeAttr(sType.trim())}"`
      : ''
    children.push(`<source src="${escapeAttr(sSrc.trim())}"${safeType} />`)
  }

  const trackRe = /<track\b([^>]*)\/?>/gi
  let tm: RegExpExecArray | null
  while ((tm = trackRe.exec(innerHtml)) !== null) {
    const tSrc = extractAttr(tm[1], 'src')
    if (!tSrc || !isSafeMediaUrl(tSrc)) continue
    const kindRaw = (extractAttr(tm[1], 'kind') || 'subtitles').trim().toLowerCase()
    const kind = /^(?:subtitles|captions|descriptions|chapters|metadata)$/.test(kindRaw) ? kindRaw : 'subtitles'
    const srclang = (extractAttr(tm[1], 'srclang') || 'zh').trim().slice(0, 16)
    const label = (extractAttr(tm[1], 'label') || '字幕').trim().slice(0, 64)
    const defAttr = hasBoolAttr(tm[1], 'default') ? ' default' : ''
    children.push(
      `<track kind="${escapeAttr(kind)}" src="${escapeAttr(tSrc.trim())}" srclang="${escapeAttr(srclang)}" label="${escapeAttr(label)}"${defAttr} />`,
    )
  }

  if (!src && !children.length) return ''
  const body = children.length ? `\n${children.join('\n')}\n` : ''
  return `<${tag} ${attrs.join(' ')}>${body}</${tag}>`
}

/** Fallback HTML sanitizer for Node/non-DOM environments (unit tests). */
function stripDangerousHtmlFallback(html: string): string {
  return html
    // Remove dangerous container tags and their contents
    .replace(/<(script|style|iframe|object|embed|applet|noscript|form|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Remove self-closing / unclosed dangerous tags
    .replace(/<\/?(?:script|style|iframe|object|embed|applet|meta|base|link|form)\b[^>]*\/?>/gi, '')
    // Remove inline event handlers (onclick=..., onerror=..., onload=...)
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Neutralize javascript: / vbscript: / data:text/html URIs in href/src/xlink:href/poster
    .replace(
      /(\b(?:href|src|xlink:href|poster|action|formaction)\s*=\s*)(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi,
      '$1""',
    )
}

/**
 * Sanitize HTML generated from imported documents (EPUB, DOCX, etc.) so untrusted files
 * cannot inject scripts, event handlers, or dangerous URLs into stored snapshots.
 */
export function sanitizeImportedHtml(html: string): string {
  if (!html) return ''
  if (typeof document !== 'undefined' && typeof DOMPurify?.sanitize === 'function') {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
      ADD_TAGS: ['video', 'audio', 'source', 'track'],
      ADD_ATTR: [
        'controls',
        'playsinline',
        'muted',
        'preload',
        'poster',
        'kind',
        'srclang',
        'label',
        'default',
        'data-page',
        'data-quality-label',
        'data-has-audio',
        'data-video-card',
      ],
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
    })
  }
  return stripDangerousHtmlFallback(html)
}
