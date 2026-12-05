import { DatabaseSync } from 'node:sqlite'
import { migrate } from 'drizzle-orm/node-sqlite/migrator'
import { drizzle } from 'drizzle-orm/node-sqlite'
import { fileURLToPath } from 'node:url'

export function tryLockState(path: string) {
  const sqlite = new DatabaseSync(path)
  try {
    // Hold SQLite's writer lock until the daemon closes or the OS releases it on process exit.
    sqlite.exec('BEGIN IMMEDIATE')
    return () => sqlite.close()
  } catch (error) {
    sqlite.close()
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) return undefined
    throw error
  }
}

export function openDatabase(path: string) {
  const sqlite = new DatabaseSync(path)
  try {
    sqlite.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;')
    const db = drizzle({ client: sqlite })
    migrate(db, { migrationsFolder: fileURLToPath(new URL('./migrations/', import.meta.url)) })
    return { db, close: () => sqlite.close() }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export type Database = ReturnType<typeof openDatabase>['db']
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
