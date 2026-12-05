import { expect, test } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { messages, projects } from '../src/db/schema.ts'
import type { EngineAdapter, EngineSession } from '../src/engines/adapter.ts'
import { WorkerManager } from '../src/workers/manager.ts'

test('a queued worker starts only after the previous session stops', async () => {
  const exiting = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const secondStarted = Promise.withResolvers<void>()
  const database = openDatabase(':memory:')
  database.db.insert(projects).values({ id: 'demo', name: 'Demo' }).run()
  let starts = 0
  const engine: EngineAdapter = {
    engine: 'mock',
    async start(): Promise<EngineSession> {
      const position = ++starts
      if (position === 2) secondStarted.resolve()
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
  const manager = new WorkerManager(database.db, engine, () => {})
  try {
    manager.dispatch('demo', 'a', 'first')
    manager.dispatch('demo', 'b', 'second')
    await stopped.promise
    expect(starts).toBe(1)
    expect(database.db.select().from(messages).all()).toEqual([])
    exiting.resolve()
    await secondStarted.promise
    await manager.close()
    expect(database.db.select().from(messages).all().map((message) => message.text)).toEqual(['1', '2'])
  } finally {
    exiting.resolve()
    await manager.close()
    database.close()
  }
})
