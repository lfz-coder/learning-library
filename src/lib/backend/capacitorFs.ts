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
    await Filesystem.mkdir({
      path: CONTENT_DIR,
      directory: Directory.Data,
      recursive: true,
    }).catch(() => undefined)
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
    await Filesystem.writeFile({
      path: this.fullPath(relPath),
      data: content,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
      recursive: true,
    })
  }

  async writeBytes(relPath: string, data: Uint8Array): Promise<void> {
    await Filesystem.writeFile({
      path: this.fullPath(relPath),
      data: uint8ToBase64(data),
      directory: Directory.Data,
      recursive: true,
    })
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
    await Filesystem.rmdir({
      path,
      directory: Directory.Data,
      recursive: true,
    }).catch(async () => {
      await Filesystem.deleteFile({
        path,
        directory: Directory.Data,
      }).catch(() => undefined)
    })
  }

  toPublicUrl(relPath: string): string {
    const clean = normalizeRel(relPath)
    if (!this.contentRootUri) {
      return `/content/${clean}`
    }
    return Capacitor.convertFileSrc(`${this.contentRootUri}/${clean}`)
  }
}
