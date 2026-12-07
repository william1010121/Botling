import { expect, test } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { messages, pluginWorkers, projects, workers } from '../src/db/schema.ts'
import { engineRegistry } from '../src/engines/registry.ts'
import { createApp } from '../src/http/app.ts'
import { Changes } from '../src/http/events.ts'
import { WorkerManager } from '../src/workers/manager.ts'

test('moves only selected public workers atomically, routes a running report and returns workers on close', async () => {
  const db = openDatabase(':memory:')
  const changes = new Changes()
  const report = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const began = Promise.withResolvers<void>()
  const started: string[] = []
  const manager = new WorkerManager(db.db, engineRegistry([{
    engine: 'mock',
    async start({ projectId }) {
      started.push(projectId)
      return {
        id: 'worker-session',
        async turn() {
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
    if (id === 'child' && db.db.select().from(messages).get()) report.resolve()
  }, { maxConcurrency: 1 })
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
    const create = { id: 'child', name: 'Review', kind: 'chat', workerIds: [first, second] }
    expect((await call('/parent/sub-bots', create, 'loopback')).status).toBe(404)
    expect((await call('/parent/sub-bots', { ...create, workerIds: [first, foreign] })).status).toBe(409)
    expect((await call('/parent/sub-bots', { ...create, workerIds: [first, scoped] })).status).toBe(409)
    expect(manager.list('parent').map(({ id }) => id)).toEqual([second, first])
    expect((await call('/parent/sub-bots', create)).status).toBe(201)
    expect((await call('/parent/sub-bots', create)).status).toBe(200)
    expect((await call('/parent/sub-bots', { ...create, task: 'Different task' })).status).toBe(409)
    expect((await call('/parent/sub-bots', { ...create, id: 'duplicate' })).status).toBe(409)
    expect((await call('/child/sub-bots', { id: 'nested', name: 'Nested', kind: 'discussion' })).status).toBe(403)
    expect((await (await call('/child/snapshot')).json())).toMatchObject({
      project: { parentId: 'parent' }, workers: [{ id: first }, { id: second }],
    })
    expect(manager.list('parent')).toEqual([])
    expect(manager.cancel('parent', first)).toBe(false)
    expect(manager.sendMessage('parent', first, 'Former owner')).toBe(false)
    expect(manager.live('child').map(row => row.workerId)).toEqual([first])
    release.resolve()
    await report.promise
    expect(db.db.select().from(messages).get()).toMatchObject({ projectId: 'child', workerId: first })
    expect(started[0]).toBe('parent')
    expect((await call('/parent/sub-bots/close', {})).status).toBe(400)
    expect(await (await call('/child/sub-bots/close', {})).json()).toMatchObject({
      closed: true, parentBotId: 'parent', returned: 2,
    })
    expect((await call('/child/snapshot')).status).toBe(404)
    expect((await (await call('')).json()).map(({ id }: { id: string }) => id)).not.toContain('child')
    expect(db.db.select().from(workers).all().filter(row => row.projectId === 'parent')
      .map(row => row.ownerProjectId)).toEqual([null, null, null])
    expect(db.db.select().from(messages).get()).toMatchObject({ projectId: 'child' })
  } finally {
    release.resolve()
    await manager.close()
    db.close()
  }
})

test('archives a discussion only after its own worker is idle and protects workflow history', async () => {
  const db = openDatabase(':memory:')
  const manager = new WorkerManager(db.db, engineRegistry([]), () => {}, { maxConcurrency: 0 })
  const app = createApp(db.db, manager, new Changes())
  const call = (path: string, data?: object) => app.request('http://localhost/api/bots/' + path, {
    method: data ? 'POST' : 'GET', headers: { host: 'localhost', 'content-type': 'application/json' },
    ...(data && { body: JSON.stringify(data) }),
  }, { transport: 'socket' })
  try {
    db.db.insert(projects).values({ id: 'parent', name: 'Parent' }).run()
    const discussion = { id: 'room', name: 'Discuss', kind: 'discussion' }
    expect((await call('parent/sub-bots', { ...discussion, task: 'invalid' })).status).toBe(400)
    expect((await call('parent/sub-bots', discussion)).status).toBe(201)
    expect((await call('parent/sub-bots', { ...discussion, id: 'room2' })).status).toBe(201)
    expect(await (await call('room2/snapshot')).json()).toMatchObject({
      project: { parentId: 'parent', name: 'Discuss 2', subBotKind: 'discussion' }, messages: [],
    })
    db.db.insert(workers).values({ id: 'busy', projectId: 'room', requestId: 'busy', task: 'Ongoing', status: 'queued' }).run()
    expect((await call('room/sub-bots/close', {})).status).toBe(409)
    expect(manager.cancel('room', 'busy')).toBe(true)
    expect((await call('room/sub-bots/close', {})).status).toBe(200)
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
