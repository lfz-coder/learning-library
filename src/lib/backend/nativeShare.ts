import { Capacitor } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'

const EXPORT_CACHE_DIR = 'exports'

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

function sanitizeExportFilename(raw: string): string {
  const cleaned = (raw || 'export.txt')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96)
  return cleaned || 'export.txt'
}

/** Clean stale temporary export files from Cache/exports/ so nothing lingers on device. */
export async function cleanupExportCache(maxAgeMs = 10 * 60 * 1000): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  try {
    const listing = await Filesystem.readdir({
      path: EXPORT_CACHE_DIR,
      directory: Directory.Cache,
    })
    const now = Date.now()
    for (const item of listing.files) {
      const mtime = Number(item.mtime || 0)
      if (!maxAgeMs || !mtime || now - mtime > maxAgeMs) {
        await Filesystem.deleteFile({
          path: `${EXPORT_CACHE_DIR}/${item.name}`,
          directory: Directory.Cache,
        }).catch(() => {})
      }
    }
  } catch {
    // Cache directory does not exist yet
  }
}

async function writeCacheBytes(path: string, data: Uint8Array): Promise<void> {
  const CHUNK = 3 * 1024 * 1024
  await Filesystem.writeFile({
    path,
    data: uint8ToBase64(data.subarray(0, CHUNK)),
    directory: Directory.Cache,
    recursive: true,
  })
  for (let offset = CHUNK; offset < data.length; offset += CHUNK) {
    await Filesystem.appendFile({
      path,
      data: uint8ToBase64(data.subarray(offset, offset + CHUNK)),
      directory: Directory.Cache,
    })
  }
}

/**
 * Write an exported file to Android's temporary cache directory and invoke
 * the native Android system Share sheet (allows saving to Downloads, cloud drive,
 * or sending to another device). Falls back to browser download when not native.
 */
export async function shareExportedFile(payload: {
  filename: string
  mime: string
  text?: string
  bytes?: Uint8Array
}): Promise<{ mode: 'share' | 'browser'; filename: string }> {
  const filename = sanitizeExportFilename(payload.filename)

  if (!Capacitor.isNativePlatform()) {
    const blob = payload.bytes
      ? new Blob([new Uint8Array(payload.bytes)], { type: payload.mime })
      : new Blob([payload.text ?? ''], { type: payload.mime })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1200)
    return { mode: 'browser', filename }
  }

  // Clean up previous stale exports before writing the new one
  await cleanupExportCache(24 * 60 * 60 * 1000)

  const relPath = `${EXPORT_CACHE_DIR}/${crypto.randomUUID()}-${filename}`
  if (payload.bytes) {
    await writeCacheBytes(relPath, payload.bytes)
  } else {
    await Filesystem.writeFile({
      path: relPath,
      data: payload.text ?? '',
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
      recursive: true,
    })
  }

  const expected = payload.bytes?.length ?? new TextEncoder().encode(payload.text ?? '').length
  const stat = await Filesystem.stat({ path: relPath, directory: Directory.Cache })
  if (stat.size !== expected) {
    await Filesystem.deleteFile({ path: relPath, directory: Directory.Cache }).catch(() => {})
    throw new Error('导出缓存不完整，未发送，请释放空间后重试')
  }
  const { uri } = await Filesystem.getUri({
    path: relPath,
    directory: Directory.Cache,
  })

  try {
    await Share.share({
      title: filename,
      files: [uri],
      dialogTitle: '导出或分享文件',
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await Filesystem.deleteFile({ path: relPath, directory: Directory.Cache }).catch(() => {})
    if (/cancel|abort|dismiss/i.test(msg)) throw new Error('已取消分享，原资料已保留')
    throw err
  }

  return { mode: 'share', filename }
}
