import type { ContentPage } from '../types/library';
import {api} from './request'
import { isLocalBackend, readLocalContentText, resolveContentUrl } from './backend'
import { getDesktopAuthHeaders, resolveDesktopUrl } from './desktopBridge'
import DOMPurify from 'dompurify'
type StoredPage = Partial<ContentPage> & {
  source_id?: string
  parent_id?: string | null
  local_path?: string
  original_url?: string
  page_type?: ContentPage['pageType']
}

export async function fetchStaticManifest(sourceId = 'd2l-zh'): Promise<ContentPage[]> {
  let snapshotFolder = sourceId
  const manifestUrl = (folder: string) => resolveDesktopUrl(`/content/${encodeURIComponent(folder)}/manifest.json`)
  let response = await fetch(manifestUrl(sourceId))
  if (sourceId === 'd2l-zh' && (response.status === 404 ||
      (response.ok && response.headers.get('content-type')?.includes('text/html')))) {
    snapshotFolder = 'd2l'
    response = await fetch(manifestUrl(snapshotFolder))
  }
  if (!response.ok) throw new Error(`资料源目录请求失败（${response.status}）`)
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('这个资料源还没有完成导入，请先点击“开始在线导入”')
  }

  const invalid = '资料源目录格式无效，请重新导入'
  const manifest = await response.json().catch(() => { throw new Error(invalid) })
  if (!Array.isArray(manifest?.pages)) throw new Error(invalid)
  const pages: ContentPage[] = []
  for (const page of manifest.pages as StoredPage[]) {
    if (!page?.id || !page.title) continue
    pages.push({
      id: page.id, snapshotFolder,
      title: page.title,
      order: page.order ?? pages.length,
      slug: page.slug ?? '',
      sourceId: page.sourceId ?? page.source_id ?? sourceId,
      parentId: page.parentId ?? page.parent_id ?? null,
      localPath: page.localPath ?? page.local_path,
      originalUrl: page.originalUrl ?? page.original_url ?? '',
      pageType: page.pageType ?? page.page_type ?? 'article',
    })
  }
  return pages.sort((a, b) => a.order - b.order)
}

export async function fetchSnapshot(folder: string, path: string, signal?: AbortSignal, originalUrl?: string): Promise<string> {
  if (isLocalBackend()) {
    const html = await readLocalContentText(`${folder}/${path}`)
    if (html === null) throw new Error('本地页面快照缺失')
    return sanitizeSnapshot(html, folder, originalUrl)
  }
  const base = `/content/${encodeURIComponent(folder)}/`
  const response = await fetch(resolveDesktopUrl(base + path), {signal})
  if (!response.ok) throw new Error(`页面快照请求失败（${response.status}）`)
  const html = await response.text()
  if (html.includes('<script type="module" src="/@vite/client">') || /<div id=["']app["']><\/div>/.test(html)) {
    throw new Error('本地页面快照缺失')
  }
  return sanitizeSnapshot(html, folder, originalUrl)
}

export const RICH_SANITIZE_OPTIONS = {
  FORBID_TAGS: ['form', 'style', 'iframe', 'object', 'embed', 'base', 'link', 'meta'],
  ADD_TAGS: ['video', 'audio', 'source', 'figure', 'figcaption', 'details', 'summary', 'mark', 'u', 's'],
  ADD_ATTR: [
    'controls',
    'muted',
    'preload',
    'src',
    'type',
    'poster',
    'playsinline',
    'colspan',
    'rowspan',
    'colwidth',
    'style',
    'target',
    'rel',
    'open',
    'checked',
    'disabled',
  ],
  ALLOW_DATA_ATTR: true,
}

export function sanitizeSnapshot(html:string, folder:string, originalUrl?:string) {
  const base = '/content/' + encodeURIComponent(folder) + '/'
  const fragment = DOMPurify.sanitize(html, {
    ...RICH_SANITIZE_OPTIONS,
    RETURN_DOM_FRAGMENT: true,
  })
  const container = document.createElement('div')
  if (fragment) container.append(fragment)
  const localAsset = (value: string) => {
    const withBase = value.replace(/^(?:\.\.\/)?assets\//, base + 'assets/')
    if (withBase.startsWith('/content/')) {
      return resolveContentUrl(withBase)
    }
    return withBase
  }
  for(const el of container.querySelectorAll('[src],[poster],[srcset]')) {
    for(const attr of ['src','poster']){
      const value=el.getAttribute(attr)
      if(value) el.setAttribute(attr,localAsset(value))
    }
    const srcset=el.getAttribute('srcset')
    if(srcset) el.setAttribute('srcset',srcset.replace(/(^|,\s*)((?:\.\.\/)?assets\/[^\s,]+)/g,(_,sep,rel)=>sep+localAsset(rel)))
  }
  for (const fig of container.querySelectorAll('figure.rich-drawio')) {
    const rawSrc = fig.getAttribute('data-drawio-raw-src') || fig.getAttribute('data-drawio-src')
    if (rawSrc) {
      fig.setAttribute('data-drawio-raw-src', rawSrc)
      fig.setAttribute('data-drawio-src', localAsset(rawSrc))
    }
    const rawSvg = fig.getAttribute('data-drawio-raw-svg') || fig.getAttribute('data-drawio-svg')
    if (rawSvg) {
      fig.setAttribute('data-drawio-raw-svg', rawSvg)
      fig.setAttribute('data-drawio-svg', localAsset(rawSvg))
    }
    const rawPageSvgs = fig.getAttribute('data-drawio-raw-page-svgs') || fig.getAttribute('data-drawio-page-svgs')
    if (rawPageSvgs) {
      fig.setAttribute('data-drawio-raw-page-svgs', rawPageSvgs)
      const resolvedList = rawPageSvgs
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
        .map(item => localAsset(item))
      fig.setAttribute('data-drawio-page-svgs', resolvedList.join(','))
    }
  }
  if (originalUrl) {
    for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      try { link.href = new URL(link.getAttribute('href')!, originalUrl).href }
      catch { link.removeAttribute('href') }
    }
  }
  return container.innerHTML
}

export function chapterUrl(sourceId:string, pageId?:string) {
  const base = '/api/library/' + encodeURIComponent(sourceId) + '/chapters'
  return pageId ? base + '/' + encodeURIComponent(pageId) : base
}
export async function fetchCatalog(sourceId:string) {
  if (isLocalBackend()) {
    return await api<{pages:ContentPage[];trash:ContentPage[]}>(chapterUrl(sourceId))
  }
  try {
    return await api<{pages:ContentPage[];trash:ContentPage[]}>(chapterUrl(sourceId))
  } catch (error) {
    // Only fall back to the static book when the local API itself is unavailable.
    const pingHeaders = getDesktopAuthHeaders('/api/sources')
    const ping = await fetch(resolveDesktopUrl('/api/sources'), {
      headers: Object.keys(pingHeaders).length ? pingHeaders : undefined,
    }).catch(()=>null)
    if(ping?.ok && ping.headers.get('content-type')?.includes('application/json')) throw error
    return {pages:await fetchStaticManifest(sourceId),trash:[]}
  }
}
export async function editedSnapshot(page:ContentPage, signal:AbortSignal) {
  const result = await api<{body:string}>(chapterUrl(page.sourceId,page.id),'GET',undefined,signal)
  return sanitizeSnapshot(result.body,page.snapshotFolder ?? page.sourceId,page.originalUrl)
}
