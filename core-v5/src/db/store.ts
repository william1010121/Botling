import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import type { Database } from './init.ts'
import { approvals, idempotencyKeys, messages, projects, workers } from './schema.ts'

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

export function snapshot(db: Database, project: typeof projects.$inferSelect, before?: number) {
  return db.transaction((tx) => {
    const page = tx.select().from(messages).where(and(eq(messages.projectId, project.id),
      before === undefined ? undefined : lt(messages.id, before)))
      .orderBy(desc(messages.id)).limit(pageSize + 1).all()
    const recent = page.slice(0, pageSize).reverse()
    return {
      project,
      messages: recent,
      nextBefore: page.length > pageSize ? recent[0].id : null,
      workers: tx.select().from(workers).where(and(eq(workers.projectId, project.id), active)).all(),
      approvals: tx.select().from(approvals).where(and(eq(approvals.projectId, project.id), pending)).all(),
    }
  })
}

export function sendMessage(db: Database, projectId: string, actor: string, requestId: string, text: string) {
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
