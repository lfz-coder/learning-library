import { Capacitor } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import type { FileStore } from './types'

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

export class CapacitorFileStore implements FileStore {
  private contentRootUri = ''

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

  async snapshotFile(relPath: string) {
    const path = this.fullPath(relPath)
    const directory = Directory.Data
    const backup = 'import-' + crypto.randomUUID() + '.bak'
    const info = await Filesystem.stat({ path, directory })
    if (info.type !== 'file') throw new Error('导入文件与已有目录冲突')
    // Keep the copy outside content/ so it cannot enter exports or the search index.
    await Filesystem.copy({ from: path, to: backup, directory, toDirectory: directory })
    return {
      restore: async () => {
        // Some Android providers reject moves over an existing destination.
        await this.deletePath(relPath)
        await Filesystem.rename({ from: backup, to: path, directory, toDirectory: directory })
      },
      discard: async () => { await Filesystem.deleteFile({ path: backup, directory }) },
    }
  }

  async writeText(relPath: string, content: string): Promise<void> {
    await Filesystem.writeFile({
      path: this.fullPath(relPath),
      data: content,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
      recursive: true,
    })
  }

  async writeBytes(relPath: string, data: Uint8Array): Promise<void> {
    // Videos can be hundreds of MB: one base64 string that size would blow the WebView heap
    // and the bridge message limit, so stream it to disk in bounded chunks (multiple of 3 bytes).
    const CHUNK = 3 * 1024 * 1024
    const path = this.fullPath(relPath)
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
    // Stream Blob/File directly in 3 MB slices so large videos never load fully into JS heap.
    const CHUNK = 3 * 1024 * 1024
    const path = this.fullPath(relPath)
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
    const clean = normalizeRel(relPath)
    if (!this.contentRootUri) {
      return `/content/${clean}`
    }
    return Capacitor.convertFileSrc(`${this.contentRootUri}/${clean}`)
  }
}
