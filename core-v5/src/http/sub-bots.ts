import { createHash } from 'node:crypto'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type { CoordinatorTurns } from '../coordinator/turns.ts'
import type { Database } from '../db/init.ts'
import { executionSettings } from '../db/project-settings.ts'
import {
  coordinatorTurns, messageMeta, messages, pluginWorkers, projects, routineOccurrences, routines, workers,
} from '../db/schema.ts'
import { pendingSubBotReply, subBotReceiptKey } from '../db/store.ts'
import { defineTool } from '../mcp/tools.ts'
import { engines } from '../engines/adapter.ts'
import type { WorkerManager } from '../workers/manager.ts'
import type { Changes } from './events.ts'
import { identifier } from './input.ts'
import { body, socketOnly, type Api } from './request.ts'

const sqliteText = (max: number) => z.string().trim().min(1).max(max)
  .refine((text) => !/[\u0000\uD800-\uDFFF]/u.test(text))
const createFields = {
  id: identifier, name: sqliteText(80).refine(name => [...name].length <= 40), kind: z.enum(['chat', 'discussion']),
  engine: z.enum(engines).optional(), task: sqliteText(8192).optional(),
  workerIds: z.array(identifier).max(20).refine(ids => ids.length === new Set(ids).size).optional(),
}
const createInput = z.strictObject(createFields)
  .refine(input => input.kind === 'chat' || (!input.task && !input.workerIds?.length))
const closeInput = z.strictObject({})
function botId(raw: string) {
  const id = identifier.safeParse(raw)
  if (!id.success) throw new HTTPException(400)
  return id.data
}

export function createSubBot(db: Database, changes: Changes, manager: WorkerManager,
  coordinator: CoordinatorTurns | undefined, parentId: string, input: z.infer<typeof createInput>) {
  if (input.engine && (!coordinator || !manager.engineFor(input.engine))) throw new HTTPException(409)
  const request = createHash('sha256').update(JSON.stringify([
    input.name, input.kind, input.engine, input.task, (input.workerIds ?? []).toSorted(),
  ])).digest('hex')
  const result = db.transaction((tx) => {
    const parent = tx.select().from(projects).where(eq(projects.id, parentId)).get()
    if (!parent || parent.closed) throw new HTTPException(404)
    if (parent.role !== 'project' || parent.parentId) throw new HTTPException(403)
    const prior = tx.select().from(projects).where(eq(projects.id, input.id)).get()
    if (prior) {
      if (prior.parentId !== parentId || prior.subBotRequest !== request || prior.closed) throw new HTTPException(409)
      return { id: prior.id, created: false }
    }
    const ids = input.workerIds ?? []
    if (ids.length) {
      const owned = tx.select({ id: workers.id }).from(workers)
        .leftJoin(pluginWorkers, eq(pluginWorkers.workerId, workers.id))
        .where(and(inArray(workers.id, ids), eq(workers.projectId, parentId),
          sql`${workers.ownerProjectId} IS NULL AND ${pluginWorkers.workerId} IS NULL`,
          inArray(workers.status, ['queued', 'running']))).all()
      if (owned.length !== ids.length) throw new HTTPException(409)
    }
    let settings: ReturnType<typeof executionSettings>
    try { settings = executionSettings(db, parentId, manager.cwd) } catch { throw new HTTPException(409) }
    const names = new Set(tx.select({ name: projects.name }).from(projects)
      .where(and(eq(projects.parentId, parentId), eq(projects.closed, false))).all()
      .map(({ name }) => name.toLowerCase()))
    let name = input.name
    for (let n = 2; names.has(name.toLowerCase()); n++) {
      name = [...input.name].slice(0, 39 - String(n).length).join('') + ' ' + n
    }
    const engine = input.engine ?? coordinator?.engine
    tx.insert(projects).values({ id: input.id, name, parentId, subBotKind: input.kind, subBotRequest: request,
      cwd: settings.cwd, permissionMode: settings.permissionMode, coordinatorEngine: engine,
      defaultWorkerEngine: parent.defaultWorkerEngine, defaultWorkerModel: parent.defaultWorkerModel,
      defaultWorkerEffort: parent.defaultWorkerEffort }).run()
    if (ids.length) tx.update(workers).set({ ownerProjectId: input.id }).where(inArray(workers.id, ids)).run()
    if (input.task) {
      const { id: messageId } = tx.insert(messages).values({ projectId: input.id, role: 'user', text: input.task })
        .returning({ id: messages.id }).get()
      if (engine) tx.insert(coordinatorTurns).values({ projectId: input.id, messageId, engine, status: 'queued' }).run()
    }
    return { id: input.id, created: true }
  }, { behavior: 'immediate' })
  changes.publish(result.id)
  changes.publish(parentId)
  coordinator?.schedule(result.id)
  return result
}

export function mountSubBots(app: Api, db: Database, changes: Changes, manager: WorkerManager,
  coordinator?: CoordinatorTurns) {
  app.post('/api/bots/:id/sub-bot-replies/claim', async (c) => {
    socketOnly(c)
    const { messageId } = await body(c, z.strictObject({ messageId: z.int().positive() }))
    const id = botId(c.req.param('id'))
    const claimed = db.transaction((tx) => {
      const parent = tx.select().from(projects).where(eq(projects.id, id)).get()
      if (!parent || parent.closed || parent.parentId || parent.role !== 'project') throw new HTTPException(404)
      if (!pendingSubBotReply(tx, id, messageId).get()) return false
      tx.insert(messageMeta).values({ messageId, key: subBotReceiptKey, value: 'true', version: 1 }).run()
      return true
    }, { behavior: 'immediate' })
    if (claimed) changes.publish(id)
    return c.json({ claimed })
  })

  app.post('/api/bots/:id/sub-bots', async (c) => {
    socketOnly(c)
    const input = await body(c, createInput)
    const result = createSubBot(db, changes, manager, coordinator, botId(c.req.param('id')), input)
    return c.json(result, result.created ? 201 : 200)
  })

  app.post('/api/bots/:id/sub-bots/close', async (c) => {
    socketOnly(c)
    await body(c, closeInput)
    const id = botId(c.req.param('id'))
    const result = db.transaction((tx) => {
      const row = tx.select().from(projects).where(eq(projects.id, id)).get()
      if (!row) throw new HTTPException(404)
      if (!row.parentId) throw new HTTPException(400)
      if (row.closed) return { closed: true, parentBotId: row.parentId, returned: 0, stopped: 0 }
      const busy = ['queued', 'running'] as const
      const turn = tx.select({ id: coordinatorTurns.messageId }).from(coordinatorTurns).where(and(
        eq(coordinatorTurns.projectId, id),
        or(inArray(coordinatorTurns.status, busy), eq(coordinatorTurns.exitPending, true)))).get()
      const worker = tx.select({ id: workers.id }).from(workers).where(and(eq(workers.projectId, id),
        or(inArray(workers.status, busy), eq(workers.exitPending, true)))).get()
      const routine = tx.select({ id: routines.id }).from(routines).where(and(eq(routines.projectId, id),
        inArray(routines.status, ['active', 'pending_delivery', 'delivery_uncertain']))).get()
      const runningRoutine = tx.select({ id: routineOccurrences.routineId }).from(routineOccurrences)
        .where(and(eq(routineOccurrences.projectId, id), inArray(routineOccurrences.state, ['running', 'pending'])))
        .get()
      if (turn || worker || runningRoutine || (routine && row.subBotKind !== 'workflow')) throw new HTTPException(409)
      const returned = tx.update(workers).set({ ownerProjectId: null }).where(eq(workers.ownerProjectId, id)).run()
      tx.update(projects).set({ closed: true }).where(eq(projects.id, id)).run()
      return { closed: true, parentBotId: row.parentId, returned: Number(returned.changes), stopped: 0 }
    }, { behavior: 'immediate' })
    changes.publish(id)
    changes.publish(result.parentBotId)
    return c.json(result)
  })
}

export function subBotTool(db: Database, changes: Changes, workers: WorkerManager, coordinator: CoordinatorTurns) {
  const input = z.strictObject({ requestId: identifier, name: createFields.name,
    task: createFields.task, workerIds: createFields.workerIds, engine: createFields.engine })
    .refine(value => value.task || value.workerIds?.length)
  return defineTool('Open a sub bot of the current project with a task or move its active workers into one.',
    ['coordinator'], input, ({ requestId, ...fields }, { projectId }, live) => {
      if (!live?.()) throw new Error('This coordinator is no longer active')
      const id = 'sub-' + createHash('sha256').update(JSON.stringify([projectId, requestId])).digest('hex').slice(0, 48)
      return createSubBot(db, changes, workers, coordinator, projectId, { ...fields, id, kind: 'chat' })
    })
}
