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

function decodeEntitiesForUriCheck(value: string): string {
  let out = value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
  out = out
    .replaceAll(/&colon;/gi, ':')
    .replaceAll(/&tab;/gi, '\t')
    .replaceAll(/&newline;/gi, '\n')
    .replaceAll(/&quot;/gi, '"')
    .replaceAll(/&apos;/gi, "'")
    .replaceAll(/&lt;/gi, '<')
    .replaceAll(/&gt;/gi, '>')
    .replaceAll(/&amp;/gi, '&')
  return out
}

function isDangerousUri(raw: string): boolean {
  const decoded = decodeEntitiesForUriCheck(raw)
  const compact = decoded.replace(/[\x00-\x20\x7f]+/g, '')
  return /^(?:javascript|vbscript|data\s*:\s*text\/html|data\s*:\s*application\/xhtml\+xml)/i.test(compact)
}

/** Fallback HTML sanitizer for Node/non-DOM environments (unit tests and headless workers). */
export function stripDangerousHtmlFallback(html: string): string {
  let out = html
    // Remove dangerous container tags (including SVG <script> / <foreignObject>) and their contents
    .replace(/<(script|style|iframe|object|embed|applet|noscript|form|template|foreignobject)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Remove self-closing / unclosed dangerous tags
    .replace(/<\/?(?:script|style|iframe|object|embed|applet|meta|base|link|form|foreignobject)\b[^>]*\/?>/gi, '')

  // Strip dangerous SVG <animate*>/<set> elements targeting href/xlink:href/event attrs or containing dangerous URIs
  const isDangerousSvgAnimAttrs = (attrs: string): boolean => {
    const attrNameMatch = attrs.match(/(?:^|[\s/])attributeName\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))/i)
    const targetAttr = decodeEntitiesForUriCheck(
      attrNameMatch?.[1] ?? attrNameMatch?.[2] ?? attrNameMatch?.[3] ?? '',
    ).trim().toLowerCase()
    if (
      targetAttr === 'href' ||
      targetAttr === 'xlink:href' ||
      targetAttr === 'src' ||
      targetAttr === 'action' ||
      targetAttr === 'formaction' ||
      targetAttr.startsWith('on')
    ) {
      return true
    }
    const valRe = /(?:^|[\s/])(?:values|to|from|by|href|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
    let m: RegExpExecArray | null
    while ((m = valRe.exec(attrs)) !== null) {
      const val = m[1] ?? m[2] ?? m[3] ?? ''
      if (val.split(';').some(part => isDangerousUri(part))) {
        return true
      }
    }
    return false
  }

  out = out.replace(/<(animate[a-z]*|set)\b([^>]*)>[\s\S]*?<\/\1\s*>/gi, (full, _tag, attrs: string) =>
    isDangerousSvgAnimAttrs(attrs) ? '' : full,
  )
  out = out.replace(/<(animate[a-z]*|set)\b([^>]*)\/?>/gi, (full, _tag, attrs: string) =>
    isDangerousSvgAnimAttrs(attrs) ? '' : full,
  )

  // Sanitize attributes tag-by-tag so `/onerror=...`, unquoted `javascript:...`, and entity-encoded URIs are all blocked
  out = out.replace(/<([a-z][a-z0-9:-]*)(\b[^>]*?)(\/?)>/gi, (_full, tagName: string, rawAttrs: string, selfClose: string) => {
    let attrs = rawAttrs
    let prev = ''
    while (prev !== attrs) {
      prev = attrs
      attrs = attrs.replace(/(?:[\s/]+)on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`/]+)/gi, '')
    }
    attrs = attrs.replace(
      /((?:^|[\s/])(?:(?:xlink:)?(?:href|src)|poster|action|formaction|data)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))/gi,
      (match, prefix: string, dq?: string, sq?: string, uq?: string) => {
        const val = dq ?? sq ?? uq ?? ''
        if (isDangerousUri(val)) {
          return `${prefix}""`
        }
        return match
      },
    )
    return `<${tagName}${attrs}${selfClose}>`
  })
  return out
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
