import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { coordinatorTurns, messages, pluginWorkers, projects, workerMessages, workers } from '../src/db/schema.ts'
import type { EngineAdapter, EngineSession, SessionOptions, TurnResult } from '../src/engines/adapter.ts'
import { engineRegistry } from '../src/engines/registry.ts'
import { WorkerManager } from '../src/workers/manager.ts'
import { scopedDispatch } from '../src/workers/scoped.ts'

test('a queued worker starts only after the previous session stops', async () => {
  const exiting = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const secondReport = Promise.withResolvers<void>()
  const database = openDatabase(':memory:')
  database.db.insert(projects).values({ id: 'demo', name: 'Demo' }).run()
  let starts = 0
  const engine: EngineAdapter = {
    engine: 'mock',
    async start(): Promise<EngineSession> {
      const position = ++starts
      return {
        id: String(position),
        async turn() { return { status: 'completed', text: String(position) } },
        async interrupt() {},
        async stop() {
          if (position !== 1) return
          stopped.resolve()
          await exiting.promise
        },
      }
    },
    async resume() { throw new Error('Unexpected resume') },
  }
  const manager = new WorkerManager(database.db, engineRegistry([engine]), () => {
    if (database.db.select().from(messages).all().some(({ text }) => text === '2')) secondReport.resolve()
  }, { perProjectConcurrency: 1 })
  try {
    manager.dispatch('demo', 'a', 'first')
    manager.dispatch('demo', 'b', 'second')
    await stopped.promise
    expect(starts).toBe(1)
    expect(database.db.select().from(messages).all()).toEqual([])
    exiting.resolve()
    await secondReport.promise
    await manager.close()
    expect(database.db.select().from(messages).all().map((message) => message.text)).toEqual(['1', '2'])
  } finally {
    exiting.resolve()
    await manager.close()
    database.close()
  }
})

test('M20 keeps the next worker queued if stopping the previous session rejects', async () => {
  const database = openDatabase(':memory:')
  database.db.insert(projects).values({ id: 'demo', name: 'Demo' }).run()
  const stopping = Promise.withResolvers<void>()
  const exit = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  const start = vi.fn(async (): Promise<EngineSession> => ({
    id: 'session',
    async turn() { return { status: 'completed', text: 'discarded' } },
    async interrupt() {},
    async stop() {
      stopping.resolve()
      await exit.promise
    },
  }))
  const manager = new WorkerManager(database.db, engineRegistry([{
    engine: 'mock',
    start,
    async resume() { throw new Error('Unexpected resume') },
  }]), () => {
    if (database.db.select().from(workers).all().some((worker) => worker.status === 'failed')) failed.resolve()
  }, { perProjectConcurrency: 1 })

  try {
    manager.dispatch('demo', 'a', 'first')
    manager.dispatch('demo', 'b', 'second')
    await stopping.promise
    exit.reject(new Error('Could not confirm session exit'))
    await failed.promise
    // The completion callback has had a microtask turn to attempt scheduling.
    await setImmediate()
    expect(start).toHaveBeenCalledTimes(1)
    expect(database.db.select().from(workers).all()).toMatchObject([
      { requestId: 'a', status: 'failed' }, { requestId: 'b', status: 'queued' },
    ])
    expect(database.db.select().from(messages).all()).toEqual([])
  } finally {
    exit.resolve()
    await manager.close()
    database.close()
  }
})

test('a hanging adapter stop times out and retains the guard against replacement', async () => {
  const database = openDatabase(':memory:')
  database.db.insert(projects).values({ id: 'demo', name: 'Demo' }).run()
  const exit = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  const start = vi.fn(async (): Promise<EngineSession> => ({
    id: 'session',
    async turn() { return { status: 'completed', text: 'discarded' } },
    async interrupt() {},
    stop: () => exit.promise,
  }))
  const manager = new WorkerManager(database.db, engineRegistry([{
    engine: 'codex',
    start,
    async resume() { throw new Error('Unexpected resume') },
  }]), () => { if (manager.halted) failed.resolve() }, { stopMs: 30, perProjectConcurrency: 1 })

  try {
    manager.dispatch('demo', 'a', 'first', 'codex')
    manager.dispatch('demo', 'b', 'second', 'codex')
    await failed.promise
    expect(start).toHaveBeenCalledTimes(1)
    expect(database.db.select().from(workers).all()).toMatchObject([
      { status: 'failed', exitPending: true }, { status: 'queued' },
    ])
  } finally {
    exit.resolve()
    await manager.close()
    database.close()
  }
})

test('a project stalled on unconfirmed exit does not halt another project, including after recovery', async () => {
  const database = openDatabase(':memory:')
  database.db.insert(projects).values([{ id: 'demo', name: 'Demo' }, { id: 'other', name: 'Other' }]).run()
  const failed = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const starts: string[] = []
  const engine: EngineAdapter = {
    engine: 'codex',
    async start({ projectId }) {
      starts.push(projectId)
      return {
        id: projectId,
        async turn() { return { status: 'completed', text: projectId } },
        async interrupt() {},
        async stop() {
          if (projectId === 'demo') throw new Error('Unconfirmed exit')
        },
      }
    },
    async resume() { throw new Error('Unexpected resume') },
  }
  const registry = engineRegistry([engine])
  const manager = new WorkerManager(database.db, registry, () => {
    if (manager.isHalted('demo')) failed.resolve()
  }, { perProjectConcurrency: 1, defaultEngine: 'codex' })
  const recovered = new WorkerManager(database.db, registry, () => {
    if (database.db.select().from(messages).all().some(({ text }) => text === 'other')) finished.resolve()
  }, { defaultEngine: 'codex' })
  try {
    manager.dispatch('demo', 'first', 'First')
    manager.dispatch('demo', 'next', 'Still queued')
    await failed.promise
    await manager.close()
    recovered.recover()
    recovered.dispatch('other', 'first', 'Unrelated')
    await finished.promise
    expect(starts).toEqual(['demo', 'other'])
    expect(recovered.isHalted('demo')).toBe(true)
    expect(recovered.isHalted('other')).toBe(false)
    expect(recovered.list('demo')).toEqual([
      expect.objectContaining({ status: 'queued' }),
      expect.objectContaining({ status: 'failed', exitPending: true }),
    ])
  } finally {
    await Promise.all([manager.close(), recovered.close()])
    database.close()
  }
})

test.each([
  ['completed', 'completed', 'First report\n\nFollow-up report'],
  ['failed result', 'failed', 'First report'],
  ['rejected turn', 'failed', 'First report'],
  ['cancelled', 'interrupted', 'First report'],
] as const)('preserves the first report when a follow-up is %s', async (outcome, status, text) => {
  const database = openDatabase(':memory:')
  const { db } = database
  db.insert(projects).values({ id: 'demo', name: 'Demo' }).run()
  const first = Promise.withResolvers<TurnResult>()
  const firstStarted = Promise.withResolvers<void>()
  const following = Promise.withResolvers<string>()
  const followUp = Promise.withResolvers<TurnResult>()
  const settled = Promise.withResolvers<void>()
  const wakeOwner = vi.fn()
  const manager = new WorkerManager(db, engineRegistry([{
    engine: 'mock',
    async start() {
      return {
        id: 'session', async stop() {}, async interrupt() {},
        async turn(prompt) {
          if (prompt === 'Initial task') {
            firstStarted.resolve()
            return first.promise
          }
          following.resolve(prompt)
          return followUp.promise
        },
      }
    },
    async resume() { throw new Error('Unexpected resume') },
  }]), () => {
    if (db.select().from(workers).get()?.status === status) settled.resolve()
  }, { ownerEngine: 'mock', wakeOwner })
  try {
    const worker = manager.dispatch('demo', 'request', 'Initial task')!.worker
    await firstStarted.promise
    expect(manager.sendMessage('demo', worker.id, 'Steer the next turn')).toBe(true)
    first.resolve({ status: 'completed', text: 'First report' })
    expect(await following.promise).toContain('Steer the next turn')
    if (outcome === 'cancelled') expect(manager.cancel('demo', worker.id)).toBe(true)
    else if (outcome === 'rejected turn') followUp.reject(new Error('Adapter disconnected'))
    else if (outcome === 'failed result') followUp.resolve({ status: 'failed' })
    else followUp.resolve({ status: 'completed', text: 'Follow-up report' })
    await settled.promise

    const reports = db.select().from(messages).all()
    expect(reports).toMatchObject([{ workerId: worker.id, role: 'worker', text }])
    expect(db.select().from(coordinatorTurns).all()).toMatchObject([{ messageId: reports[0].id, status: 'queued' }])
    expect(wakeOwner).toHaveBeenCalledExactlyOnceWith('demo')
    expect(db.select().from(workerMessages).get()?.deliveredAt !== null).toBe(outcome === 'completed')
  } finally {
    first.resolve({ status: 'failed' })
    followUp.resolve({ status: 'interrupted' })
    await manager.close()
    database.close()
  }
})

test('a non-surface plugin worker requests approval even in a full-access project', async () => {
  const database = openDatabase(':memory:')
  const { db } = database
  db.insert(projects).values({ id: 'demo', name: 'Demo', permissionMode: 'full' }).run()
  const finished = Promise.withResolvers<void>()
  const start = vi.fn(async (_options: SessionOptions): Promise<EngineSession> => ({
    id: 'session', async turn() { return { status: 'completed', text: 'Plugin report' } },
    async stop() {}, async interrupt() {},
  }))
  const manager = new WorkerManager(db, engineRegistry([{
    engine: 'mock', start, async resume() { throw new Error('Unexpected resume') },
  }]), (_projectId, pluginId) => {
    if (pluginId === 'fixture' && db.select().from(pluginWorkers).get()?.report) finished.resolve()
  })
  manager.setPluginAuthority(() => true)
  try {
    const input = { requestId: 'plugin', task: 'Plugin task' }
    const scoped = db.transaction((tx) => scopedDispatch(tx, {
      projectId: 'demo', pluginId: 'fixture', revision: '1.0.0', epoch: 'grant', executionScope: 'round-a',
    }, input, 'mock'))
    expect(scoped?.status).toBe('queued')
    manager.kick()
    await finished.promise
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: 'demo', role: 'worker', permissionMode: 'ask',
    }))
    manager.dispatch('demo', 'direct', 'Ordinary task')
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({
      projectId: 'demo', role: 'worker', permissionMode: 'full',
    }))
  } finally {
    await manager.close()
    database.close()
  }
})

test('a worker can notify its coordinator up to eight times per run', async () => {
  const database = openDatabase(':memory:')
  const { db } = database
  db.insert(projects).values({ id: 'demo', name: 'Demo' }).run()
  const held = Promise.withResolvers<TurnResult>()
  const wakeOwner = vi.fn()
  const manager = new WorkerManager(db, engineRegistry([{
    engine: 'mock',
    async start() {
      return { id: 'session', turn: () => held.promise, async stop() {}, async interrupt() {} }
    },
    async resume() { throw new Error('Unexpected resume') },
  }]), () => {}, { ownerEngine: 'mock', wakeOwner })
  try {
    const { id } = manager.dispatch('demo', 'notify', 'Notify coordinator')!.worker
    for (let index = 0; index < 8; index++) {
      expect(manager.notifyOwner('demo', id, index % 2 ? 'question' : 'report', 'Note ' + index)).toBe(true)
    }
    expect(manager.notifyOwner('demo', id, 'report', 'Over limit')).toBe(false)
    expect(db.select().from(workerMessages).all().map(({ text }) => text))
      .toEqual(Array.from({ length: 8 }, (_value, index) => 'Note ' + index))
    expect(db.select().from(coordinatorTurns).all()).toHaveLength(8)
    expect(wakeOwner).toHaveBeenCalledTimes(8)
  } finally {
    held.resolve({ status: 'interrupted' })
    await manager.close()
    database.close()
  }
})
