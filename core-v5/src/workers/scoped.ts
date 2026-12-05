import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, inArray, lt } from 'drizzle-orm'
import type { Transaction } from '../db/init.ts'
import { pluginWorkers as owners, workers } from '../db/schema.ts'
import type { Engine } from '../engines/adapter.ts'
import type { workerInput } from '../http/input.ts'
import type { z } from 'zod'

export type Owner = typeof owners.$inferSelect
export type WorkerScope = Pick<Owner, 'projectId' | 'pluginId' | 'executionScope'>
type Grant = Pick<Owner, 'revision' | 'epoch'>

const scope = (owner: WorkerScope) => and(eq(owners.projectId, owner.projectId),
  eq(owners.pluginId, owner.pluginId), eq(owners.executionScope, owner.executionScope))

export function scopedDispatch(tx: Transaction, owner: WorkerScope & Grant,
  input: z.infer<typeof workerInput>, engine: Engine) {
  const prior = tx.select({ row: workers }).from(owners).innerJoin(workers, eq(owners.workerId, workers.id))
    .where(and(scope(owner), eq(owners.requestId, input.requestId))).get()
  if (prior) return prior.row.task === input.task && prior.row.engine === engine ? workerView(prior.row) : undefined
  const active = and(eq(owners.projectId, owner.projectId), inArray(workers.status, ['queued', 'running']))
  const activeCount = (where: ReturnType<typeof and>) => tx.select({ size: count() }).from(owners)
    .innerJoin(workers, eq(workers.id, owners.workerId)).where(where).get()!.size
  if (activeCount(and(active, scope(owner))) >= 8 || activeCount(active) >= 32) return
  const row = tx.insert(workers).values({
    id: randomUUID(), requestId: randomUUID(), projectId: owner.projectId, engine, task: input.task, status: 'queued',
  }).returning().get()
  tx.insert(owners).values({ ...owner, workerId: row.id, requestId: input.requestId }).run()
  return workerView(row)
}

function workerView({ id, engine, status, exitPending }: typeof workers.$inferSelect) {
  return { id, engine, status, exitPending }
}

export function scopedWorkers(db: Transaction, owner: WorkerScope, before?: string) {
  const rows = db.select({ row: workers }).from(owners).innerJoin(workers, eq(owners.workerId, workers.id))
    .where(and(scope(owner), before === undefined ? undefined : lt(owners.workerId, before)))
    .orderBy(desc(owners.workerId)).limit(21).all()
  return { workers: rows.slice(0, 20).map(({ row }) => workerView(row)),
    nextBefore: rows.length > 20 ? rows[19].row.id : null }
}

export function scopedWorker(db: Transaction, owner: WorkerScope, id: string) {
  const row = db.select({ worker: workers, report: owners.report }).from(owners)
    .innerJoin(workers, eq(owners.workerId, workers.id))
    .where(and(scope(owner), eq(owners.workerId, id))).get()
  return row && { ...workerView(row.worker), report: row.report }
}

export function cancelQueued(db: Transaction, owner: WorkerScope, id: string) {
  const row = scopedWorker(db, owner, id)
  if (!row) return
  if (row.status === 'queued') {
    db.update(workers).set({ status: 'interrupted' }).where(and(eq(workers.id, id), eq(workers.status, 'queued'))).run()
    return { ...row, status: 'interrupted' as const }
  }
  return row
}
