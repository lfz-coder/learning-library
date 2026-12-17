export async function downloadExport(url: string, fallbackFilename: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error(err?.error || `导出失败（HTTP ${res.status}）`)
  }
  const blob = await res.blob()
  let filename = fallbackFilename
  const cd = res.headers.get('content-disposition') || ''
  const utf8Match = cd.match(/filename\*=UTF-8''([^;\s]+)/i)
  const plainMatch = cd.match(/filename="([^"]+)"/i)
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1])
    } catch {
      filename = fallbackFilename
    }
  } else if (plainMatch?.[1]) {
    filename = plainMatch[1]
  }
  const objectUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objectUrl
  a.download = filename
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500)
  return filename
}

export function exportChapterUrl(sourceId: string, pageId: string, framework?: string): string {
  const scope = framework ? `&framework=${encodeURIComponent(framework)}` : ''
  return `/api/sources/${encodeURIComponent(sourceId)}/chapters/${encodeURIComponent(pageId)}/export?format=md${scope}`
}

export function exportSourceUrl(sourceId: string, format: 'zip' | 'md' = 'zip', framework?: string): string {
  const scope = framework ? `&framework=${encodeURIComponent(framework)}` : ''
  return `/api/sources/${encodeURIComponent(sourceId)}/export?format=${format}${scope}`
}
