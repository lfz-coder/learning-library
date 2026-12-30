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
const WECHAT_HOST_RE = /(?:^|\.)mp\.weixin\.qq\.com$/i
const PLACEHOLDER_IMG_RE =
  /^(?:data:image\/(?:gif|svg\+xml);|about:blank$|javascript:|#)|(?:placeholder|spacer|blank|transparent|loading)\.(?:gif|png|svg)(?:$|[?#])/i
const IGNORED_IFRAME_RE =
  /(?:googlesyndication|doubleclick|google-analytics|googletagmanager|adservice|adsense|challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile|disqus\.com|facebook\.com\/plugins|platform\.twitter\.com)/i

export const DEFAULT_MAX_ARTICLE_IMAGES = 120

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

export function guessImageExt(url: string, contentType = ''): string {
  const ct = contentType.toLowerCase()
  if (ct.includes('png')) return '.png'
  if (ct.includes('webp')) return '.webp'
  if (ct.includes('gif')) return '.gif'
  if (ct.includes('svg')) return '.svg'
  if (ct.includes('avif')) return '.avif'
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg'
  try {
    const parsed = new URL(url)
    const fmt = (parsed.searchParams.get('wx_fmt') || parsed.searchParams.get('format') || '').trim().toLowerCase()
    if (fmt === 'jpeg' || fmt === 'jpg') return '.jpg'
    if (fmt === 'webp') return '.webp'
    if (fmt === 'gif') return '.gif'
    if (fmt === 'png') return '.png'
    if (fmt === 'svg') return '.svg'
    if (fmt === 'avif') return '.avif'
  } catch {
    const qm = /[?&](?:wx_fmt|format)=([a-z0-9]+)/i.exec(url)
    if (qm) {
      const fmt = qm[1].toLowerCase()
      if (fmt === 'jpeg' || fmt === 'jpg') return '.jpg'
      if (fmt === 'webp' || fmt === 'gif' || fmt === 'png' || fmt === 'svg' || fmt === 'avif') return `.${fmt}`
    }
  }
  const pathPart = url.split('?')[0].split('#')[0].toLowerCase()
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif']) {
    if (pathPart.endsWith(ext)) return ext === '.jpeg' ? '.jpg' : ext
  }
  return '.png'
}

function resolveSafeHttpUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl, baseUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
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

function isPlaceholderImageSrc(src: string): boolean {
  const cleaned = (src || '').trim()
  return !cleaned || PLACEHOLDER_IMG_RE.test(cleaned)
}

function cleanArticleTitle(raw: string): string {
  return decodeHtmlEntities(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/\s*[-_|–—]\s*(?:CSDN博客|CSDN|知乎|掘金|微信公众平台).*$/i, '')
    .trim()
}

function extractArticleWithDomParser(
  rawHtml: string,
  pageUrl: string,
  opts: { isCsdn: boolean; isWechat: boolean },
): { title: string; bodyHtml: string; author: string } | null {
  if (typeof DOMParser === 'undefined') return null
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(rawHtml, 'text/html')
  } catch {
    return null
  }
  if (!doc || !doc.body) return null

  const { isCsdn, isWechat } = opts
  const textOf = (sel: string) => (doc.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim()
  const ogTitle = doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || ''
  const title = cleanArticleTitle(
    (isWechat ? textOf('#activity-name') || textOf('.rich_media_title') : '') ||
      textOf('h1') ||
      ogTitle ||
      (doc.title || ''),
  ) || pageUrl
  const author = isWechat ? (textOf('#js_name') || textOf('.rich_media_meta_nickname')) : ''

  // Convert valid video/embed iframes to minimalist external link cards before removing noise nodes.
  for (const iframe of Array.from(doc.querySelectorAll('iframe'))) {
    const rawSrc = (iframe.getAttribute('src') || iframe.getAttribute('data-src') || '').trim()
    let replacement = ''
    if (rawSrc && !/^(?:about:|javascript:|data:)/i.test(rawSrc)) {
      try {
        const parsed = new URL(rawSrc, pageUrl)
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !IGNORED_IFRAME_RE.test(parsed.toString())) {
          const iframeTitle = (iframe.getAttribute('title') || '').trim() || title
          replacement = buildVideoLinkCardHtml(parsed.toString(), iframeTitle, pageUrl)
        }
      } catch {
        replacement = ''
      }
    }
    if (replacement) {
      const tpl = doc.createElement('div')
      tpl.innerHTML = replacement
      if (tpl.firstElementChild) {
        iframe.replaceWith(tpl.firstElementChild)
      } else {
        iframe.remove()
      }
    } else {
      iframe.remove()
    }
  }

  // Strip non-content structural tags while keeping <svg> diagrams intact.
  for (const noisy of Array.from(doc.querySelectorAll('script, style, noscript, iframe, nav, footer, aside, form'))) {
    noisy.remove()
  }

  const selectors = isWechat
    ? ['#js_content', '#js_image_desc', '.rich_media_content', '.share_notice', 'article']
    : isCsdn
      ? ['#content_views', '.markdown_views', '.htmledit_views', '.article_content', 'article']
      : [
          'article',
          'main',
          '.markdown-body',
          '.article-content',
          '.post-content',
          '.entry-content',
          '#content_views',
          '.doc-content',
          '.main-content',
        ]

  let picked: Element | null = null
  for (const sel of selectors) {
    const el = doc.querySelector(sel)
    if (!el) continue
    const len = (el.textContent || '').replace(/\s+/g, ' ').trim().length
    const hasRichMedia = Boolean(el.querySelector('img, svg, video, audio'))
    if (len >= 60 || (isWechat && (len > 0 || hasRichMedia))) {
      picked = el
      break
    }
  }
  const container = picked ?? doc.body

  // WeChat hides #js_content initially with visibility:hidden / opacity:0 until page JS runs.
  if (isWechat && container instanceof HTMLElement) {
    container.style.removeProperty('visibility')
    container.style.removeProperty('opacity')
  }

  // Promote lazy images (data-src / data-original / data-actualsrc / data-lazy-src / data-url)
  for (const img of Array.from(container.querySelectorAll('img'))) {
    const lazyVal =
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-actualsrc') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-url') ||
      ''
    const normalVal = img.getAttribute('src') || ''
    const chosen = (!isPlaceholderImageSrc(lazyVal) ? lazyVal : normalVal).trim()
    if (chosen && !chosen.startsWith('data:')) {
      const safe = resolveSafeHttpUrl(chosen, pageUrl)
      if (safe) {
        img.setAttribute('src', safe)
      } else {
        img.removeAttribute('src')
      }
    }
    img.removeAttribute('data-src')
    img.removeAttribute('data-original')
    img.removeAttribute('data-actualsrc')
    img.removeAttribute('data-lazy-src')
    img.removeAttribute('data-url')
    img.setAttribute('loading', 'lazy')
  }

  // Resolve relative links and strictly restrict to http(s) / # / mailto / tel
  for (const link of Array.from(container.querySelectorAll('a[href]'))) {
    const href = (link.getAttribute('href') || '').trim()
    if (!href || href.startsWith('#') || /^(?:mailto:|tel:)/i.test(href)) continue
    const safe = resolveSafeHttpUrl(href, pageUrl)
    if (safe) {
      link.setAttribute('href', safe)
    } else {
      link.removeAttribute('href')
    }
  }

  return { title, bodyHtml: container.innerHTML, author }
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
  const isWechat = WECHAT_HOST_RE.test(host)

  let title = ''
  let author = ''
  let bodyHtml = ''

  const domResult = extractArticleWithDomParser(html, pageUrl, { isCsdn, isWechat })
  if (domResult) {
    title = domResult.title
    author = domResult.author
    bodyHtml = domResult.bodyHtml
  } else {
    // Fallback for Node test environments without DOMParser
    const wxTitle = isWechat
      ? html.match(/<[^>]+id\s*=\s*["']activity-name["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i)?.[1]
      : undefined
    const wxAuthor = isWechat
      ? html.match(/<[^>]+id\s*=\s*["']js_name["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i)?.[1]
      : undefined
    if (wxAuthor) author = stripTags(wxAuthor)

    const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
    const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
    const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    title = cleanArticleTitle(stripTags(wxTitle || h1Match || ogTitle || titleTag || '')) || pageUrl

    const withVideoCards = replaceIframesWithCards(html, pageUrl, title)
    // Preserve <svg> diagrams; only drop non-content structural tags.
    const cleaned = withVideoCards
      .replace(/<(script|style|noscript|iframe|nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')

    const candidates: RegExp[] = isWechat
      ? [
          /<div\b[^>]*\bid\s*=\s*["']js_content["'][^>]*>/i,
          /<div\b[^>]*\bid\s*=\s*["']js_image_desc["'][^>]*>/i,
          /<div\b[^>]*\bclass\s*=\s*["'][^"']*rich_media_content[^"']*["'][^>]*>/i,
          /<article\b[^>]*>/i,
        ]
      : isCsdn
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

    for (const pat of candidates) {
      const block = extractBalancedBlock(cleaned, pat)
      if (block && (stripTags(block).length >= 60 || (isWechat && (stripTags(block).length > 0 || /<img\b/i.test(block))))) {
        bodyHtml = block
        break
      }
    }
    if (!bodyHtml) {
      const bodyBlock = extractBalancedBlock(cleaned, /<body\b[^>]*>/i)
      bodyHtml = bodyBlock ?? cleaned
    }

    // Normalize lazy-loaded images (data-src / data-original / data-actualsrc / data-lazy-src / data-url -> src)
    bodyHtml = bodyHtml.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
      const lazySrc =
        attrs.match(/\b(?:data-src|data-original|data-actualsrc|data-lazy-src|data-url)\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const normalSrc = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const lazyVal = (lazySrc?.[1] || lazySrc?.[2] || '').trim()
      const normalVal = (normalSrc?.[1] || normalSrc?.[2] || '').trim()
      const chosen = !isPlaceholderImageSrc(lazyVal) ? lazyVal : normalVal
      if (!chosen || chosen.startsWith('data:')) return full
      const safe = resolveSafeHttpUrl(chosen, pageUrl)
      if (!safe) return ''
      const altM = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
      const alt = altM ? altM[1] ?? altM[2] ?? '' : ''
      return `<img src="${safe.replaceAll('"', '&quot;')}" alt="${alt.replaceAll('"', '&quot;')}" loading="lazy" />`
    })

    // Resolve relative links and strictly allow only http(s) / # / mailto / tel
    bodyHtml = bodyHtml.replace(/(<a\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (full, pre: string, q: string, href: string) => {
      const trimmed = href.trim()
      if (!trimmed || trimmed.startsWith('#') || /^(?:mailto:|tel:)/i.test(trimmed)) return full
      const safe = resolveSafeHttpUrl(trimmed, pageUrl)
      if (!safe) return `${pre}${q}${q}`
      return `${pre}${q}${safe}${q}`
    })
  }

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

  const authorHtml = author
    ? `<p class="article-meta">作者：${escapeHtmlAttr(author)}</p>\n`
    : ''
  const sanitized = sanitizeImportedHtml(`<h1>${title.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</h1>\n${authorHtml}${bodyHtml}`)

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
  const maxImages = params.maxImages ?? DEFAULT_MAX_ARTICLE_IMAGES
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
