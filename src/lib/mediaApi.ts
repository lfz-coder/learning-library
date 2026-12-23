import { api } from './request'
import { backendFetch } from './backend'
import type { HostedMediaAsset, MediaInspectResult, MediaToolsStatus } from '../types/library'

export function getMediaToolsStatus(signal?: AbortSignal): Promise<MediaToolsStatus> {
  return api<MediaToolsStatus>('/api/media/tools-status', 'GET', undefined, signal)
}

export function inspectMediaUrl(
  url: string,
  options: { proxy?: string; browserProfile?: string; allowBrowserSniff?: boolean; signal?: AbortSignal } = {},
): Promise<MediaInspectResult> {
  return api<MediaInspectResult>(
    '/api/media/inspect',
    'POST',
    {
      url: url.trim(),
      ...(options.proxy ? { proxy: options.proxy } : {}),
      ...(options.browserProfile ? { browserProfile: options.browserProfile } : {}),
      allowBrowserSniff: options.allowBrowserSniff ?? true,
    },
    options.signal,
  )
}

export async function uploadSourceMediaFile(sourceId: string, file: File): Promise<HostedMediaAsset> {
  const sid = (sourceId || 'd2l-zh').trim()
  const form = new FormData()
  form.append('file', file, file.name || 'asset')
  const resp = await backendFetch(`/api/sources/${encodeURIComponent(sid)}/assets/upload`, {
    method: 'POST',
    body: form,
  })
  const data = (await resp.json().catch(() => ({}))) as Partial<HostedMediaAsset> & { error?: string }
  if (!resp.ok) {
    throw new Error(data?.error || `上传失败（${resp.status}）`)
  }
  if (!data.url) {
    throw new Error('上传成功但未返回资源地址')
  }
  return {
    url: String(data.url),
    name: String(data.name || file.name || 'media'),
    mime: String(data.mime || file.type || ''),
    kind: (data.kind === 'video' || data.kind === 'audio' ? data.kind : 'image'),
    size: data.size,
    sha256: data.sha256,
    posterUrl: data.posterUrl ? String(data.posterUrl) : undefined,
  }
}

export function fetchSourceMediaByUrl(
  sourceId: string,
  url: string,
  options: { referer?: string; proxy?: string; allowBrowserSniff?: boolean; signal?: AbortSignal } = {},
): Promise<HostedMediaAsset> {
  const sid = (sourceId || 'd2l-zh').trim()
  return api<HostedMediaAsset>(
    `/api/sources/${encodeURIComponent(sid)}/assets/fetch-url`,
    'POST',
    {
      url: url.trim(),
      ...(options.referer ? { referer: options.referer } : {}),
      ...(options.proxy ? { proxy: options.proxy } : {}),
      allowBrowserSniff: options.allowBrowserSniff ?? true,
    },
    options.signal,
  )
}

export function fetchNoteMediaByUrl(
  url: string,
  options: { referer?: string; proxy?: string; allowBrowserSniff?: boolean; signal?: AbortSignal } = {},
): Promise<HostedMediaAsset> {
  return api<HostedMediaAsset>(
    '/api/media/fetch-url',
    'POST',
    {
      url: url.trim(),
      ...(options.referer ? { referer: options.referer } : {}),
      ...(options.proxy ? { proxy: options.proxy } : {}),
      allowBrowserSniff: options.allowBrowserSniff ?? true,
    },
    options.signal,
  )
}

export function formatMediaMarkdown(asset: {
  url: string
  kind: 'image' | 'audio' | 'video'
  name?: string
  mime?: string
  posterUrl?: string
}): string {
  const safeName = (asset.name || (asset.kind === 'image' ? '图片' : asset.kind === 'video' ? '视频' : '音频'))
    .replace(/[\[\]\r\n]/g, '_')
  const safeUrl = asset.url.trim()
  if (asset.kind === 'image') {
    return `![${safeName}](${safeUrl})`
  }
  const attrUrl = safeUrl.replaceAll('"', '&quot;')
  const attrTitle = safeName.replaceAll('"', '&quot;')
  if (asset.kind === 'video') {
    const posterAttr = asset.posterUrl?.trim()
      ? ` poster="${asset.posterUrl.trim().replaceAll('"', '&quot;')}"`
      : ''
    return `<video controls muted playsinline preload="metadata" src="${attrUrl}"${posterAttr} title="${attrTitle}"></video>`
  }
  return `<audio controls preload="metadata" src="${attrUrl}" title="${attrTitle}"></audio>`
}
