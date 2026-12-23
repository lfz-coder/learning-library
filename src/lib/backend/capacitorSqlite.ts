import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite'
import type { SqlExecutor, SqlRunResult } from './types'

const DB_NAME = 'learning_library'

export class CapacitorSqliteExecutor implements SqlExecutor {
  private sqlite: SQLiteConnection
  private db: SQLiteDBConnection | null = null
  private blocked = false
  private inTransaction = false
  private txQueue: Promise<unknown> = Promise.resolve()

  constructor() {
    this.sqlite = new SQLiteConnection(CapacitorSQLite)
  }

  async open(): Promise<void> {
    if (this.db) return
    const ret = await this.sqlite.checkConnectionsConsistency()
    const isConn = (await this.sqlite.isConnection(DB_NAME, false)).result
    if (ret.result && isConn) {
      this.db = await this.sqlite.retrieveConnection(DB_NAME, false)
    } else {
      this.db = await this.sqlite.createConnection(DB_NAME, false, 'no-encryption', 1, false)
    }
    await this.db.open()
    await this.db.execute('PRAGMA synchronous=FULL', false)
  }

  private async ensureDb(): Promise<SQLiteDBConnection> {
    if (this.blocked) throw new Error('数据库回滚异常，请重启应用')
    if (!this.db) await this.open()
    return this.db!
  }

  async execute(sql: string): Promise<void> {
    const db = await this.ensureDb()
    await db.execute(sql, !this.inTransaction)
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlRunResult> {
    const db = await this.ensureDb()
    const res = await db.run(sql, params, !this.inTransaction)
    return {
      changes: res.changes?.changes ?? 0,
      lastId: res.changes?.lastId,
    }
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const db = await this.ensureDb()
    const res = await db.query(sql, params)
    return (res.values ?? []) as T[]
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const runTx = async (): Promise<T> => {
      const db = await this.ensureDb()
      if (this.inTransaction) {
        return fn()
      }
      await db.beginTransaction()
      this.inTransaction = true
      try {
        const result = await fn()
        await db.commitTransaction()
        return result
      } catch (err) {
        try {
          await db.rollbackTransaction()
        } catch {
          this.blocked = true
          throw new Error('数据库事务状态未知，请重启应用', { cause: err })
        }
        throw err
      } finally {
        this.inTransaction = false
      }
    }
    const next = this.txQueue.then(runTx, runTx)
    this.txQueue = next.then(() => undefined, () => undefined)
    return next
  }
}

// Only callback-scoped operations may join an open transaction. Background
// import tasks otherwise share the same bridge connection as foreground edits.
export function serializeSql(connection: SqlExecutor): SqlExecutor {
  let tail = Promise.resolve()
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn)
    tail = next.then(() => {}, () => {})
    return next
  }
  return {
    execute: sql => enqueue(() => connection.execute(sql)),
    run: (sql, params) => enqueue(() => connection.run(sql, params)),
    query: <T>(sql: string, params?: unknown[]) => enqueue(() => connection.query<T>(sql, params)),
    transaction: fn => enqueue(() => connection.transaction(() => fn(connection))),
  }
}
