import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import type { Database } from './init.ts'
import type { Engine } from '../engines/adapter.ts'
import {
  approvals, coordinatorTurns, frameRefs, idempotencyKeys, messages, projects,
  rehearsalAttachments, rehearsalProjects, workers,
} from './schema.ts'

const active = inArray(workers.status, ['queued', 'running'])
const pending = isNull(approvals.response)

export function listProjects(db: Database, readableIds?: readonly string[]) {
  return db.select({
    id: projects.id,
    name: projects.name,
    latestMessage: sql<string | null>`(SELECT substr(text, 1, 160) FROM messages
      WHERE project_id = projects.id ORDER BY id DESC LIMIT 1)`,
    activeWorkers: sql`(SELECT count(*) FROM workers WHERE project_id = projects.id AND ${active})`.mapWith(Number),
    pendingApprovals: sql`(SELECT count(*) FROM approvals
      WHERE project_id = projects.id AND ${pending})`.mapWith(Number),
  }).from(projects).where(readableIds && inArray(projects.id, readableIds)).orderBy(projects.name, projects.id).all()
}

const pageSize = 100

export function snapshot(db: Database, project: typeof projects.$inferSelect, before?: number, includeLocal = false) {
  return db.transaction((tx) => {
    const page = tx.select({ message: messages, coordinator: coordinatorTurns.replyId }).from(messages)
      .leftJoin(coordinatorTurns, eq(coordinatorTurns.replyId, messages.id))
      .where(and(eq(messages.projectId, project.id),
      before === undefined ? undefined : lt(messages.id, before)))
      .orderBy(desc(messages.id)).limit(pageSize + 1).all()
    const recent = page.slice(0, pageSize).reverse().map(({ message, coordinator }) =>
      coordinator === null ? message : { ...message, role: 'coordinator' as const })
    const refs = (clause: ReturnType<typeof and>) => tx.select().from(frameRefs)
      .where(and(eq(frameRefs.projectId, project.id), clause)).orderBy(frameRefs.id).limit(100).all()
      .map((record) => ({ ...record, data: JSON.parse(record.data) }))
    const ids = recent.map(({ id }) => id)
    const cards = includeLocal ? refs(inArray(frameRefs.messageId, ids)) : []
    const attachments = includeLocal ? tx.select({
      id: rehearsalAttachments.id, messageId: rehearsalAttachments.messageId,
      name: rehearsalAttachments.name, sha256: rehearsalAttachments.sha256,
    }).from(rehearsalAttachments).where(and(eq(rehearsalAttachments.projectId, project.id),
      inArray(rehearsalAttachments.messageId, ids))).orderBy(rehearsalAttachments.id).all() : []
    const rehearsal = includeLocal && tx.select({ waitingCount: rehearsalProjects.waitingCount })
      .from(rehearsalProjects).where(eq(rehearsalProjects.projectId, project.id)).get()
    const pins = includeLocal && before === undefined ? refs(eq(frameRefs.slot, 'pinItems')) : []
    return {
      project,
      ...cards.length && { cards },
      ...pins.length && { pins },
      ...attachments.length && { attachments },
      ...rehearsal && { rehearsal },
      messages: recent,
      nextBefore: page.length > pageSize ? recent[0].id : null,
      workers: tx.select().from(workers).where(and(eq(workers.projectId, project.id), active)).all(),
      approvals: tx.select().from(approvals).where(and(eq(approvals.projectId, project.id), pending)).all(),
    }
  })
}

export function sendMessage(db: Database, projectId: string, actor: string, requestId: string,
  text: string, engine?: Engine) {
  return db.transaction((tx) => {
    const prior = tx.select({ message: messages }).from(idempotencyKeys)
      .innerJoin(messages, eq(idempotencyKeys.messageId, messages.id))
      .where(and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.actor, actor),
        eq(idempotencyKeys.operation, 'message'), eq(idempotencyKeys.requestId, requestId))).get()
    if (prior) return prior.message.text === text ? { message: prior.message, created: false } : undefined

    const message = tx.insert(messages).values({ projectId, role: 'user', text }).returning().get()
    tx.insert(idempotencyKeys).values({
      projectId, actor, operation: 'message', requestId, messageId: message.id,
    }).run()
    if (engine) tx.insert(coordinatorTurns).values({ messageId: message.id, projectId, engine, status: 'queued' }).run()
    return { message, created: true }
  }, { behavior: 'immediate' })
}

export function resolveApproval(db: Database, card: typeof approvals.$inferSelect, actor: string,
  version: number, response: string) {
  if (card.response !== null) {
    return card.version === version + 1 && card.resolvedBy === actor && card.response === response
      ? { version: card.version, changed: false } : undefined
  }
  const updated = db.update(approvals).set({ response, resolvedBy: actor, version: version + 1 })
    .where(and(eq(approvals.id, card.id), eq(approvals.version, version), isNull(approvals.response)))
    .returning({ version: approvals.version }).get()
  return updated && { ...updated, changed: true }
}
