import { createHash } from 'node:crypto'
import { and, count, eq, inArray } from 'drizzle-orm'
import type { Database, Transaction } from '../db/init.ts'
import { messages } from '../db/schema.ts'
import { surfaceJobs } from '../db/surface-schema.ts'
import { htmlRenders } from './schema.ts'

type Kind = typeof htmlRenders.$inferSelect.kind
export type RenderScope = { kind: 'chat'; messageId: number } | { kind: 'thread'; surfaceId: string; workerId: string }

export function saveHtml(db: Database, projectId: string, scope: RenderScope,
  requestId: string, title: string, html: string) {
  const { kind } = scope
  const target = kind === 'chat' ? String(scope.messageId) : scope.workerId
  const id = createHash('sha256').update(JSON.stringify([kind, target, requestId])).digest('hex')
  return db.transaction((tx) => {
    const joined = kind === 'chat'
      ? tx.select({ id: messages.id }).from(messages).where(and(
        eq(messages.projectId, projectId), eq(messages.id, scope.messageId))).get()
      : tx.select({ id: surfaceJobs.workerId }).from(surfaceJobs).where(and(eq(surfaceJobs.projectId, projectId),
        eq(surfaceJobs.surfaceId, scope.surfaceId), eq(surfaceJobs.workerId, target),
        eq(surfaceJobs.kind, 'thread'))).get()
    if (!joined) throw new Error('Visual scope unavailable')
    const ref = { id, title }
    const key = and(eq(htmlRenders.projectId, projectId), eq(htmlRenders.id, id))
    const previous = tx.select({ title: htmlRenders.title, html: htmlRenders.html }).from(htmlRenders).where(key).get()
    if (previous) {
      if (previous.title !== title || previous.html !== html) throw new Error('Visual request conflicts')
      return ref
    }
    const { size } = tx.select({ size: count() }).from(htmlRenders).where(and(
      eq(htmlRenders.projectId, projectId), eq(htmlRenders.kind, kind), eq(htmlRenders.target, target))).get()!
    if (size >= 8) throw new Error('Visual attachment limit reached')
    tx.insert(htmlRenders).values({ ...ref, projectId, kind, target, html }).run()
    return ref
  }, { behavior: 'immediate' })
}

export function readHtml(db: Database, projectId: string, id: string) {
  return db.select({ html: htmlRenders.html }).from(htmlRenders).where(and(
    eq(htmlRenders.projectId, projectId), eq(htmlRenders.id, id))).get()?.html
}

export function htmlRefs(db: Database | Transaction, projectId: string, kind: Kind, targets: readonly string[]) {
  const rows = db.select({ id: htmlRenders.id, title: htmlRenders.title, target: htmlRenders.target })
    .from(htmlRenders).where(and(eq(htmlRenders.projectId, projectId), eq(htmlRenders.kind, kind),
      inArray(htmlRenders.target, targets))).orderBy(htmlRenders.id).all()
  const byTarget = new Map<string, { id: string; title: string }[]>()
  for (const { target, ...ref } of rows) {
    const refs = byTarget.get(target)
    if (refs) refs.push(ref)
    else byTarget.set(target, [ref])
  }
  return byTarget
}
