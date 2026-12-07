import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { and, eq, isNull, notInArray, or, sql } from 'drizzle-orm'
import type { Database, Transaction } from '../db/init.ts'
import { approvals, coordinatorTurns, messages, projects, workerMessages, workerCheckpoints, workers,
  pluginWorkers } from '../db/schema.ts'
import { executionSettings } from '../db/project-settings.ts'
import type {
  Engine, EngineAdapter, EngineChoice, EngineEvent, EngineModel, EngineSession, SessionOptions, TurnResult,
} from '../engines/adapter.ts'
import { ExitUnconfirmed, within } from '../engines/process.ts'
import { ENGINE_CAPABILITIES } from '../engines/registry.ts'
import type { TurnHooks } from '../host/hooks.ts'
import type { Tool } from '../mcp/tools.ts'
import { surfaceWorkerScope } from '../surfaces/registry.ts'
import type { BotlingMcp } from '../mcp/server.ts'
import type { Owner } from './scoped.ts'

type Worker = typeof workers.$inferSelect
type Options = {
  mcp?: BotlingMcp; cwd?: string; defaultEngine?: Engine; stopMs?: number
  hooks?: () => TurnHooks
  maxConcurrency?: number
  perProjectConcurrency?: number
  ownerEngine?: Engine
  wakeOwner?: (projectId: string) => void
  surfaceAdapter?: EngineAdapter
  surfaceChanged?: (projectId: string) => void
  surface?: (owner: Owner) =>
    { cwd: string; engine: Engine; tools: () => ReadonlyMap<string, Tool>; prompt?: string } | undefined
}
type Active = {
  projectId: string; controller: AbortController; owner?: Owner; job?: Promise<void>
  accepting: boolean; notesSent: number; liveTool?: string; liveText?: string
}
type Decision = 'allow' | 'deny'
const interrupted = { status: 'interrupted' } as const
const workerMessageLimit = 8

export class WorkerManager {
  readonly #db: Database
  readonly #engines: ReadonlyMap<Engine, EngineAdapter>
  readonly #changed: (projectId: string, pluginId?: string) => void
  readonly #shutdown = new AbortController()
  readonly #options: Options
  readonly #approvals = new Map<string, (decision: Decision) => void>()
  readonly #discovery = new Map<Engine, Promise<EngineModel[]>>()
  readonly #active = new Map<string, Active>()
  readonly #haltedProjects = new Set<string>()
  #authority: (owner: Owner) => boolean = () => false

  constructor(db: Database, engines: ReadonlyMap<Engine, EngineAdapter>,
    changed: (projectId: string, pluginId?: string) => void,
    options: Options = {}) {
    this.#db = db
    this.#engines = engines
    this.#changed = changed
    this.#options = options
  }

  get cwd() { return this.#options.cwd }
  get halted() { return this.#haltedProjects.size > 0 }
  isHalted(projectId: string) { return this.#haltedProjects.has(projectId) }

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
    for (const job of this.#active.values()) {
      if (job.owner && !this.#authority(job.owner)) job.controller.abort()
    }
  }

  cancelScoped(id: string) {
    const active = this.#active.get(id)
    if (active?.owner) active.controller.abort()
  }

  kick() { this.#schedule() }

  dispatch(projectId: string, requestId: string, task: string, requestedEngine?: Engine,
    choice: EngineChoice = {}) {
    const requested = JSON.stringify([requestedEngine ?? null, choice.model ?? null, choice.effort ?? null])
    const result = this.#db.transaction((tx) => {
      const project = tx.select().from(projects).where(eq(projects.id, projectId)).get()
      if (!project || project.closed || project.subBotKind === 'workflow') return
      const preferred = project.defaultWorkerEngine ?? this.#options.defaultEngine ?? 'mock'
      const engine = requestedEngine ?? preferred
      const model = choice.model ?? (engine === preferred ? project.defaultWorkerModel : null)
      const effort = choice.effort ?? (engine === preferred ? project.defaultWorkerEffort : null)
      const prior = tx.select().from(workers).where(and(eq(workers.projectId, projectId),
        eq(workers.requestId, requestId))).get()
      if (prior) {
        const sameChoice = prior.requestedChoice === null
          ? prior.engine === engine && prior.model === model && prior.effort === effort
          : prior.requestedChoice === requested
        return prior.task === task && sameChoice ? { worker: prior, created: false } : undefined
      }
      if (!this.#engines.has(engine) || (engine === 'mock' && (model || effort)) ||
        (engine !== 'claude' && effort === 'max')) return
      const worker = tx.insert(workers).values({
        id: randomUUID(), projectId, requestId, task, engine, model, effort,
        requestedChoice: requested, status: 'queued',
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

  #publicWorker(projectId: string, id?: string) {
    return and(eq(sql`coalesce(${workers.ownerProjectId}, ${workers.projectId})`, projectId),
      id === undefined ? undefined : eq(workers.id, id),
      sql`NOT EXISTS (SELECT 1 FROM ${pluginWorkers} WHERE ${pluginWorkers.workerId} = ${workers.id})`)
  }

  live(projectId: string) {
    return [...this.#active].flatMap(([workerId, active]) =>
      !active.owner && this.#reportOwner(workerId, active.projectId) === projectId
        ? [{ workerId, tool: active.liveTool, text: active.liveText, cancelling: active.controller.signal.aborted }]
        : [])
  }

  #reportOwner(workerId: string, projectId: string) {
    return this.#db.select({ owner: workers.ownerProjectId }).from(workers)
      .where(eq(workers.id, workerId)).get()?.owner ?? projectId
  }

  list(projectId: string) {
    const rows = this.#db.select().from(workers).where(this.#publicWorker(projectId))
      .orderBy(sql`CASE WHEN status IN ('queued', 'running') THEN 0 ELSE 1 END`, sql`workers.rowid DESC`)
      .limit(50).all()
    return rows.map(({ id, task, status, engine, model, effort, exitPending }) => {
      const lastCheckpoint = this.#db.select({ text: workerCheckpoints.text }).from(workerCheckpoints)
        .where(eq(workerCheckpoints.workerId, id)).orderBy(sql`worker_checkpoints.rowid DESC`).get()?.text
      return { id, task: task.slice(0, 512), status, engine, model, effort, exitPending,
        liveTool: this.#active.get(id)?.liveTool, lastCheckpoint: lastCheckpoint?.slice(0, 512) }
    })
  }

  cancel(projectId: string, id: string) {
    const scope = this.#publicWorker(projectId, id)
    const row = this.#db.select({ status: workers.status }).from(workers).where(scope).get()
    if (!row) return false
    if (row.status === 'running') {
      const active = this.#active.get(id)
      if (!active) return false
      active.controller.abort()
    } else if (row.status === 'queued') {
      this.#db.update(workers).set({ status: 'interrupted' }).where(scope).run()
    } else return row.status === 'interrupted'
    this.#changed(projectId)
    this.#schedule()
    return true
  }

  sendMessage(projectId: string, workerId: string, text: string) {
    const row = this.#db.select().from(workers).where(this.#publicWorker(projectId, workerId)).get()
    const active = this.#active.get(workerId)
    if (!row) return false
    const canReceive = row.status === 'queued' ||
      (row.status === 'running' && active?.accepting && !active.controller.signal.aborted)
    if (!canReceive || this.#inbox(row).length >= workerMessageLimit) return false
    this.#db.insert(workerMessages).values({ projectId: row.projectId, workerId, kind: 'steer',
      text, createdAt: Date.now() }).run()
    this.#changed(projectId)
    return true
  }

  #inbox({ id, projectId }: Worker) {
    return this.#db.select().from(workerMessages).where(and(eq(workerMessages.workerId, id),
      eq(workerMessages.projectId, projectId), eq(workerMessages.kind, 'steer'), isNull(workerMessages.deliveredAt)))
      .orderBy(workerMessages.id).limit(workerMessageLimit).all()
  }

  #queueOwner(tx: Transaction, projectId: string, messageId: number) {
    if (!this.#options.ownerEngine) return
    const project = tx.select({ engine: projects.coordinatorEngine }).from(projects)
      .where(eq(projects.id, projectId)).get()
    tx.insert(coordinatorTurns)
      .values({ projectId, messageId, engine: project?.engine ?? this.#options.ownerEngine, status: 'queued' }).run()
  }

  notifyOwner(projectId: string, workerId: string, kind: 'report' | 'question', message: string, files?: string[]) {
    const active = this.#active.get(workerId)
    if (!active?.accepting || active.owner || active.controller.signal.aborted || active.projectId !== projectId ||
      active.notesSent >= workerMessageLimit) {
      return false
    }
    const destination = this.#reportOwner(workerId, projectId)
    this.#db.transaction((tx) => {
      const now = Date.now()
      tx.insert(workerMessages).values({ projectId: destination, workerId, kind, text: message, files, createdAt: now,
        deliveredAt: this.#options.ownerEngine ? now : null }).run()
      if (this.#options.ownerEngine) {
        const { id } = tx.insert(messages).values({ projectId: destination, role: 'worker',
          text: '[Worker ' + workerId + ' ' + kind + ']\n' + JSON.stringify(message) +
            (files?.length ? '\nFiles: ' + JSON.stringify(files) : '') }).returning({ id: messages.id }).get()
        this.#queueOwner(tx, destination, id)
      }
    }, { behavior: 'immediate' })
    active.notesSent++
    this.#changed(destination)
    this.#options.wakeOwner?.(destination)
    return true
  }

  recover() {
    this.#db.update(approvals).set({ response: 'deny', version: 2, resolvedBy: 'engine' })
      .where(and(eq(approvals.engineOwned, true), isNull(approvals.response))).run()
    for (const { projectId } of this.#db.selectDistinct({ projectId: workers.projectId }).from(workers)
      .where(eq(workers.exitPending, true)).all()) this.#haltedProjects.add(projectId)
    this.#db.update(workers).set({ status: 'failed' }).where(eq(workers.status, 'running')).run()
    this.#schedule()
  }

  async close() {
    this.#shutdown.abort()
    await Promise.all([...this.#active.values()].map(({ job }) => job))
  }

  resolveApproval(id: string, decision: Decision) {
    this.#approvals.get(id)?.(decision)
  }

  #notify(projectId: string, owner?: Owner) {
    if (owner?.executionScope === surfaceWorkerScope) this.#options.surfaceChanged?.(projectId)
    else this.#changed(projectId, owner?.pluginId)
  }

  #schedule() {
    if (this.#shutdown.signal.aborted) return
    while (this.#active.size < (this.#options.maxConcurrency ?? 4)) {
      const blocked = new Set(this.#haltedProjects)
      const counts = new Map<string, number>()
      const surfaceProjects = new Set<string>()
      for (const { projectId, owner } of this.#active.values()) {
        if (owner?.executionScope === surfaceWorkerScope) surfaceProjects.add(projectId)
        const count = (counts.get(projectId) ?? 0) + 1
        counts.set(projectId, count)
        if (count >= (this.#options.perProjectConcurrency ?? 3)) blocked.add(projectId)
      }
      const surface = this.#options.surfaceAdapter ? and(eq(pluginWorkers.executionScope, surfaceWorkerScope),
        surfaceProjects.size ? notInArray(workers.projectId, [...surfaceProjects]) : undefined) : undefined
      const next = this.#db.select({ worker: workers, owner: pluginWorkers }).from(workers)
        .leftJoin(pluginWorkers, eq(pluginWorkers.workerId, workers.id))
        .where(and(eq(workers.status, 'queued'), blocked.size ? notInArray(workers.projectId, [...blocked]) :
          undefined, or(sql`${pluginWorkers.executionScope} IS NOT ${surfaceWorkerScope}`, surface)))
        .orderBy(sql`workers.rowid`).get()
      if (!next) return
      const { worker, owner } = next
      const permitted = !owner || this.#authority(owner)
      const claimed = this.#db.update(workers).set({ status: permitted ? 'running' : 'interrupted' })
        .where(and(eq(workers.id, worker.id), eq(workers.status, 'queued'))).run()
      if (!claimed.changes) continue
      if (!permitted) {
        this.#notify(this.#reportOwner(worker.id, worker.projectId), owner ?? undefined)
        continue
      }
      const active: Active = { projectId: worker.projectId, controller: new AbortController(),
        owner: owner ?? undefined, accepting: true, notesSent: 0 }
      this.#active.set(worker.id, active)
      const signal = AbortSignal.any([active.controller.signal, this.#shutdown.signal])
      active.job = this.#run(worker, signal, active).catch(() => {
        this.#haltedProjects.add(worker.projectId)
      }).finally(() => {
        this.#active.delete(worker.id)
        this.#notify(this.#reportOwner(worker.id, worker.projectId), active.owner)
        this.#schedule()
      })
      this.#notify(this.#reportOwner(worker.id, worker.projectId), active.owner)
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

  async #run(worker: Worker, signal: AbortSignal, active: Active) {
    const { owner } = active
    const running = this.#running(worker.projectId, worker.id)
    const context = { projectId: worker.projectId, role: 'worker', workerId: worker.id } as const
    // Scoped plugin and isolated surface workers keep their inputs and outputs inside their owner scope.
    const hooks = owner ? undefined : this.#options.hooks?.()
    const caps = Object.hasOwn(ENGINE_CAPABILITIES, worker.engine) ? ENGINE_CAPABILITIES[worker.engine] : undefined
    const shutdown = Promise.withResolvers<TurnResult>()
    const off = addAbortListener(signal, () => shutdown.resolve(interrupted))
    let grant: ReturnType<BotlingMcp['issue']> | undefined
    let session: EngineSession | undefined
    let safeToReplace = true
    let result: TurnResult = { status: 'failed' }
    const reports: string[] = []
    let refresh: ReturnType<typeof setTimeout> | undefined
    try {
      const isSurface = owner?.executionScope === surfaceWorkerScope
      const adapter = isSurface ? this.#options.surfaceAdapter : this.#engines.get(worker.engine)
      if (!adapter || !caps) throw new Error('Engine unavailable')
      const binding = isSurface ? this.#options.surface?.(owner) : undefined
      if (isSurface && (!binding || binding.engine !== worker.engine || !caps.toolTransport || !this.#options.mcp)) {
        throw new Error('Surface execution unavailable')
      }
      let prompt: string | undefined = binding?.prompt ?? worker.task
      const preparation = hooks?.beforeTurn({ ...context, text: prompt }, () => !signal.aborted)
      const additions = preparation && await preparation
      if (signal.aborted) throw new Error('Worker interrupted')
      if (caps.toolTransport && this.#options.mcp) {
        grant = this.#options.mcp.issue(context, () =>
          !signal.aborted && (!owner || this.#authority(owner)) &&
          !!this.#db.select({ id: workers.id }).from(workers).where(running).get(), binding?.tools)
      }
      const settings = binding ? { cwd: binding.cwd, permissionMode: 'ask' as const } :
        executionSettings(this.#db, worker.projectId, this.#options.cwd)
      if (owner) settings.permissionMode = 'ask'
      if (caps.toolTransport) this.#db.update(workers).set({ exitPending: true }).where(running).run()
      session = await adapter.start({ ...context, ...settings,
        systemAppend: additions?.().systemAppend || undefined,
        model: worker.model ?? undefined, effort: worker.effort ?? undefined, mcp: grant?.connection,
        approve: (input) => binding ? Promise.resolve('deny') : this.approve(worker.projectId, {
          ...input, signal: AbortSignal.any([signal, input.signal]),
        }),
      })
      this.#db.update(workers).set({ sessionId: session.id }).where(running).run()
      const emit = (event: EngineEvent) => {
        if (signal.aborted || owner) return
        if (event.type === 'usage') {
          hooks?.usage({ ...context, engine: worker.engine, model: worker.model ?? undefined }, event)
          return
        }
        if (event.type === 'textDelta') active.liveText = ((active.liveText ?? '') + event.text).slice(-4096)
        else if (event.type === 'toolCall') {
          active.liveTool = event.phase === 'started' ? event.name.slice(0, 200) : undefined
        } else return
        refresh ??= setTimeout(() => {
          refresh = undefined
          this.#changed(this.#reportOwner(worker.id, worker.projectId))
        }, 100)
      }
      const prefix = additions?.().promptPrefix
      if (prefix) prompt = prefix + '\n\n' + prompt
      while (prompt !== undefined && !signal.aborted) {
        const inbox = owner ? [] : this.#inbox(worker)
        const text = inbox.length ? [prompt, '[Coordinator message]', ...inbox.map((note) => JSON.stringify(note.text))]
          .filter(Boolean).join('\n') : prompt
        result = await Promise.race([session.turn(text, signal, emit), shutdown.promise])
        if (result.status !== 'completed' || signal.aborted) break
        for (const { id } of inbox) {
          this.#db.update(workerMessages).set({ deliveredAt: Date.now() }).where(eq(workerMessages.id, id)).run()
        }
        prompt = !owner && this.#inbox(worker).length ? '' : undefined
        // Keep earlier output even if another turn fails. The final report still waits for confirmed exit.
        if (prompt !== undefined) reports.push(result.text)
      }
    } catch (error) {
      result = { status: 'failed' }
      safeToReplace = !(error instanceof ExitUnconfirmed)
    } finally {
      clearTimeout(refresh)
      active.accepting = false
      off[Symbol.dispose]()
      grant?.revoke()
    }
    try {
      if (session) await within(session.stop(), this.#options.stopMs ?? 6_000, new ExitUnconfirmed())
    } catch {
      safeToReplace = false
    }
    if (!safeToReplace) {
      this.#haltedProjects.add(worker.projectId)
      result = { status: 'failed' }
    } else if (signal.aborted) result = interrupted

    if (result.status === 'completed') reports.push(result.text)
    const destination = this.#reportOwner(worker.id, worker.projectId)
    const wakeOwner = this.#db.transaction((tx) => {
      const settled = tx.update(workers).set({ status: result.status, exitPending: !safeToReplace })
        .where(running).run()
      if (!settled.changes || !reports.length) return false
      const text = reports.join('\n\n')
      if (owner) {
        tx.update(pluginWorkers).set({ report: text.slice(0, 8192) }).where(eq(pluginWorkers.workerId, worker.id)).run()
        return false
      }
      const report = tx.insert(messages).values({ projectId: destination, role: 'worker',
        text, workerId: worker.id }).returning({ id: messages.id }).get()
      if (safeToReplace) this.#queueOwner(tx, destination, report.id)
      return safeToReplace
    }, { behavior: 'immediate' })
    hooks?.afterTurn(context, result, reports.length ? reports.join('\n\n') : undefined)
    if (wakeOwner) this.#options.wakeOwner?.(destination)
  }
}
