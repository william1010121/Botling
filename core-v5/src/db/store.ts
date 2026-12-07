import { and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { attachmentRows, canAttach } from './attachments.ts'
import { htmlRefs } from '../visuals/store.ts'
import type { Database } from './init.ts'
import { reservedBotId, systemBots } from './system-bots.ts'
import type { Engine, EngineChoice } from '../engines/adapter.ts'
import {
  approvals, coordinatorTurns, engineUsage, frameRefs, idempotencyKeys, messageAttachments, messageMeta, messages,
  projects, pluginTabs, pluginWorkers, rehearsalAttachments, rehearsalProjects, slashReceipts, workerMessages, workers,
} from './schema.ts'

const workerOwner = sql`coalesce(${workers.ownerProjectId}, ${workers.projectId})`
const active = and(inArray(workers.status, ['queued', 'running']),
  sql`NOT EXISTS (SELECT 1 FROM ${pluginWorkers} WHERE ${pluginWorkers.workerId} = ${workers.id})`)
export const subBotReceiptKey = 'subBotReply'
const subBotReply = sql`(instr(${messages.text}, '<sub-bot') > 0 OR instr(${messages.text}, '<remove-sub-bot') > 0)
  AND NOT EXISTS (SELECT 1 FROM message_meta WHERE message_id = ${messages.id} AND key = ${subBotReceiptKey})`
export function pendingSubBotReply(db: Database | Transaction, projectId: string, id?: number) {
  return db.select({ id: messages.id, text: messages.text, coordinatorMessageId: coordinatorTurns.messageId })
    .from(coordinatorTurns).innerJoin(messages, eq(messages.id, coordinatorTurns.replyId))
    .where(and(eq(coordinatorTurns.projectId, projectId), eq(messages.projectId, projectId),
      eq(coordinatorTurns.status, 'completed'), id === undefined ? undefined : eq(messages.id, id), subBotReply))
    .orderBy(messages.id)
}

const pending = isNull(approvals.response)

export function seedSystemBots(db: Database) {
  db.transaction((tx) => {
    for (const bot of systemBots) {
      const existing = tx.select({ role: projects.role }).from(projects).where(eq(projects.id, bot.id)).get()
      if (!existing) tx.insert(projects).values(bot).run()
      else if (existing.role !== bot.role) throw new Error('Existing project uses reserved bot ID: ' + bot.id)
    }
  }, { behavior: 'immediate' })
}

export function createProject(db: Database, input: Omit<typeof projects.$inferInsert, 'role'>) {
  if (reservedBotId(input.id)) return { status: 'reserved' as const }
  const project = db.insert(projects).values({ ...input, role: 'project' }).onConflictDoNothing().returning().get()
  return project ? { status: 'created' as const, project } : { status: 'conflict' as const }
}

const projectStatus = {
  id: projects.id,
  name: projects.name,
  activeWorkers: sql`(SELECT count(*) FROM workers WHERE ${workerOwner} = projects.id AND ${active})`.mapWith(Number),
  pendingApprovals: sql`(SELECT count(*) FROM approvals
    WHERE project_id = projects.id AND ${pending})`.mapWith(Number),
}

export function projectOverview(db: Database, after?: string) {
  const rows = db.select(projectStatus).from(projects)
    .where(and(eq(projects.role, 'project'), eq(projects.closed, false),
      after === undefined ? undefined : gt(projects.id, after)))
    .orderBy(projects.id).limit(101).all()
  return { projects: rows.slice(0, 100), nextAfter: rows.length > 100 ? rows[99].id : null }
}

export function listProjects(db: Database, readableIds?: readonly string[], includeLocal = false) {
  return db.select({
    ...projectStatus,
    role: projects.role,
    ...(includeLocal && { parentId: projects.parentId, subBotKind: projects.subBotKind,
      coordinatorEngine: projects.coordinatorEngine,
      pendingSubBotReplies: sql<boolean>`projects.parent_id IS NULL AND projects.role = 'project' AND EXISTS (
        SELECT 1 FROM coordinator_turns JOIN messages ON messages.id = coordinator_turns.reply_id
        WHERE coordinator_turns.project_id = projects.id AND coordinator_turns.status = 'completed'
          AND ${subBotReply})`.mapWith(Boolean) }),
    latestMessage: sql<string | null>`(SELECT substr(text, 1, 160) FROM messages
      WHERE project_id = projects.id ORDER BY id DESC LIMIT 1)`,
    latestAt: sql<number | null>`(SELECT created_at FROM messages
      WHERE project_id = projects.id ORDER BY id DESC LIMIT 1)`.mapWith(Number),
  }).from(projects).where(and(eq(projects.closed, false), readableIds && inArray(projects.id, readableIds)))
    .orderBy(sql`${projects.name} COLLATE NOCASE`, projects.id).all()
    .map(({ parentId, subBotKind, coordinatorEngine, pendingSubBotReplies, ...row }) => ({
      ...row, ...(parentId && { parentId, subBotKind, coordinatorEngine }),
      ...(pendingSubBotReplies && { pendingSubBotReplies }),
    }))
}

export function recordEngineUsage(db: Database,
  { projectId, engine, model, role, timestamp, inputTokens, outputTokens,
    cacheReadTokens, cacheWriteTokens, contextUsed, contextLimit }: typeof engineUsage.$inferSelect['data'] &
    { projectId: string; engine: Engine }) {
  const data = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextUsed, contextLimit,
    model, role, timestamp }
  db.insert(engineUsage).values({ projectId, engine, data }).onConflictDoUpdate({
    target: [engineUsage.projectId, engineUsage.engine], set: { data },
  }).run()
}

const pageSize = 100
type MetaRecord = Record<string, { value: unknown; version: number }>
const submitted = alias(coordinatorTurns, 'submitted')

/** `after` reads the page of messages following that id, oldest first, for incremental readers. */
export function snapshot(db: Database, project: typeof projects.$inferSelect, before?: number, includeLocal = false,
  after?: number) {
  return db.transaction((tx) => {
    const page = tx.select({
      message: messages, coordinator: coordinatorTurns.messageId, replyId: submitted.replyId,
      steps: coordinatorTurns.steps, turnSteps: submitted.steps,
    }).from(messages)
      .leftJoin(coordinatorTurns, eq(coordinatorTurns.replyId, messages.id))
      .leftJoin(submitted, eq(submitted.messageId, messages.id))
      .where(and(eq(messages.projectId, project.id),
        before === undefined ? undefined : lt(messages.id, before),
        after === undefined ? undefined : gt(messages.id, after)))
      .orderBy(after === undefined ? desc(messages.id) : messages.id).limit(pageSize + 1).all()
    const rows = after === undefined ? page.slice(0, pageSize).reverse() : page.slice(0, pageSize)
    const renders = includeLocal ? htmlRefs(tx, project.id, 'chat',
      rows.map(({ message, coordinator }) => String(coordinator ?? message.id))) : undefined
    const meta = new Map<number, MetaRecord>()
    if (includeLocal) {
      for (const row of tx.select().from(messageMeta)
        .where(inArray(messageMeta.messageId, rows.map(({ message }) => message.id))).all()) {
        if (row.key === subBotReceiptKey) continue
        // A null-prototype record keeps a stored key such as "__proto__" an own property (CS-01).
        const entries: MetaRecord = meta.get(row.messageId) ?? Object.create(null)
        entries[row.key] = { value: JSON.parse(row.value), version: row.version }
        meta.set(row.messageId, entries)
      }
    }
    const subBotReplies = includeLocal && before === undefined && after === undefined &&
      !project.parentId && project.role === 'project' ? pendingSubBotReply(tx, project.id).limit(8).all() : []
    const recent = rows.map(({ message: { source, ...message }, coordinator, replyId, steps, turnSteps }) => {
      const visual = renders?.get(String(coordinator ?? message.id))
      // A reply carries its turn's steps; a user line whose turn ended without a reply carries them itself.
      const shown = includeLocal ? steps ?? (replyId === null ? turnSteps : null) : null
      return { ...message, ...(source && { source }),
        ...((source || coordinator !== null) && { role: 'coordinator' as const }),
        ...(visual && replyId === null && { htmlRenders: visual }),
        ...(includeLocal && coordinator !== null && { coordinatorMessageId: coordinator }),
        ...(shown && { steps: shown }), ...(meta.has(message.id) && { meta: meta.get(message.id) }) }
    })
    const refs = (clause: ReturnType<typeof and>) => tx.select().from(frameRefs)
      .where(and(eq(frameRefs.projectId, project.id), eq(frameRefs.removed, false), clause))
      .orderBy(frameRefs.id).limit(100).all()
      .map(({ removed: _removed, ...record }) => ({ ...record, data: JSON.parse(record.data) }))
    const ids = recent.map(({ id }) => id)
    const cards = includeLocal ? refs(inArray(frameRefs.messageId, ids)) : []
    const imported = includeLocal ? tx.select({
      id: rehearsalAttachments.id, messageId: rehearsalAttachments.messageId,
      name: rehearsalAttachments.name, sha256: rehearsalAttachments.sha256,
    }).from(rehearsalAttachments).where(and(eq(rehearsalAttachments.projectId, project.id),
      inArray(rehearsalAttachments.messageId, ids))).orderBy(rehearsalAttachments.id).all() : []
    const attachments = includeLocal ? [...imported, ...attachmentRows(tx, project.id, ids)
      .orderBy(messageAttachments.position).all()] : []
    const workerNotes = includeLocal && before === undefined ? tx.select().from(workerMessages)
      .where(and(eq(workerMessages.projectId, project.id), sql`${workerMessages.kind} <> 'steer'`))
      .orderBy(desc(workerMessages.id)).limit(100).all() : []
    const rehearsal = includeLocal && tx.select({ waitingCount: rehearsalProjects.waitingCount })
      .from(rehearsalProjects).where(eq(rehearsalProjects.projectId, project.id)).get()
    const pins = includeLocal && before === undefined ? refs(eq(frameRefs.slot, 'pinItems')) : []
    const tabs = includeLocal && before === undefined ? tx.select().from(pluginTabs)
      .where(eq(pluginTabs.projectId, project.id))
      .orderBy(pluginTabs.pluginId, pluginTabs.contribution).limit(128).all()
      .map((record) => ({ ...record, data: JSON.parse(record.data) })) : []
    const telemetry = before === undefined
      ? tx.select().from(engineUsage).where(eq(engineUsage.projectId, project.id)).all() : []
    const ratios = telemetry.flatMap(({ engine, data: { contextUsed, contextLimit } }) =>
      contextUsed !== undefined && contextUsed >= 0 && contextLimit && contextLimit > 0
        ? [[engine, Math.min(1, contextUsed / contextLimit)] as const] : [])
    return {
      ...telemetry.length && {
        usageTelemetry: Object.fromEntries(telemetry.map(({ engine, data }) => [engine, data])),
      },
      ...ratios.length && { engineUsage: Object.fromEntries(ratios) },
      project: includeLocal ? project : { id: project.id, name: project.name, role: project.role },
      ...workerNotes.length && { workerNotes },
      ...tabs.length && { tabs },
      ...cards.length && { cards },
      ...pins.length && { pins },
      ...attachments.length && { attachments },
      ...rehearsal && { rehearsal },
      messages: recent,
      ...subBotReplies.length && { subBotReplies },
      nextBefore: after === undefined && page.length > pageSize ? recent[0].id : null,
      ...(after !== undefined && { nextAfter: page.length > pageSize ? recent[pageSize - 1].id : null }),
      workers: tx.select().from(workers).where(and(eq(workerOwner, project.id), active))
        .orderBy(sql`workers.rowid`).all().map(({ requestedChoice: _requestedChoice, ...worker }) => worker),
      approvals: tx.select().from(approvals).where(and(eq(approvals.projectId, project.id), pending)).all(),
    }
  })
}

export function sendMessage(db: Database, projectId: string, actor: string, requestId: string,
  text: string, engine?: Engine, { model, effort }: EngineChoice = {}, explicit = false, attachmentIds: string[] = []) {
  return db.transaction((tx) => {
    if (tx.select({ requestId: slashReceipts.requestId }).from(slashReceipts).where(and(
      eq(slashReceipts.projectId, projectId), eq(slashReceipts.actor, actor), eq(slashReceipts.requestId, requestId),
    )).get()) return
    const prior = tx.select({ message: { id: messages.id, projectId: messages.projectId, role: messages.role,
      text: messages.text, workerId: messages.workerId, createdAt: messages.createdAt },
      choice: { engine: coordinatorTurns.engine, model: coordinatorTurns.model, effort: coordinatorTurns.effort },
    }).from(idempotencyKeys)
      .innerJoin(messages, eq(idempotencyKeys.messageId, messages.id))
      .leftJoin(coordinatorTurns, eq(coordinatorTurns.messageId, messages.id))
      .where(and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.actor, actor),
        eq(idempotencyKeys.operation, 'message'), eq(idempotencyKeys.requestId, requestId))).get()
    if (prior) {
      const choice = prior.choice
      const sameChoice = (!explicit || choice?.engine === engine) &&
        (choice?.model ?? undefined) === model && (choice?.effort ?? undefined) === effort
      const refs = tx.select({ id: messageAttachments.attachmentId }).from(messageAttachments)
        .where(eq(messageAttachments.messageId, prior.message.id)).orderBy(messageAttachments.position).all()
      const sameFiles = refs.length === attachmentIds.length &&
        refs.every(({ id }, index) => id === attachmentIds[index])
      if (prior.message.text === text && sameChoice && sameFiles) {
        return { message: prior.message, created: false }
      }
      return
    }

    if (attachmentIds.length && !canAttach(tx, projectId, attachmentIds)) return
    const { source: _source, ...message } = tx.insert(messages).values({ projectId, role: 'user', text })
      .returning().get()
    tx.insert(idempotencyKeys).values({
      projectId, actor, operation: 'message', requestId, messageId: message.id,
    }).run()
    if (attachmentIds.length) tx.insert(messageAttachments).values(attachmentIds.map((attachmentId, position) =>
      ({ messageId: message.id, position, attachmentId }))).run()
    if (engine) tx.insert(coordinatorTurns).values({
      messageId: message.id, projectId, engine, model, effort, status: 'queued',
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

/** Compare-and-set one metadata value of a message: `version` is the one the caller read (0 for none). */
export function setMessageMeta(db: Database, projectId: string, messageId: number, key: string,
  value: unknown, version: number) {
  return db.transaction((tx) => {
    const inProject = (id: number) => !!tx.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.id, id), eq(messages.projectId, projectId))).get()
    if (!inProject(messageId)) return 'missing' as const
    if (key === 'replyTo' && typeof value === 'number' && (value === messageId || !inProject(value))) {
      return 'invalid' as const
    }
    const json = JSON.stringify(value)
    const scope = and(eq(messageMeta.messageId, messageId), eq(messageMeta.key, key))
    const row = tx.select().from(messageMeta).where(scope).get()
    if ((row?.version ?? 0) !== version) {
      return row?.version === version + 1 && row.value === json ? { version: row.version, changed: false } : undefined
    }
    if (row) tx.update(messageMeta).set({ value: json, version: version + 1 }).where(scope).run()
    else tx.insert(messageMeta).values({ messageId, key, value: json, version: 1 }).run()
    return { version: version + 1, changed: true }
  }, { behavior: 'immediate' })
}
