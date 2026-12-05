import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import type { Database } from './init.ts'
import { approvals, idempotencyKeys, messages, projects, workers } from './schema.ts'

export function snapshot(db: Database, project: typeof projects.$inferSelect) {
  return db.transaction((tx) => ({
    project,
    messages: tx.select().from(messages).where(eq(messages.projectId, project.id))
      .orderBy(desc(messages.id)).limit(100).all().reverse(),
    workers: tx.select().from(workers).where(and(eq(workers.projectId, project.id),
      inArray(workers.status, ['queued', 'running']))).all(),
    approvals: tx.select().from(approvals).where(and(eq(approvals.projectId, project.id),
      isNull(approvals.response))).all(),
  }))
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
