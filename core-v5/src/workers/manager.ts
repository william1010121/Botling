import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../db/init.ts'
import { approvals, messages, workerCheckpoints, workers, pluginWorkers } from '../db/schema.ts'
import type {
  Engine, EngineAdapter, EngineChoice, EngineModel, EngineSession, SessionOptions, TurnResult,
} from '../engines/adapter.ts'
import { ExitUnconfirmed, within } from '../engines/process.ts'
import { ENGINE_CAPABILITIES } from '../engines/registry.ts'
import type { Tool } from '../mcp/tools.ts'
import { surfaceWorkerScope } from '../surfaces/registry.ts'
import type { BotlingMcp } from '../mcp/server.ts'
import type { Owner } from './scoped.ts'

type Worker = typeof workers.$inferSelect
type Options = {
  mcp?: BotlingMcp; cwd?: string; defaultEngine?: Engine; stopMs?: number
  surfaceAdapter?: EngineAdapter
  surfaceChanged?: (projectId: string) => void
  surface?: (owner: Owner) =>
    { cwd: string; engine: Engine; tools: () => ReadonlyMap<string, Tool>; prompt?: string } | undefined
}
type Decision = 'allow' | 'deny'
const interrupted = { status: 'interrupted' } as const

export class WorkerManager {
  readonly #db: Database
  readonly #engines: ReadonlyMap<Engine, EngineAdapter>
  readonly #changed: (projectId: string, pluginId?: string) => void
  readonly #shutdown = new AbortController()
  readonly #options: Options
  readonly #approvals = new Map<string, (decision: Decision) => void>()
  readonly #discovery = new Map<Engine, Promise<EngineModel[]>>()
  #job?: Promise<void>
  #halted = false
  #authority: (owner: Owner) => boolean = () => false
  #active?: { owner?: Owner; controller: AbortController }

  constructor(db: Database, engines: ReadonlyMap<Engine, EngineAdapter>,
    changed: (projectId: string, pluginId?: string) => void,
    options: Options = {}) {
    this.#db = db
    this.#engines = engines
    this.#changed = changed
    this.#options = options
  }

  get halted() { return this.#halted }

  engineFor(engine = this.#options.defaultEngine ?? 'mock') {
    return this.#engines.has(engine) ? engine : undefined
  }

  models(engine: Engine) {
    const current = this.#discovery.get(engine)
    if (current) return current
    const request = this.#engines.get(engine)?.models?.(this.#options.cwd)
    if (!request) return Promise.resolve([])
    const pending = request.finally(() => this.#discovery.delete(engine))
    this.#discovery.set(engine, pending)
    return pending
  }

  setPluginAuthority(authority: (owner: Owner) => boolean) {
    this.#authority = authority
  }

  refreshPluginAuthority() {
    const job = this.#active
    if (job?.owner && !this.#authority(job.owner)) job.controller.abort()
  }

  cancelScoped(id: string) {
    if (this.#active?.owner?.workerId === id) this.#active.controller.abort()
  }

  kick() { this.#schedule() }

  dispatch(projectId: string, requestId: string, task: string, engine = this.#options.defaultEngine ?? 'mock',
    { model = null, effort = null }: EngineChoice = {}) {
    if (!this.#engines.has(engine)) return undefined
    const result = this.#db.transaction((tx) => {
      const prior = tx.select().from(workers).where(and(eq(workers.projectId, projectId),
        eq(workers.requestId, requestId))).get()
      if (prior) {
        const sameChoice = prior.engine === engine && prior.model === model && prior.effort === effort
        return prior.task === task && sameChoice ? { worker: prior, created: false } : undefined
      }
      const worker = tx.insert(workers).values({
        id: randomUUID(), projectId, requestId, task, engine, model, effort, status: 'queued',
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

  #notify(projectId: string, owner?: Owner) {
    if (owner?.executionScope === surfaceWorkerScope) this.#options.surfaceChanged?.(projectId)
    else this.#changed(projectId, owner?.pluginId)
  }

  #schedule() {
    if (this.#job || this.#shutdown.signal.aborted || this.#halted) return
    while (true) {
      const next = this.#db.select({ worker: workers, owner: pluginWorkers }).from(workers)
        .leftJoin(pluginWorkers, eq(pluginWorkers.workerId, workers.id))
        .where(and(eq(workers.status, 'queued'), this.#options.surfaceAdapter ? undefined :
          sql`${pluginWorkers.executionScope} IS NOT ${surfaceWorkerScope}`)).orderBy(sql`workers.rowid`).get()
      if (!next) return
      const { worker, owner } = next
      const permitted = !owner || this.#authority(owner)
      const claimed = this.#db.update(workers).set({ status: permitted ? 'running' : 'interrupted' })
        .where(and(eq(workers.id, worker.id), eq(workers.status, 'queued'))).run()
      if (!claimed.changes) continue
      this.#notify(worker.projectId, owner ?? undefined)
      if (!permitted) continue
      const controller = new AbortController()
      this.#active = { controller, owner: owner ?? undefined }
      const signal = AbortSignal.any([controller.signal, this.#shutdown.signal])
      this.#job = this.#run(worker, signal, owner ?? undefined).then(() => {
        this.#job = undefined
        this.#active = undefined
        this.#schedule()
      }).catch(() => {
        this.#active = undefined
        this.#halted = true
        this.#notify(worker.projectId, owner ?? undefined)
      })
      return
    }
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

  async #run(worker: Worker, signal: AbortSignal, owner?: Owner) {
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
      const isSurface = owner?.executionScope === surfaceWorkerScope
      const adapter = isSurface ? this.#options.surfaceAdapter : this.#engines.get(worker.engine)
      if (!adapter || !caps) throw new Error('Engine unavailable')
      const binding = isSurface ? this.#options.surface?.(owner) : undefined
      if (isSurface && (!binding || binding.engine !== worker.engine || !caps.toolTransport || !this.#options.mcp)) {
        throw new Error('Surface execution unavailable')
      }
      if (caps.toolTransport && this.#options.mcp) {
        grant = this.#options.mcp.issue(context, () =>
          !signal.aborted && (!owner || this.#authority(owner)) &&
          !!this.#db.select({ id: workers.id }).from(workers).where(running).get(), binding?.tools)
      }
      if (caps.toolTransport) this.#db.update(workers).set({ exitPending: true }).where(running).run()
      session = await adapter.start({ ...context, model: worker.model ?? undefined, effort: worker.effort ?? undefined,
        cwd: binding?.cwd ?? this.#options.cwd, mcp: grant?.connection,
        approve: (input) => binding ? Promise.resolve('deny') : this.approve(worker.projectId, {
          ...input, signal: AbortSignal.any([signal, input.signal]),
        }),
      })
      this.#db.update(workers).set({ sessionId: session.id }).where(running).run()
      result = signal.aborted ? interrupted :
        await Promise.race([session.turn(binding?.prompt ?? worker.task, signal, () => {}), shutdown.promise])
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
    } else if (signal.aborted) result = interrupted

    this.#db.transaction((tx) => {
      const settled = tx.update(workers).set({ status: result.status, exitPending: !safeToReplace })
        .where(running).run()
      if (settled.changes && result.status === 'completed') {
        if (owner) tx.update(pluginWorkers).set({ report: result.text.slice(0, 8192) })
          .where(eq(pluginWorkers.workerId, worker.id)).run()
        else tx.insert(messages).values({ projectId: worker.projectId, role: 'worker',
          text: result.text, workerId: worker.id }).run()
      }
    }, { behavior: 'immediate' })
    this.#notify(worker.projectId, owner ?? undefined)
  }
}
