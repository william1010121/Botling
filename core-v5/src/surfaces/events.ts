import { randomUUID } from 'node:crypto'
import { and, asc, count, desc, eq, gt, isNotNull, lt, lte, sql } from 'drizzle-orm'
import type { Database, Transaction } from '../db/init.ts'
import { surfaceDecisions as decisions, surfaceDeliveries as deliveries, surfaceEvents as events,
  surfaceEntities, surfaceEventCursors as cursors } from '../db/surface-schema.ts'
import { EffectConflict, EffectLimit } from '../host/errors.ts'
import type { Notice, resolveInput, withdrawInput } from './input.ts'
import { canonical, immediate } from './receipts.ts'
import type { z } from 'zod'

type Subject = { projectId: string; surfaceId: string; entityId?: string }
type Source = { producer: string; sourceId: string }
type Event = typeof events.$inferSelect
type Decision = typeof decisions.$inferSelect
const minute = 60_000
const priorities = { incident: 0, decision: 1, milestone: 2, blocker: 2, progress: 3, diagnostic: 4,
  heartbeat: 4 } as const satisfies Record<Notice['kind'], number>

export function append(tx: Transaction, subject: Subject, source: Source, notice: Notice, now: number,
  historical = false) {
  const event = surfaceFact(tx, subject, source, { kind: notice.kind, priority: priorities[notice.kind],
    payload: notice }, now)
  if (notice.kind === 'heartbeat' || notice.kind === 'progress') {
    tx.delete(events).where(and(subjectFilter(subject), eq(events.producer, source.producer),
      eq(events.kind, notice.kind), lt(events.seq, event.seq))).run()
  }
  if (notice.kind === 'diagnostic') {
    const cutoff = tx.select({ seq: events.seq }).from(events).where(and(eq(events.projectId, subject.projectId),
      eq(events.kind, 'diagnostic'))).orderBy(desc(events.seq)).offset(2047).limit(1)
    tx.delete(events).where(and(eq(events.projectId, subject.projectId), eq(events.kind, 'diagnostic'),
      lt(events.seq, cutoff))).run()
  }
  const decision = notice.kind === 'decision' && !historical ? requestDecision(tx, subject, notice, now) : undefined
  if (!historical && event.priority <= 2 && (!decision || decision.status === 'pending')) {
    project(tx, event, notice, decision)
  }
  return { seq: event.seq, priority: event.priority, ...(decision && { decisionId: decision.id }) }
}

export function surfaceFact(tx: Transaction, subject: Subject, source: Source,
  data: Pick<Event, 'kind' | 'priority' | 'payload'>, now: number) {
  const row = tx.insert(events).values({ ...subject, ...source, ...data,
    eventId: randomUUID(), recordedAt: now }).returning().get()
  tx.insert(cursors).values({ projectId: subject.projectId, seq: row.seq }).onConflictDoUpdate({
    target: cursors.projectId, set: { seq: row.seq },
  }).run()
  return row
}

function subjectFilter({ projectId, surfaceId, entityId }: Subject) {
  return and(eq(events.projectId, projectId), eq(events.surfaceId, surfaceId),
    entityId === undefined ? undefined : eq(events.entityId, entityId))
}

export function latestState(db: Database, subject: Required<Subject>) {
  const latest = (kind: string) => db.select().from(events).where(and(subjectFilter(subject), eq(events.kind, kind)))
    .orderBy(desc(events.seq)).get()
  return { progress: latest('progress'), milestone: latest('milestone'), blocker: latest('blocker'),
    lastSeen: latest('heartbeat')?.recordedAt }
}

function project(tx: Transaction, event: Event, notice: Notice, decision?: Decision) {
  const { projectId, surfaceId, entityId, seq, recordedAt } = event
  const suffix = notice.kind === 'incident' ? notice.incidentId : decision?.id ?? 'workstream'
  const key = JSON.stringify([surfaceId, entityId, event.priority, suffix])
  const where = and(eq(deliveries.projectId, projectId), eq(deliveries.key, key))
  const prior = tx.select().from(deliveries).where(where).get()
  const span = event.priority === 0 ? 5 : event.priority === 1 ? 30 : 10
  const rank = notice.kind === 'incident' ? notice.severity === 'critical' ? 2 : 1 : 0
  const escalation = !!prior && rank > prior.rank
  const subject = subjectFilter({ ...event, entityId: event.entityId ?? undefined })
  const before = and(subject, eq(events.kind, 'blocker'), lt(events.seq, seq))
  const precedingBlocker = notice.kind === 'blocker' ? tx.select({ payload: events.payload }).from(events)
    .where(before).orderBy(desc(events.seq)).get()?.payload as Extract<Notice, { kind: 'blocker' }> | undefined :
    undefined
  const transition = notice.kind === 'blocker' && precedingBlocker?.state !== notice.state
  const notify = !prior || recordedAt >= prior.deliveredAt + span * minute || escalation || transition
  const values = { seq, deliveryId: notify ? randomUUID() : prior.deliveryId,
    deliveredAt: notify ? recordedAt : prior.deliveredAt,
    count: notify ? 1 : prior.count + 1, rank: notify ? rank : Math.max(prior.rank, rank) }
  tx.insert(deliveries).values({ projectId, key, ...values }).onConflictDoUpdate({
    target: [deliveries.projectId, deliveries.key], set: values,
  }).run()
}

function requestDecision(tx: Transaction, { projectId, surfaceId, entityId }: Subject,
  { gate, evidence, options, dueAt, previousId }: Extract<Notice, { kind: 'decision' }>, now: number) {
  if (!entityId || (dueAt !== undefined && dueAt <= now)) throw new EffectConflict()
  const scope = and(eq(decisions.projectId, projectId), eq(decisions.surfaceId, surfaceId),
    eq(decisions.entityId, entityId), eq(decisions.gate, gate))
  const latest = tx.select().from(decisions).where(scope)
    .orderBy(desc(decisions.requestedAt), sql`surface_decisions.rowid DESC`).get()
  const current = latest?.status === 'pending' ? latest : undefined
  if (current && current.dueAt !== null && current.dueAt <= now) throw new EffectConflict()
  const matching = latest && canonical([latest.evidence, latest.options, latest.dueAt]) ===
    canonical([evidence, options, dueAt ?? null])
  if (latest && matching && (!previousId || previousId === latest.previousId)) return latest
  if (latest?.id !== previousId) throw new EffectConflict()
  if (current) {
    const superseded = tx.update(decisions).set({ status: 'superseded', version: current.version + 1 })
      .where(eq(decisions.id, current.id)).returning().get()
    recordDecisionOutcome(tx, superseded, now)
  }
  const active = tx.select({ size: count() }).from(decisions)
    .where(and(eq(decisions.projectId, projectId), eq(decisions.status, 'pending'))).get()!.size
  if (active >= 128) throw new EffectLimit()
  return tx.insert(decisions).values({ id: randomUUID(), projectId, surfaceId, entityId, gate, version: 1,
    status: 'pending', requestedAt: now, evidence, options, dueAt, previousId }).returning().get()
}

export function resolveDecision(tx: Transaction, projectId: string, id: string, actor: string, now: number,
  input: z.infer<typeof resolveInput> | z.infer<typeof withdrawInput>,
  verify: (decision: Decision) => void, apply: (decision: Decision, optionId: string) => unknown) {
  const scope = and(eq(decisions.projectId, projectId), eq(decisions.id, id))
  const row = tx.select().from(decisions).where(scope).get()
  if (!row || row.status !== 'pending' || row.version !== input.expectedVersion ||
      (row.dueAt !== null && row.dueAt <= now)) throw new EffectConflict()
  verify(row)
  const option = 'optionId' in input ? row.options.find((entry) => entry.id === input.optionId) : undefined
  if ('optionId' in input && !option) throw new EffectConflict()
  const receipt = option?.result === 'approved' ? apply(row, option.id) : null
  const outcome = option ? { optionId: option.id, receipt } : null
  const resolved = tx.update(decisions)
    .set({ status: option?.result ?? 'withdrawn', version: row.version + 1, actor, outcome })
    .where(scope).returning().get()
  recordDecisionOutcome(tx, resolved, now)
  return resolved
}

function recordDecisionOutcome(tx: Transaction, decision: Decision, now: number) {
  const { id, projectId, surfaceId, entityId, status, version, outcome } = decision
  const fact = surfaceFact(tx, { projectId, surfaceId, entityId }, { producer: 'decision', sourceId: id },
    { kind: 'decision-resolved', priority: 1, payload: { decisionId: id, status, version, outcome } }, now)
  const key = JSON.stringify([surfaceId, entityId, 1, id])
  tx.update(deliveries).set({ seq: fact.seq })
    .where(and(eq(deliveries.projectId, projectId), eq(deliveries.key, key))).run()
}

export function eventCenter(db: Database, projectId: string, after?: number, before?: number) {
  return db.transaction((tx) => {
    const rows = tx.select({ event: events, delivery: deliveries }).from(deliveries)
      .innerJoin(events, eq(events.seq, deliveries.seq)).where(and(eq(deliveries.projectId, projectId),
        after === undefined ? undefined : gt(deliveries.seq, after),
        before === undefined ? undefined : lt(deliveries.seq, before)))
      .orderBy(after === undefined ? desc(deliveries.seq) : asc(deliveries.seq)).limit(101).all()
    const cursor = tx.select({ seq: cursors.seq }).from(cursors).where(eq(cursors.projectId, projectId)).get()?.seq ?? 0
    const pending = tx.select().from(decisions).where(and(eq(decisions.projectId, projectId),
      eq(decisions.status, 'pending'))).orderBy(sql`${decisions.dueAt} IS NULL`, decisions.dueAt,
      decisions.requestedAt).all()
    const page = rows.slice(0, 100)
    return { cursor: after !== undefined && rows.length > 100 ? page[99].event.seq : cursor,
      nextBefore: after === undefined && rows.length > 100 ? page[99].event.seq : null,
      entries: page.map(({ event, delivery }) => ({ ...event, count: delivery.count,
        ...(delivery.rank > 0 && { severity: delivery.rank === 2 ? 'critical' : 'urgent' }),
        deliveryId: delivery.deliveryId, deliveredAt: delivery.deliveredAt })),
      pending }
  })
}

export function decisionView(db: Database, projectId: string, id: string) {
  return db.select().from(decisions).where(and(eq(decisions.projectId, projectId), eq(decisions.id, id))).get()
}

export function diagnostics(db: Database, { projectId, surfaceId, entityId }: Required<Subject>) {
  return db.select().from(events).where(and(eq(events.projectId, projectId), eq(events.surfaceId, surfaceId),
    eq(events.entityId, entityId), eq(events.kind, 'diagnostic'))).orderBy(desc(events.seq)).limit(100).all()
}

export function maintainEvents(db: Database, now: number) {
  return db.transaction((tx) => {
    const expired = tx.update(decisions).set({ status: 'expired', actor: 'system', version: sql`version + 1` })
      .where(and(eq(decisions.status, 'pending'), lte(decisions.dueAt, now)))
      .returning().all()
    for (const row of expired) recordDecisionOutcome(tx, row, now)
    const next = tx.select({ dueAt: decisions.dueAt }).from(decisions)
      .where(and(eq(decisions.status, 'pending'), isNotNull(decisions.dueAt))).orderBy(decisions.dueAt).get()?.dueAt
    const oldest = now - 7 * 24 * 60 * minute
    tx.delete(events).where(and(eq(events.kind, 'diagnostic'), lt(events.recordedAt, oldest))).run()
    return { expired, next }
  }, immediate)
}

export function applyDecision(tx: Transaction, decision: Decision, optionId: string) {
  const { projectId, surfaceId, entityId, gate } = decision
  // Gates with no registered follow-up only record their decision outcome.
  if (surfaceId !== 'research-os' || gate !== 'last-epoch') return null
  const where = and(eq(surfaceEntities.projectId, projectId), eq(surfaceEntities.surfaceId, surfaceId),
    eq(surfaceEntities.id, entityId))
  const row = tx.select().from(surfaceEntities).where(where).get()
  if (!row) throw new EffectConflict()
  // The sole pilot gate stores the selected option as a versioned, canonical workstream outcome.
  const data = { ...(row.data as Record<string, unknown>), chartRule: optionId }
  tx.update(surfaceEntities).set({ data, version: row.version + 1 }).where(where).run()
  return { surfaceId, entityId, entityVersion: row.version + 1 }
}
