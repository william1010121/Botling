import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { Database, Transaction } from '../db/init.ts'
import { surfaceReceipts as receipts } from '../db/surface-schema.ts'
import { EffectConflict } from '../host/errors.ts'

export const immediate = { behavior: 'immediate' } as const

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    const fields = Object.entries(value).filter(([, entry]) => entry !== undefined)
    fields.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return '{' + fields.map(([key, entry]) => JSON.stringify(key) + ':' + canonical(entry)).join(',') + '}'
  }
  return JSON.stringify(value)
}

export function once<T>(db: Database, key: { projectId: string; actor: string; operation: string; requestId: string },
  input: unknown, execute: (tx: Transaction) => T) {
  return db.transaction((tx) => {
    const { projectId, actor, operation, requestId } = key
    const digest = createHash('sha256').update(canonical(input)).digest('hex')
    const prior = tx.select().from(receipts).where(and(eq(receipts.projectId, projectId), eq(receipts.actor, actor),
      eq(receipts.operation, operation), eq(receipts.requestId, requestId))).get()
    if (prior) {
      if (prior.digest !== digest) throw new EffectConflict()
      // The operation owns the receipt schema and is part of the primary key.
      return { result: prior.result as T, changed: false }
    }
    const result = execute(tx)
    tx.insert(receipts).values({ ...key, digest, result }).run()
    return { result, changed: true }
  }, immediate)
}
