export type BackendMode = 'http' | 'local'

export class UnsupportedFeatureError extends Error {
  readonly code = 'UNSUPPORTED_ON_MOBILE_M1'
  constructor(message = '该功能将在后续版本提供') {
    super(message)
    this.name = 'UnsupportedFeatureError'
  }
}

export interface SqlRunResult {
  changes: number
  lastId?: number
}

export interface SqlExecutor {
  /** Execute one or more DDL/DML statements without parameters. */
  execute(sql: string): Promise<void>
  /** Execute a single parameterized DML statement. */
  run(sql: string, params?: unknown[]): Promise<SqlRunResult>
  /** Query rows as plain objects. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  /** Run a callback inside a transaction (BEGIN / COMMIT / ROLLBACK). */
  transaction<T>(fn: (tx?: SqlExecutor) => Promise<T>): Promise<T>
}

export interface FileStore {
  blocked?: boolean
  publisher?: import('./fileCommit').Publisher
  listFiles?(): Promise<string[]>
  /** Write UTF-8 text relative to the content root (e.g. "my-src/pages/p1.html"). */
  writeText(relPath: string, content: string): Promise<void>
  /** Write binary bytes relative to the content root (e.g. "my-src/assets/clip.mp4"). */
  writeBytes(relPath: string, data: Uint8Array): Promise<void>
  /**
   * Stream a Blob/File to disk in bounded chunks without reading the entire payload into JS memory.
   * Falls back to `writeBytes` when not implemented (e.g. in-memory test stores).
   */
  writeBlob?(relPath: string, blob: Blob): Promise<void>
  /** Keep large originals on disk while an import can still roll back. */
  snapshotFile?(path: string): Promise<{ restore(): Promise<void>; discard(): Promise<void> }>
  /** Read UTF-8 text relative to the content root, or null if not found. */
  readText(relPath: string): Promise<string | null>
  /** Read binary bytes relative to the content root, or null if not found. */
  readBytes(relPath: string): Promise<Uint8Array | null>
  /** Return file size in bytes if known, or null if missing / unsupported. */
  statSize?(relPath: string): Promise<number | null>
  /** Check if a file exists relative to the content root. */
  exists(relPath: string): Promise<boolean>
  /** Recursively delete a directory or file relative to the content root. */
  deletePath(relPath: string): Promise<void>
  /** Convert a content-relative path into a URL loadable by WebView / browser (supports Range seeking on Android). */
  toPublicUrl(relPath: string): string
}

export interface BackendResponse {
  ok: boolean
  status: number
  json<T = unknown>(): Promise<T>
  text(): Promise<string>
  headers: {
    get(name: string): string | null
  }
}
