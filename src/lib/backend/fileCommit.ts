import type { FileStore, SqlExecutor } from './types'

export interface PendingFile { id: string; path: string; size: number; checksum: string }
export interface Publisher {
  stage(path: string, data: Uint8Array | Blob): Promise<PendingFile>
  publish(file: PendingFile): Promise<void>
  discard(id: string): Promise<void>
}

export async function recoverFiles(db: SqlExecutor, publisher: Publisher) {
  await db.execute('CREATE TABLE IF NOT EXISTS pending_files(id TEXT PRIMARY KEY, path TEXT UNIQUE, size INTEGER, checksum TEXT)')
  const rows = await db.query<PendingFile>('SELECT * FROM pending_files')
  for (const file of rows) await publisher.publish(file)
  if (rows.length) await db.run('DELETE FROM pending_files')
}

// Keep all writes private. The SQLite commit decides whether the staged files
// can be discarded or must be published, even after a lost bridge response.
export async function stageImport<T>(
  db: SqlExecutor, fs: FileStore, publisher: Publisher,
  work: (db: SqlExecutor, fs: FileStore) => Promise<T>,
): Promise<T> {
  const staged = new Map<string, PendingFile>()
  const text = new Map<string, string>()
  function checkPath(path: string) {
    const parts = path.split('/')
    if (parts.some(part => !part || part === '.' || part === '..') || path.includes('\\')) {
      throw new Error('非法文件路径')
    }
    if (staged.has(path)) throw new Error('重复文件路径')
  }
  const files: FileStore = Object.create(fs)
  files.publisher = undefined
  const deletions = new Set<string>()
  files.deletePath = async path => { deletions.add(path) }
  files.writeBlob = async (path, blob) => {
    checkPath(path)
    staged.set(path, await publisher.stage(path, blob))
  }
  files.writeBytes = async (path, data) => {
    checkPath(path)
    staged.set(path, await publisher.stage(path, data))
    if (/\.(json|html|md|vtt)$/i.test(path)) text.set(path, new TextDecoder().decode(data))
  }
  files.writeText = (path, value) => files.writeBytes(path, new TextEncoder().encode(value))
  files.readText = async path => text.get(path) ?? fs.readText(path)
  let committing = false
  const batch: SqlExecutor = Object.create(db)
  batch.transaction = fn => db.transaction(async (tx = db) => {
    const result = await fn(tx)
    for (const file of staged.values()) {
      let parent = file.path
      while (parent.includes('/')) {
        parent = parent.slice(0, parent.lastIndexOf('/'))
        if (staged.has(parent)) throw new Error('文件与目录路径冲突')
      }
      await tx.run('INSERT INTO pending_files VALUES(?,?,?,?)', [file.id, file.path, file.size, file.checksum])
    }
    committing = true
    return result
  })
  try {
    const result = await work(batch, files)
    await recoverFiles(db, publisher)
    for (const path of deletions) {
      if (!staged.has(path)) await fs.deletePath(path).catch(() => {})
    }
    return result
  } catch (error) {
    if (committing) {
      fs.blocked = true
      throw new Error('提交或恢复未完成，请保留应用数据，检查磁盘空间后重启应用', { cause: error })
    }
    for (const file of staged.values()) await publisher.discard(file.id).catch(() => {})
    throw error
  }
}
