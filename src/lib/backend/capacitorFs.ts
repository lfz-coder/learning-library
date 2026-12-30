import { Capacitor, registerPlugin } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import type { FileStore } from './types'

import type { PendingFile, Publisher } from './fileCommit'

const nativeFiles = registerPlugin<{
  applyFile(file: Omit<PendingFile, 'checksum'> & { checksum?: string }): Promise<{ checksum: string }>
}>('LibraryFiles')

const CONTENT_DIR = 'content'

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function normalizeRel(relPath: string): string {
  return relPath.replace(/^\/+/, '').replace(/\\/g, '/')
}

/** Encode each path segment of a raw (unencoded) relative filesystem path exactly once. */
export function encodeContentRelPath(rawRelPath: string): string {
  return normalizeRel(rawRelPath)
    .split('/')
    .filter(Boolean)
    .map(seg => encodeURIComponent(seg))
    .join('/')
}

/** Safely decode a single URL path segment back to its raw filesystem name without throwing on literal `%`. */
export function safeDecodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** Decode a `/content/...` URL or normalize a raw relative path to its unencoded filesystem relative path. */
export function decodeContentUrlToRelPath(urlOrRelPath: string): string {
  const normalized = (urlOrRelPath || '').replace(/\\/g, '/')
  if (normalized.startsWith('/content/')) {
    return normalized
      .slice('/content/'.length)
      .split('/')
      .filter(Boolean)
      .map(safeDecodePathSegment)
      .join('/')
  }
  return normalizeRel(normalized)
}

export class CapacitorFileStore implements FileStore {
  blocked = false
  readonly publisher: Publisher = {
    stage: async (path, data) => {
      if (this.blocked) throw new Error('请重启应用完成文件恢复')
      const id = crypto.randomUUID()
      try {
        const tmp = 'incoming/' + id
        if (data instanceof Uint8Array) await this.writeChunks(tmp, data)
        else await this.writeBlobChunks(tmp, data)
        const file = { id, path, size: data instanceof Uint8Array ? data.length : data.size }
        const { checksum } = await nativeFiles.applyFile(file)
        return { ...file, checksum }
      } catch (error) {
        await this.publisher.discard(id).catch(() => {})
        throw error
      }
    },
    publish: async file => { await nativeFiles.applyFile(file) },
    discard: async id => { await Filesystem.deleteFile({ directory: Directory.Data, path: 'incoming/' + id }) },
  }

  private contentRootUri = ''

  // Called only during single-flight startup, before exposing the router
  // or starting background imports. Keep unknown and committed files.
  async sweepIncoming(live: Set<string>) {
    const entries = await Filesystem.readdir({ directory: Directory.Data, path: 'incoming' }).catch(() => null)
    for (const entry of entries?.files ?? []) {
      if (entry.type === 'file' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(entry.name) && !live.has(entry.name)) {
        await this.publisher.discard(entry.name).catch(() => {})
      }
    }
  }

  async init(): Promise<void> {
    // stat first: mkdir on an existing dir rejects, which logs a misleading console error every launch.
    const exists = await Filesystem.stat({ path: CONTENT_DIR, directory: Directory.Data }).then(() => true, () => false)
    if (!exists) {
      await Filesystem.mkdir({ path: CONTENT_DIR, directory: Directory.Data, recursive: true })
    }
    const { uri } = await Filesystem.getUri({
      path: CONTENT_DIR,
      directory: Directory.Data,
    })
    this.contentRootUri = uri.replace(/\/+$/, '')
  }

  private fullPath(relPath: string): string {
    return `${CONTENT_DIR}/${normalizeRel(relPath)}`
  }

  async writeText(relPath: string, content: string): Promise<void> {
    await this.writeBytes(relPath, new TextEncoder().encode(content))
  }

  async writeBytes(relPath: string, data: Uint8Array): Promise<void> {
    await this.publisher.publish(await this.publisher.stage(relPath, data))
  }

  private async writeChunks(path: string, data: Uint8Array) {
    // Videos can be hundreds of MB: one base64 string that size would blow the WebView heap
    // and the bridge message limit, so stream it to disk in bounded chunks (multiple of 3 bytes).
    const CHUNK = 3 * 1024 * 1024
    await Filesystem.writeFile({
      path,
      data: uint8ToBase64(data.subarray(0, CHUNK)),
      directory: Directory.Data,
      recursive: true,
    })
    for (let offset = CHUNK; offset < data.length; offset += CHUNK) {
      await Filesystem.appendFile({
        path,
        data: uint8ToBase64(data.subarray(offset, offset + CHUNK)),
        directory: Directory.Data,
      })
    }
  }

  async writeBlob(relPath: string, blob: Blob): Promise<void> {
    await this.publisher.publish(await this.publisher.stage(relPath, blob))
  }

  private async writeBlobChunks(path: string, blob: Blob) {
    // Stream Blob/File directly in 3 MB slices so large videos never load fully into JS heap.
    const CHUNK = 3 * 1024 * 1024
    if (blob.size === 0) {
      await Filesystem.writeFile({
        path,
        data: '',
        directory: Directory.Data,
        recursive: true,
      })
      return
    }
    for (let offset = 0; offset < blob.size; offset += CHUNK) {
      const sliceBuf = await blob.slice(offset, Math.min(offset + CHUNK, blob.size)).arrayBuffer()
      const b64 = uint8ToBase64(new Uint8Array(sliceBuf))
      if (offset === 0) {
        await Filesystem.writeFile({
          path,
          data: b64,
          directory: Directory.Data,
          recursive: true,
        })
      } else {
        await Filesystem.appendFile({
          path,
          data: b64,
          directory: Directory.Data,
        })
      }
    }
  }

  async statSize(relPath: string): Promise<number | null> {
    try {
      const info = await Filesystem.stat({
        path: this.fullPath(relPath),
        directory: Directory.Data,
      })
      return typeof info.size === 'number' ? info.size : null
    } catch {
      return null
    }
  }

  async readText(relPath: string): Promise<string | null> {
    try {
      const res = await Filesystem.readFile({
        path: this.fullPath(relPath),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      })
      return typeof res.data === 'string' ? res.data : await res.data.text()
    } catch {
      return null
    }
  }

  async listFiles(): Promise<string[]> {
    const paths: string[] = []
    const visit = async (prefix: string) => {
      const { files } = await Filesystem.readdir({ directory: Directory.Data, path: this.fullPath(prefix) })
      for (const entry of files) {
        const rel = prefix + entry.name
        if (entry.type === 'directory') await visit(rel + '/')
        else paths.push(rel)
      }
    }
    await visit('')
    return paths
  }

  async readBytes(relPath: string): Promise<Uint8Array | null> {
    try {
      const res = await Filesystem.readFile({
        path: this.fullPath(relPath),
        directory: Directory.Data,
      })
      if (typeof res.data === 'string') {
        return base64ToUint8(res.data)
      }
      return new Uint8Array(await res.data.arrayBuffer())
    } catch {
      return null
    }
  }

  async exists(relPath: string): Promise<boolean> {
    try {
      await Filesystem.stat({
        path: this.fullPath(relPath),
        directory: Directory.Data,
      })
      return true
    } catch {
      return false
    }
  }

  async deletePath(relPath: string): Promise<void> {
    const path = this.fullPath(relPath)
    const info = await Filesystem.stat({ path, directory: Directory.Data }).catch(() => null)
    if (!info) return
    if (info.type === 'directory') {
      await Filesystem.rmdir({ path, directory: Directory.Data, recursive: true })
    } else {
      await Filesystem.deleteFile({ path, directory: Directory.Data })
    }
  }

  toPublicUrl(relPath: string): string {
    const encoded = encodeContentRelPath(relPath)
    if (!this.contentRootUri) {
      return `/content/${encoded}`
    }
    return Capacitor.convertFileSrc(`${this.contentRootUri}/${encoded}`)
  }
}
