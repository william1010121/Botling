import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../db/init.ts'
import { messages, workers } from '../db/schema.ts'
import type { EngineAdapter, EngineSession, TurnResult } from '../engines/adapter.ts'

type Worker = typeof workers.$inferSelect

export class WorkerManager {
  readonly #db: Database
  readonly #engine: EngineAdapter
  readonly #changed: (projectId: string) => void
  readonly #shutdown = new AbortController()
  #job?: Promise<void>
  #halted = false

  constructor(db: Database, engine: EngineAdapter, changed: (projectId: string) => void) {
    this.#db = db
    this.#engine = engine
    this.#changed = changed
  }

  dispatch(projectId: string, requestId: string, task: string) {
    const result = this.#db.transaction((tx) => {
      const prior = tx.select().from(workers).where(and(eq(workers.projectId, projectId),
        eq(workers.requestId, requestId))).get()
      if (prior) return prior.task === task ? { worker: prior, created: false } : undefined
      const worker = tx.insert(workers).values({
        id: randomUUID(), projectId, requestId, task, status: 'queued',
      }).returning().get()
      return { worker, created: true }
    }, { behavior: 'immediate' })
    if (result?.created) this.#changed(projectId)
    this.#schedule()
    return result
  }

  recover() {
    // An interrupted daemon cannot know whether an external turn performed a side effect.
    this.#db.update(workers).set({ status: 'failed' }).where(eq(workers.status, 'running')).run()
    this.#schedule()
  }

  async close() {
    this.#shutdown.abort()
    await this.#job
  }

  #schedule() {
    if (this.#job || this.#shutdown.signal.aborted || this.#halted) return
    const worker = this.#db.update(workers).set({ status: 'running' }).where(and(
      eq(workers.status, 'queued'),
      eq(workers.id, this.#db.select({ id: workers.id }).from(workers)
        .where(eq(workers.status, 'queued')).orderBy(sql`rowid`).limit(1)),
    )).returning().get()
    if (!worker) return
    this.#changed(worker.projectId)
    this.#job = this.#run(worker).then(() => {
      this.#job = undefined
      this.#schedule()
    }).catch(() => {
      this.#halted = true
    })
  }

  async #run(worker: Worker) {
    let session: EngineSession | undefined
    let result: TurnResult = { status: 'failed' }
    try {
      session = await this.#engine.start({ projectId: worker.projectId, role: 'worker' })
      this.#db.update(workers).set({ sessionId: session.id }).where(eq(workers.id, worker.id)).run()
      result = await session.turn(worker.task, this.#shutdown.signal, () => {})
    } catch {
      result = { status: 'failed' }
    }
    try {
      await session?.stop()
    } catch {
      this.#halted = true
      result = { status: 'failed' }
    }

    this.#db.transaction((tx) => {
      const settled = tx.update(workers).set({ status: result.status })
        .where(and(eq(workers.id, worker.id), eq(workers.status, 'running'))).run()
      if (settled.changes && result.status === 'completed') {
        tx.insert(messages).values({ projectId: worker.projectId, role: 'worker',
          text: result.text, workerId: worker.id }).run()
      }
    }, { behavior: 'immediate' })
    this.#changed(worker.projectId)
  }
}
