import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../db/init.ts'
import { approvals, messages, workerCheckpoints, workers } from '../db/schema.ts'
import type { Engine, EngineAdapter, EngineSession, SessionOptions, TurnResult } from '../engines/adapter.ts'
import { ExitUnconfirmed, within } from '../engines/process.ts'
import { ENGINE_CAPABILITIES } from '../engines/registry.ts'
import type { BotlingMcp } from '../mcp/server.ts'

type Worker = typeof workers.$inferSelect
type Options = { mcp?: BotlingMcp; cwd?: string; defaultEngine?: Engine; stopMs?: number }
type Decision = 'allow' | 'deny'
const interrupted = { status: 'interrupted' } as const

export class WorkerManager {
  readonly #db: Database
  readonly #engines: ReadonlyMap<Engine, EngineAdapter>
  readonly #changed: (projectId: string) => void
  readonly #shutdown = new AbortController()
  readonly #options: Options
  readonly #approvals = new Map<string, (decision: Decision) => void>()
  #job?: Promise<void>
  #halted = false

  constructor(db: Database, engines: ReadonlyMap<Engine, EngineAdapter>, changed: (projectId: string) => void,
    options: Options = {}) {
    this.#db = db
    this.#engines = engines
    this.#changed = changed
    this.#options = options
  }

  get halted() { return this.#halted }

  dispatch(projectId: string, requestId: string, task: string, engine = this.#options.defaultEngine ?? 'mock') {
    if (!this.#engines.has(engine)) return undefined
    const result = this.#db.transaction((tx) => {
      const prior = tx.select().from(workers).where(and(eq(workers.projectId, projectId),
        eq(workers.requestId, requestId))).get()
      if (prior) return prior.task === task && prior.engine === engine ? { worker: prior, created: false } : undefined
      const worker = tx.insert(workers).values({
        id: randomUUID(), projectId, requestId, task, engine, status: 'queued',
      }).returning().get()
      return { worker, created: true }
    }, { behavior: 'immediate' })
    if (result?.created) this.#changed(projectId)
    this.#schedule()
    return result
  }

  #running(projectId: string, workerId: string) {
    return and(eq(workers.id, workerId), eq(workers.projectId, projectId), eq(workers.status, 'running'))
  }

  checkpoint(projectId: string, workerId: string, requestId: string, text: string) {
    return this.#db.transaction((tx) => {
      if (!tx.select({ id: workers.id }).from(workers).where(this.#running(projectId, workerId)).get()) return false
      const input = { workerId, requestId, text }
      const saved = tx.insert(workerCheckpoints).values(input).onConflictDoNothing().run()
      if (saved.changes) return true
      return tx.select().from(workerCheckpoints).where(and(eq(workerCheckpoints.workerId, workerId),
        eq(workerCheckpoints.requestId, requestId))).get()?.text === text
    }, { behavior: 'immediate' })
  }

  recover() {
    this.#db.update(approvals).set({ response: 'deny', version: 2, resolvedBy: 'engine' })
      .where(and(eq(approvals.engineOwned, true), isNull(approvals.response))).run()
    this.#halted = !!this.#db.select({ id: workers.id }).from(workers).where(eq(workers.exitPending, true)).get()
    this.#db.update(workers).set({ status: 'failed' }).where(eq(workers.status, 'running')).run()
    this.#schedule()
  }

  async close() {
    this.#shutdown.abort()
    await this.#job
  }

  resolveApproval(id: string, decision: Decision) {
    this.#approvals.get(id)?.(decision)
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
      this.#changed(worker.projectId)
    })
  }

  async approve(projectId: string, { signal, prompt }: Parameters<NonNullable<SessionOptions['approve']>>[0]) {
    if (signal.aborted || this.#shutdown.signal.aborted) return 'deny'
    const id = randomUUID()
    const choice = Promise.withResolvers<Decision>()
    const reject = addAbortListener(AbortSignal.any([signal, this.#shutdown.signal]), () => choice.resolve('deny'))
    this.#db.insert(approvals).values({ id, projectId, kind: 'approve', prompt, version: 1, engineOwned: true }).run()
    this.#approvals.set(id, choice.resolve)
    this.#changed(projectId)
    try {
      return await within(choice.promise, 55_000).catch(() => 'deny' as const)
    } finally {
      reject[Symbol.dispose]()
      this.#approvals.delete(id)
      this.#db.update(approvals).set({ response: 'deny', version: 2, resolvedBy: 'engine' })
        .where(and(eq(approvals.id, id), isNull(approvals.response))).run()
      this.#changed(projectId)
    }
  }

  async #run(worker: Worker) {
    const signal = this.#shutdown.signal
    const running = this.#running(worker.projectId, worker.id)
    const context = { projectId: worker.projectId, role: 'worker', workerId: worker.id } as const
    const caps = Object.hasOwn(ENGINE_CAPABILITIES, worker.engine) ? ENGINE_CAPABILITIES[worker.engine] : undefined
    const shutdown = Promise.withResolvers<TurnResult>()
    const off = addAbortListener(signal, () => shutdown.resolve(interrupted))
    let grant: ReturnType<BotlingMcp['issue']> | undefined
    let session: EngineSession | undefined
    let safeToReplace = true
    let result: TurnResult = { status: 'failed' }
    try {
      const adapter = this.#engines.get(worker.engine)
      if (!adapter || !caps) throw new Error('Engine unavailable')
      if (caps.toolTransport && this.#options.mcp) {
        grant = this.#options.mcp.issue(context, () =>
          !signal.aborted && !!this.#db.select({ id: workers.id }).from(workers).where(running).get())
      }
      if (caps.toolTransport) this.#db.update(workers).set({ exitPending: true }).where(running).run()
      session = await adapter.start({ ...context, cwd: this.#options.cwd, mcp: grant?.connection,
        approve: (input) => this.approve(worker.projectId, input) })
      this.#db.update(workers).set({ sessionId: session.id }).where(running).run()
      result = signal.aborted ? interrupted :
        await Promise.race([session.turn(worker.task, signal, () => {}), shutdown.promise])
    } catch (error) {
      safeToReplace = !(error instanceof ExitUnconfirmed)
    } finally {
      off[Symbol.dispose]()
      grant?.revoke()
    }
    try {
      if (session) await within(session.stop(), this.#options.stopMs ?? 6_000, new ExitUnconfirmed())
    } catch {
      safeToReplace = false
    }
    if (!safeToReplace) {
      this.#halted = true
      result = { status: 'failed' }
    }

    this.#db.transaction((tx) => {
      const settled = tx.update(workers).set({ status: result.status, exitPending: !safeToReplace })
        .where(running).run()
      if (settled.changes && result.status === 'completed') {
        tx.insert(messages).values({ projectId: worker.projectId, role: 'worker',
          text: result.text, workerId: worker.id }).run()
      }
    }, { behavior: 'immediate' })
    this.#changed(worker.projectId)
  }
}
