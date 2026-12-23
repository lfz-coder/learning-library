import { sanitizeImportedHtml } from './htmlSanitize'
import type { WebScraperBridge } from './webScraper'

export interface ExtractedArticle {
  title: string
  html: string
  textLength: number
  needsLogin: boolean
  loginUrl: string
  loginReason: string
  imageUrls: string[]
}

const CSDN_HOST_RE = /(?:^|\.)csdn\.net$/i
const IGNORED_IFRAME_RE =
  /(?:googlesyndication|doubleclick|google-analytics|googletagmanager|adservice|adsense|challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile|disqus\.com|facebook\.com\/plugins|platform\.twitter\.com)/i

function escapeHtmlAttr(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function buildVideoLinkCardHtml(iframeUrl: string, title: string, pageUrl: string): string {
  let host = ''
  let pageHost = ''
  try {
    host = new URL(iframeUrl).host
  } catch {
    host = ''
  }
  try {
    const p = new URL(pageUrl)
    if (p.protocol === 'http:' || p.protocol === 'https:') {
      pageHost = p.host
    }
  } catch {
    pageHost = ''
  }
  const displayTitle = title.trim() || (host ? `来自 ${host} 的嵌入视频` : '原视频外链')
  const metaHtml = pageHost || host
    ? `<span class="koma-video-link-card__host">${escapeHtmlAttr(pageHost || host)}</span>`
    : ''
  const originLinkHtml =
    pageHost && pageUrl !== iframeUrl
      ? `<a class="koma-video-link-card__origin" href="${escapeHtmlAttr(pageUrl)}" target="_blank" rel="noopener noreferrer">原页观看</a>`
      : ''
  return (
    `<div class="koma-video-link-card" data-video-card="true" role="region" aria-label="原视频外链">` +
    `<div class="koma-video-link-card__body">` +
    `<span class="koma-video-link-card__badge">原视频外链</span>` +
    `<strong class="koma-video-link-card__title">${escapeHtmlAttr(displayTitle)}</strong>` +
    metaHtml +
    `</div>` +
    `<div class="koma-video-link-card__actions">` +
    `<a class="koma-video-link-card__action" href="${escapeHtmlAttr(iframeUrl)}" target="_blank" rel="noopener noreferrer">打开原视频 ↗</a>` +
    originLinkHtml +
    `</div>` +
    `</div>`
  )
}

function replaceIframesWithCards(rawHtml: string, pageUrl: string, pageTitle: string): string {
  return rawHtml.replace(/<iframe\b([^>]*)>[\s\S]*?<\/iframe>|<iframe\b([^>]*)\/?>/gi, (_full, a1?: string, a2?: string) => {
    const attrs = a1 ?? a2 ?? ''
    const srcM = attrs.match(/\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
    const rawSrc = (srcM?.[1] || srcM?.[2] || '').trim()
    if (!rawSrc || /^(?:about:|javascript:|data:)/i.test(rawSrc)) return ''
    let absUrl = ''
    try {
      const parsed = new URL(rawSrc, pageUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
      absUrl = parsed.toString()
    } catch {
      return ''
    }
    if (IGNORED_IFRAME_RE.test(absUrl)) return ''
    const titleM = attrs.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    const iframeTitle = decodeHtmlEntities((titleM?.[1] || titleM?.[2] || '').trim())
    return buildVideoLinkCardHtml(absUrl, iframeTitle || pageTitle, pageUrl)
  })
}

function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function decodeHtmlEntities(s: string): string {
  return s
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}

function guessImageExt(url: string, contentType = ''): string {
  const ct = contentType.toLowerCase()
  if (ct.includes('png')) return '.png'
  if (ct.includes('webp')) return '.webp'
  if (ct.includes('gif')) return '.gif'
  if (ct.includes('svg')) return '.svg'
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg'
  const pathPart = url.split('?')[0].split('#')[0].toLowerCase()
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif']) {
    if (pathPart.endsWith(ext)) return ext === '.jpeg' ? '.jpg' : ext
  }
  return '.png'
}

/**
 * Extract the inner HTML of a balanced container element matching a start pattern
 * (e.g. `<article`, `id="content_views"`, `<main`). Works identically in Android WebView & Node tests.
 */
function extractBalancedBlock(html: string, openTagPattern: RegExp): string | null {
  const match = openTagPattern.exec(html)
  if (!match || match.index === undefined) return null
  const tagNameMatch = match[0].match(/^<([a-z0-9]+)/i)
  if (!tagNameMatch) return null
  const tagName = tagNameMatch[1].toLowerCase()
  const startIdx = match.index + match[0].length
  const tokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, 'gi')
  tokenRe.lastIndex = startIdx
  let depth = 1
  let tok: RegExpExecArray | null
  while ((tok = tokenRe.exec(html)) !== null) {
    const isClose = Boolean(tok[1])
    const isSelfClose = tok[0].endsWith('/>')
    if (isClose) {
      depth--
      if (depth === 0) {
        return html.slice(startIdx, tok.index)
      }
    } else if (!isSelfClose) {
      depth++
    }
  }
  return html.slice(startIdx)
}

export function extractArticleFromHtml(rawHtml: string, pageUrl: string): ExtractedArticle {
  const html = rawHtml || ''
  let host = ''
  try {
    host = new URL(pageUrl).hostname.toLowerCase()
  } catch {
    host = ''
  }
  const isCsdn = CSDN_HOST_RE.test(host)

  // Title extraction
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  const title = decodeHtmlEntities(
    stripTags(h1Match || ogTitle || titleTag || '')
      .replace(/\s*[-_|–—]\s*(?:CSDN博客|CSDN|知乎|掘金).*$/i, '')
      .trim(),
  ) || pageUrl

  // Convert valid video/embed iframes into minimalist external video link cards before stripping non-content blocks
  const withVideoCards = replaceIframesWithCards(html, pageUrl, title)

  // Remove non-content blocks
  const cleaned = withVideoCards
    .replace(/<(script|style|noscript|iframe|svg|nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')

  // Candidate selectors in priority order
  const candidates: RegExp[] = isCsdn
    ? [
        /<div\b[^>]*\bid\s*=\s*["']content_views["'][^>]*>/i,
        /<div\b[^>]*\bclass\s*=\s*["'][^"']*(?:markdown_views|htmledit_views|article_content)[^"']*["'][^>]*>/i,
        /<article\b[^>]*>/i,
      ]
    : [
        /<article\b[^>]*>/i,
        /<main\b[^>]*>/i,
        /<div\b[^>]*\b(?:id|class)\s*=\s*["'][^"']*(?:markdown-body|article-content|post-content|entry-content|content_views|doc-content|main-content)[^"']*["'][^>]*>/i,
      ]

  let bodyHtml = ''
  for (const pat of candidates) {
    const block = extractBalancedBlock(cleaned, pat)
    if (block && stripTags(block).length >= 60) {
      bodyHtml = block
      break
    }
  }
  if (!bodyHtml) {
    const bodyBlock = extractBalancedBlock(cleaned, /<body\b[^>]*>/i)
    bodyHtml = bodyBlock ?? cleaned
  }

  // Normalize lazy-loaded images (data-src / data-original -> src)
  bodyHtml = bodyHtml.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
    const lazySrc =
      attrs.match(/\b(?:data-src|data-original|data-actualsrc|data-lazy-src)\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
    const normalSrc = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
    const chosen = (lazySrc?.[1] || lazySrc?.[2] || normalSrc?.[1] || normalSrc?.[2] || '').trim()
    if (!chosen || chosen.startsWith('data:')) return full
    let abs = chosen
    try {
      abs = new URL(chosen, pageUrl).toString()
    } catch {
      return full
    }
    const altM = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    const alt = altM ? altM[1] ?? altM[2] ?? '' : ''
    return `<img src="${abs.replaceAll('"', '&quot;')}" alt="${alt.replaceAll('"', '&quot;')}" loading="lazy" />`
  })

  // Resolve relative links so references stay valid
  bodyHtml = bodyHtml.replace(/(<a\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (full, pre: string, q: string, href: string) => {
    if (!href || href.startsWith('#') || /^(?:mailto:|tel:|javascript:)/i.test(href)) return full
    try {
      const abs = new URL(href, pageUrl).toString()
      return `${pre}${q}${abs}${q}`
    } catch {
      return full
    }
  })

  // Collect unique external image URLs
  const imageUrls: string[] = []
  const seenImgs = new Set<string>()
  const imgRe = /<img\b[^>]*\bsrc\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>/gi
  let im: RegExpExecArray | null
  while ((im = imgRe.exec(bodyHtml)) !== null) {
    const u = decodeHtmlEntities(im[1]).trim()
    if (u && !seenImgs.has(u)) {
      seenImgs.add(u)
      imageUrls.push(u)
    }
  }

  const plainText = stripTags(bodyHtml)
  const textLength = plainText.length

  // Detect login / verification walls
  const loginWallSignal =
    /(?:passport\.csdn\.net|passport\.bilibili\.com|\/login\b)/i.test(pageUrl) ||
    (isCsdn && /(?:登录查看全部|关注博主即可阅读全文|VIP文章|请登录后查看|登录\/注册)/i.test(html) && textLength < 400) ||
    (/(?:请先登录|登录后查看|Sign in to continue|Verify you are human)/i.test(plainText) && textLength < 300)

  const loginUrl = isCsdn ? 'https://passport.csdn.net/login' : pageUrl
  const loginReason = isCsdn
    ? '该 CSDN 文章需要登录账号后才能完整阅读，请在静音登录窗口中登录 CSDN 后点击「我已登录，继续」。'
    : '该页面需要登录或验证后才能完整抓取，请在静音登录窗口中完成后点击「我已登录，继续」。'

  const sanitized = sanitizeImportedHtml(`<h1>${title.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</h1>\n${bodyHtml}`)

  return {
    title,
    html: sanitized,
    textLength,
    needsLogin: loginWallSignal,
    loginUrl,
    loginReason,
    imageUrls,
  }
}

export async function downloadAndRewriteArticleImages(params: {
  html: string
  imageUrls: string[]
  sourceId: string
  referer: string
  scraper: WebScraperBridge
  taskId: string
  isCancelled: () => boolean
  maxImages?: number
}): Promise<{ html: string; downloadedAssets: string[] }> {
  const maxImages = params.maxImages ?? 40
  const targets = params.imageUrls.slice(0, maxImages)
  let updatedHtml = params.html
  const downloadedAssets: string[] = []

  for (const imgUrl of targets) {
    if (params.isCancelled()) {
      throw new Error('导入已取消')
    }
    try {
      const ext = guessImageExt(imgUrl)
      const assetRel = `assets/img-${params.taskId}-${shortHash(imgUrl)}${ext}`
      const destRelPath = `${params.sourceId}/${assetRel}`
      const res = await params.scraper.httpGet({
        url: imgUrl,
        referer: params.referer,
        responseType: 'file',
        destRelPath,
        timeoutMs: 12000,
        maxBytes: 12 * 1024 * 1024,
        taskId: params.taskId,
      })
      if (res.status >= 200 && res.status < 400 && res.bytes > 0) {
        downloadedAssets.push(destRelPath)
        const publicUrl = `/content/${encodeURIComponent(params.sourceId)}/${assetRel}`
        updatedHtml = updatedHtml
          .replaceAll(`"${imgUrl}"`, `"${publicUrl}"`)
          .replaceAll(`'${imgUrl}'`, `'${publicUrl}'`)
          .replaceAll(`"${imgUrl.replaceAll('&', '&amp;')}"`, `"${publicUrl}"`)
      }
    } catch {
      // Best-effort per image: keep original URL if a single image fails to download.
    }
  }

  return { html: updatedHtml, downloadedAssets }
}
