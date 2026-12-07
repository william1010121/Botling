import { eq } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { coordinatorTurns, messages, pluginWorkers, projects, routines, routineOccurrences, workerMessages, workers } from '../src/db/schema.ts'
import { projectOverview } from '../src/db/store.ts'
import type { TurnResult } from '../src/engines/adapter.ts'
import { engineRegistry } from '../src/engines/registry.ts'
import { createApp } from '../src/http/app.ts'
import { subBotTool } from '../src/http/sub-bots.ts'
import { CoordinatorTurns } from '../src/coordinator/turns.ts'
import { Changes } from '../src/http/events.ts'
import { WorkerManager } from '../src/workers/manager.ts'

test('moves only selected public workers atomically, routes a running report and returns workers on close', async () => {
  const db = openDatabase(':memory:')
  const changes = new Changes()
  const report = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const began = Promise.withResolvers<void>()
  const secondRelease = Promise.withResolvers<void>()
  const started: string[] = []
  const manager = new WorkerManager(db.db, engineRegistry([{
    engine: 'mock',
    async start({ projectId }) {
      started.push(projectId)
      const firstSession = started.length === 1
      return {
        id: 'worker-session',
        async turn() {
          if (!firstSession) await secondRelease.promise
          began.resolve()
          await release.promise
          return { status: 'completed', text: 'Worker finished' }
        },
        async interrupt() {},
        async stop() {},
      }
    },
    async resume() { throw new Error('Unexpected resume') },
  }]), (id) => {
    if (id === 'child' && db.db.select().from(messages).where(eq(messages.text, 'Worker finished')).get()) report.resolve()
  }, { maxConcurrency: 1, ownerEngine: 'mock' })
  const app = createApp(db.db, manager, changes)
  const call = (path: string, data?: object, transport: 'socket' | 'loopback' = 'socket') =>
    app.request('http://localhost/api/bots' + path, {
      method: data ? 'POST' : 'GET', headers: { host: 'localhost', 'content-type': 'application/json' },
      ...(data && { body: JSON.stringify(data) }),
    }, { transport })
  try {
    db.db.insert(projects).values(['parent', 'other'].map(id => ({ id, name: id }))).run()
    const first = manager.dispatch('parent', 'a', 'Investigate')!.worker.id
    await began.promise
    const second = manager.dispatch('parent', 'b', 'Review')!.worker.id
    const foreign = manager.dispatch('other', 'c', 'Other project')!.worker.id
    const scoped = manager.dispatch('parent', 'd', 'Plugin worker')!.worker.id
    db.db.insert(pluginWorkers).values({ workerId: scoped, projectId: 'parent', pluginId: 'fixture', revision: '1', epoch: 'test',
      executionScope: 'plugin:test', requestId: 'd' }).run()
    db.db.insert(workers).values({ id: 'finished', projectId: 'parent', requestId: 'done',
      task: 'Done', status: 'completed' }).run()
    const create = { id: 'child', name: 'Review', kind: 'chat', workerIds: [first, second] }
    expect((await call('/parent/sub-bots', create, 'loopback')).status).toBe(404)
    expect((await call('/parent/sub-bots', { ...create, workerIds: [first, foreign] })).status).toBe(409)
    expect((await call('/parent/sub-bots', { ...create, workerIds: [first, scoped] })).status).toBe(409)
    expect((await call('/parent/sub-bots', { ...create, workerIds: [first, 'finished'] })).status).toBe(409)
    expect(manager.list('parent').map(({ id }) => id)).toEqual([second, first, 'finished'])
    expect((await call('/parent/sub-bots', create)).status).toBe(201)
    expect((await call('/parent/sub-bots', create)).status).toBe(200)
    expect((await call('/parent/sub-bots', { ...create, task: 'Different task' })).status).toBe(409)
    expect((await call('/parent/sub-bots', { ...create, id: 'duplicate' })).status).toBe(409)
    expect((await call('/child/sub-bots', { id: 'nested', name: 'Nested', kind: 'discussion' })).status).toBe(403)
    expect((await (await call('/child/snapshot')).json())).toMatchObject({
      project: { parentId: 'parent' }, workers: [{ id: first }, { id: second }],
    })
    expect(manager.list('parent').map(({ id }) => id)).toEqual(['finished'])
    const listing = await (await call('')).json()
    expect(listing).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'parent', activeWorkers: 0 }),
      expect.objectContaining({ id: 'child', parentId: 'parent', subBotKind: 'chat', activeWorkers: 2 }),
    ]))
    const remoteListing = await (await call('', undefined, 'loopback')).json()
    expect(remoteListing.find((row: { id: string }) => row.id === 'child')).toEqual({
      id: 'child', name: 'Review', role: 'project', activeWorkers: 2, pendingApprovals: 0, latestMessage: null, latestAt: null,
    })
    expect((await call('/child/workers/' + second + '/messages', { text: 'Follow-up' }, 'loopback')).status).toBe(404)
    expect((await call('/child/workers/' + second + '/messages', { text: 'Follow-up' })).status).toBe(200)
    expect(db.db.select().from(workerMessages).where(eq(workerMessages.workerId, second)).get()).toMatchObject({
      projectId: 'parent', text: 'Follow-up',
    })
    db.db.update(projects).set({ coordinatorEngine: 'agy' }).where(eq(projects.id, 'child')).run()
    expect(manager.notifyOwner('parent', first, 'report', 'Progress so far')).toBe(true)
    expect(db.db.select().from(workerMessages).where(eq(workerMessages.workerId, first)).get())
      .toMatchObject({ projectId: 'child', text: 'Progress so far' })
    expect(db.db.select().from(coordinatorTurns).get()).toMatchObject({ projectId: 'child', engine: 'agy' })
    expect(manager.cancel('parent', first)).toBe(false)
    expect(manager.sendMessage('parent', first, 'Former owner')).toBe(false)
    expect(manager.live('child').map(row => row.workerId)).toEqual([first])
    release.resolve()
    await report.promise
    expect(db.db.select().from(messages).where(eq(messages.workerId, first)).get()).toMatchObject({ projectId: 'child', workerId: first })
    expect(started[0]).toBe('parent')
    db.db.update(coordinatorTurns).set({ status: 'completed' }).run()
    expect((await call('/parent/sub-bots/close', {})).status).toBe(400)
    expect(await (await call('/child/sub-bots/close', {})).json()).toMatchObject({
      closed: true, parentBotId: 'parent', returned: 2,
    })
    expect((await call('/child/snapshot')).status).toBe(404)
    expect((await (await call('')).json()).map(({ id }: { id: string }) => id)).not.toContain('child')
    expect(db.db.select().from(workers).all().filter(row => row.projectId === 'parent')
      .map(row => row.ownerProjectId)).toEqual([null, null, null, null])
    expect(db.db.select().from(messages).where(eq(messages.workerId, first)).get()).toMatchObject({ projectId: 'child' })
  } finally {
    release.resolve()
    secondRelease.resolve()
    await manager.close()
    db.close()
  }
})

test('archives a discussion only after its own worker is idle and protects workflow history', async () => {
  const db = openDatabase(':memory:')
  const manager = new WorkerManager(db.db, engineRegistry([]), () => {}, { maxConcurrency: 0 })
  const app = createApp(db.db, manager, new Changes())
  const call = (path: string, data?: object, transport: 'socket' | 'loopback' = 'socket') => app.request('http://localhost/api/bots/' + path, {
    method: data ? 'POST' : 'GET', headers: { host: 'localhost', 'content-type': 'application/json' },
    ...(data && { body: JSON.stringify(data) }),
  }, { transport })
  try {
    db.db.insert(projects).values({ id: 'parent', name: 'Parent' }).run()
    db.db.insert(projects).values([{ id: 'closed', name: 'Closed', closed: true },
      { id: 'main', name: 'Main', role: 'main' }]).run()
    const discussion = { id: 'room', name: 'Discuss', kind: 'discussion' }
    expect((await call('closed/sub-bots', discussion)).status).toBe(404)
    expect((await call('main/sub-bots', discussion)).status).toBe(403)
    expect((await call('parent/sub-bots', { ...discussion, task: 'invalid' })).status).toBe(400)
    expect((await call('parent/sub-bots', discussion)).status).toBe(201)
    expect((await call('parent/sub-bots', { ...discussion, id: 'room2' })).status).toBe(201)
    expect(await (await call('room2/snapshot')).json()).toMatchObject({
      project: { parentId: 'parent', name: 'Discuss 2', subBotKind: 'discussion' }, messages: [],
    })
    db.db.insert(workers).values({ id: 'busy', projectId: 'room', requestId: 'busy', task: 'Ongoing', status: 'queued' }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(409)
    expect(manager.cancel('room', 'busy')).toBe(true)
    expect((await call('room/sub-bots/close', {}, 'loopback')).status).toBe(404)
    db.db.update(workers).set({ exitPending: true }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(409)
    db.db.update(workers).set({ exitPending: false }).run()
    const { id: messageId } = db.db.insert(messages).values({ projectId: 'room', text: 'Hello', role: 'user' })
      .returning({ id: messages.id }).get()
    db.db.insert(coordinatorTurns).values({ messageId, projectId: 'room', engine: 'mock', status: 'failed',
      exitPending: true }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(409)
    db.db.update(coordinatorTurns).set({ exitPending: false }).run()
    db.db.insert(routines).values({ id: 'routine', projectId: 'room', request_id: 'routine', kind: 'once',
      task: 'Reminder', timezone: 'UTC', status: 'active', createdAt: 1, baseline: 1, at: 2 }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(409)
    db.db.update(routines).set({ status: 'paused' }).run()
    db.db.insert(routineOccurrences).values({ projectId: 'room', routineId: 'routine', dueAt: 2, state: 'running' }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(409)
    db.db.update(routineOccurrences).set({ state: 'quiet' }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(200)
    expect((await call('parent/sub-bots', discussion)).status).toBe(409)
    expect(projectOverview(db.db).projects.map(p => p.id)).not.toContain('room')
    expect((await call('room/sub-bots/close', {})).status).toBe(200)
    db.db.insert(projects).values({ id: 'history', name: 'Old workflow', parentId: 'parent', subBotKind: 'workflow' }).run()
    expect((await call('history/messages', { requestId: 'x', text: 'Resume' })).status).toBe(403)
    expect((await call('history/workers', { requestId: 'x', task: 'Resume' })).status).toBe(403)
    expect(await (await call('history/snapshot')).json()).toMatchObject({ permissions: { reply: false } })
  } finally {
    await manager.close()
    db.close()
  }
})

test('authenticates MCP creation at use and runs discussion turns with their own engine and prompt', async () => {
  const db = openDatabase(':memory:')
  const changes = new Changes()
  const finish = Promise.withResolvers<void>()
  const input = Promise.withResolvers<{ engine: string; systemAppend?: string }>()
  const adapter = { engine: 'agy' as const, start: vi.fn(async (options: { systemAppend?: string }) => {
    input.resolve({ engine: 'agy', systemAppend: options.systemAppend })
    return { id: 'thread', turn: async (): Promise<TurnResult> => {
      await finish.promise
      return { status: 'completed', text: 'Hello' }
    }, interrupt: async () => {}, stop: async () => {} }
  }), resume: async () => { throw new Error('Unexpected resume') } }
  const registry = engineRegistry([adapter])
  const manager = new WorkerManager(db.db, registry, changes.publish)
  // The native adapter needs a mock MCP connection even when this test uses no tools.
  const grant = { connection: { url: new URL('http://localhost/mcp'), token: 'fixture' }, revoke() {} }
  const runner = new CoordinatorTurns(db.db, registry, changes.publish, {
    engine: 'mock', cwd: process.cwd(), grant: () => grant, approve: async () => 'deny',
  })
  const app = createApp(db.db, manager, changes, undefined, undefined, runner)
  const call = (path: string, data: object) => app.request('http://localhost/api/bots/' + path, {
    method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, body: JSON.stringify(data),
  }, { transport: 'socket' })
  try {
    db.db.insert(projects).values({ id: 'parent', name: 'Parent' }).run()
    const tool = subBotTool(db.db, changes, manager, runner)
    const context = { role: 'coordinator' as const, projectId: 'parent' }
    const create = { requestId: 'request', name: 'Task' }
    expect(() => tool.invoke({ ...create, task: 'Write' }, context, () => false)).toThrow()
    expect(() => tool.invoke(create, context, () => true)).toThrow()
    expect((await call('parent/sub-bots', { id: 'room', name: 'Discuss', kind: 'discussion', engine: 'agy' })).status).toBe(201)
    expect((await call('room/messages', { requestId: 'chat', text: 'Hello' })).status).toBe(201)
    expect(db.db.select().from(coordinatorTurns).get()).toMatchObject({ projectId: 'room', engine: 'agy' })
    expect(await input.promise).toMatchObject({ engine: 'agy', systemAppend: expect.stringContaining('discussion room') })
  } finally {
    finish.resolve()
    await runner.close()
    await manager.close()
    db.close()
  }
})

test('completed local coordinator tags are claimed once, even outside the current history page', async () => {
  const db = openDatabase(':memory:')
  const manager = new WorkerManager(db.db, engineRegistry([]), () => {})
  const app = createApp(db.db, manager, new Changes())
  const call = (path: string, data?: object, transport: 'socket' | 'loopback' = 'socket') =>
    app.request('http://localhost/api/bots' + path, {
      method: data ? 'POST' : 'GET', headers: { host: 'localhost', 'content-type': 'application/json' },
      ...(data && { body: JSON.stringify(data) }),
    }, { transport })
  try {
    db.db.insert(projects).values([
      { id: 'parent', name: 'Parent' }, { id: 'other', name: 'Other' },
      { id: 'closed', name: 'Closed', closed: true },
      { id: 'child', name: 'Child', parentId: 'parent', subBotKind: 'chat' },
      { id: 'system', name: 'Main', role: 'main' },
    ]).run()
    const tag = '<sub-bot name="Follow up">Task</sub-bot>'
    const insert = (text: string, role: 'user' | 'worker', projectId = 'parent') => db.db.insert(messages)
      .values({ projectId, text, role }).returning({ id: messages.id }).get().id
    const completedReply = (projectId: string) => {
      const messageId = insert('Open a bot', 'user', projectId)
      const replyId = insert(tag, 'worker', projectId)
      db.db.insert(coordinatorTurns).values({ projectId, messageId, replyId, engine: 'mock', status: 'completed' }).run()
      return { messageId, replyId }
    }
    const { messageId: submitted, replyId: reply } = completedReply('parent')
    const worker = insert(tag, 'worker')
    for (let i = 0; i < 102; i++) insert('Another message', 'user')
    const snapshot = await (await call('/parent/snapshot')).json()
    expect(snapshot.messages).not.toContainEqual(expect.objectContaining({ id: reply }))
    expect(snapshot.subBotReplies).toEqual([{ id: reply, text: tag, coordinatorMessageId: submitted }])
    expect(await (await call('')).json()).toContainEqual(expect.objectContaining({ id: 'parent', pendingSubBotReplies: true }))
    const remoteSnapshot = await call('/parent/snapshot', undefined, 'loopback')
    expect(remoteSnapshot.status).toBe(200)
    expect(await remoteSnapshot.json()).not.toHaveProperty('subBotReplies')
    const route = '/parent/sub-bot-replies/claim'
    expect((await call(route, { messageId: reply }, 'loopback')).status).toBe(404)
    for (const id of ['closed', 'child', 'system']) {
      const { replyId } = completedReply(id)
      expect((await call(`/${id}/sub-bot-replies/claim`, { messageId: replyId })).status, id).toBe(404)
    }
    expect(await (await call('/other/sub-bot-replies/claim', { messageId: reply })).json()).toEqual({ claimed: false })
    expect(await (await call(route, { messageId: worker })).json()).toEqual({ claimed: false })
    const responses = await Promise.all([call(route, { messageId: reply }), call(route, { messageId: reply })])
    expect(await Promise.all(responses.map(response => response.json())))
      .toEqual(expect.arrayContaining([{ claimed: false }, { claimed: true }]))
    expect(await (await call('/parent/snapshot')).json()).not.toHaveProperty('subBotReplies')
    const history = await (await call('/parent/snapshot?before=5', undefined, 'loopback')).json()
    expect(history.messages.find((row: { id: number }) => row.id === reply)).not.toHaveProperty('coordinatorMessageId')
  } finally { await manager.close(); db.close() }
})
