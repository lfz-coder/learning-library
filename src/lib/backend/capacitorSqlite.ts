import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite'
import type { SqlExecutor, SqlRunResult } from './types'

const DB_NAME = 'learning_library'

export class CapacitorSqliteExecutor implements SqlExecutor {
  private sqlite: SQLiteConnection
  private db: SQLiteDBConnection | null = null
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
  }

  private async ensureDb(): Promise<SQLiteDBConnection> {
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
          // Ignore rollback failure if transaction was already aborted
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
