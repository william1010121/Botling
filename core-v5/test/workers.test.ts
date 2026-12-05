import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { messages, projects, workers } from '../src/db/schema.ts'
import type { EngineAdapter, EngineSession } from '../src/engines/adapter.ts'
import { engineRegistry } from '../src/engines/registry.ts'
import { WorkerManager } from '../src/workers/manager.ts'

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
  })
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
  })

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
  }]), () => { if (manager.halted) failed.resolve() }, { stopMs: 30 })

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
