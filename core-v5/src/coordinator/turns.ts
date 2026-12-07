import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { and, desc, eq, isNotNull } from 'drizzle-orm'
import { messageFiles } from '../db/attachments.ts'
import { executionSettings } from '../db/project-settings.ts'
import type { Database } from '../db/init.ts'
import { coordinatorTurns as turns, messages, projects, workers } from '../db/schema.ts'
import type {
  Engine, EngineAdapter, EngineEvent, EngineSession, SessionOptions, Step, TurnResult,
} from '../engines/adapter.ts'
import { ExitUnconfirmed, within } from '../engines/process.ts'
import { ENGINE_CAPABILITIES } from '../engines/registry.ts'
import type { TurnHooks } from '../host/hooks.ts'
import type { BotlingMcp } from '../mcp/server.ts'

type Turn = typeof turns.$inferSelect
type Options = {
  cwd: string
  engine: Engine
  hooks?: TurnHooks
  approve: (project: string, input: Parameters<NonNullable<SessionOptions['approve']>>[0]) => Promise<'allow' | 'deny'>
  grant: (project: string, live: () => boolean, messageId: number) => ReturnType<BotlingMcp['issue']>
  live?: (frame: LiveFrame) => void
}

/** One live update of a running turn: text since the frame before, and the steps that changed. */
export type LiveFrame = {
  projectId: string; lane: 'coordinator'; id: number; seq: number; textDelta?: string; steps?: Step[]
  /** Ids of steps evicted past the per-turn limit since the frame before. */
  removed?: string[]
}

type Job = {
  id: number
  controller: AbortController
  text: string
  tool?: string
  done?: Promise<void>
  /** Text not yet sent in a live frame; `text` holds only what frames up to `seq` carried. */
  pending: string
  seq: number
  steps: Map<string, Step>
  dirty: Set<string>
  /** Ids a frame has carried; only these get a `removed` notice when evicted, so it holds at most 100. */
  sent: Set<string>
  /** The latest 1,000 evicted ids, whose late events are ignored. */
  evicted: Set<string>
  removed: string[]
}
const interrupted = { status: 'interrupted' } as const
const stepLimit = 100
const evictedLimit = 1_000

/** A step id of at most 200 characters. An id that is longer or starts with "#" becomes "#", the SHA-256 of
 * the whole id, ":" and its first 134 characters, so encoded ids never meet raw ones. */
function stepId(id: string) {
  return id.length <= 200 && !id.startsWith('#') ? id
    : '#' + createHash('sha256').update(id).digest('hex') + ':' + id.slice(0, 134)
}

function track(job: Job, event: Extract<EngineEvent, { type: 'toolCall' }>) {
  const id = stepId(event.id)
  const prior = job.steps.get(id)
  if (!prior && job.evicted.has(id)) return
  if (!prior && job.steps.size >= stepLimit) {
    const [oldest] = job.steps.keys()
    job.steps.delete(oldest)
    job.dirty.delete(oldest)
    if (job.sent.delete(oldest)) job.removed.push(oldest)
    job.evicted.add(oldest)
    if (job.evicted.size > evictedLimit) job.evicted.delete(job.evicted.values().next().value!)
  }
  const detail = event.detail?.replace(/\s+/g, ' ').trim().slice(0, 300) || prior?.detail
  job.steps.set(id, { id, name: event.name.slice(0, 200), ...(detail && { detail }),
    status: event.phase === 'started' ? 'running' : event.failed ? 'failed' : 'done' })
  job.dirty.add(id)
}

/** The steps a finished turn keeps: unfinished ones settle with the turn, oldest dropped past 32 KiB. */
function settled(job: Job, completed: boolean) {
  const steps = [...job.steps.values()].map((step): Step =>
    step.status === 'running' ? { ...step, status: completed ? 'done' : 'failed' } : step)
  while (steps.length && Buffer.byteLength(JSON.stringify(steps)) > 32_768) steps.shift()
  return steps.length ? steps : null
}

export class CoordinatorTurns {
  readonly #jobs = new Map<string, Job>()
  readonly #blocked = new Set<string>()
  #closed = false
  readonly #db: Database
  readonly #engines: ReadonlyMap<Engine, EngineAdapter>
  readonly #changed: (project: string) => void
  readonly #options: Options

  constructor(db: Database, engines: ReadonlyMap<Engine, EngineAdapter>,
    changed: (project: string) => void, options: Options) {
    this.#db = db
    this.#engines = engines
    this.#changed = changed
    this.#options = options
  }

  get engine() { return this.#options.engine }

  recover() {
    for (const { projectId } of this.#db.select().from(turns).where(eq(turns.exitPending, true)).all()) {
      this.#blocked.add(projectId)
    }
    // A crashed turn may already have performed effects. Only queued intent is replayable.
    this.#db.update(turns).set({ status: 'interrupted' }).where(eq(turns.status, 'running')).run()
    for (const { projectId } of this.#db.selectDistinct({ projectId: turns.projectId }).from(turns)
      .where(eq(turns.status, 'queued')).all()) this.schedule(projectId)
  }

  view(projectId: string, local = false) {
    const job = this.#jobs.get(projectId)
    return {
      halted: this.#blocked.has(projectId),
      live: job && {
        messageId: job.id, text: job.text, tool: job.tool, cancelling: job.controller.signal.aborted,
        ...(local && { seq: job.seq, steps: [...job.steps.values()] }),
      },
      recent: this.#db.select({ messageId: turns.messageId, status: turns.status }).from(turns)
        .where(eq(turns.projectId, projectId)).orderBy(desc(turns.messageId)).limit(100).all(),
    }
  }

  cancel(projectId: string, messageId: number) {
    const job = this.#jobs.get(projectId)
    if (job?.id === messageId) {
      job.controller.abort()
      this.#changed(projectId)
      return true
    }
    const scoped = and(eq(turns.projectId, projectId), eq(turns.messageId, messageId))
    const cancelled = this.#db.update(turns).set({ status: 'interrupted' })
      .where(and(scoped, eq(turns.status, 'queued'))).run()
    if (cancelled.changes) this.#changed(projectId)
    return !!cancelled.changes || !!this.#db.select().from(turns)
      .where(and(scoped, eq(turns.status, 'interrupted'))).get()
  }

  async close() {
    this.#closed = true
    for (const job of this.#jobs.values()) job.controller.abort()
    await Promise.all([...this.#jobs.values()].map((job) => job.done))
  }

  schedule(projectId: string) {
    if (this.#closed || this.#jobs.has(projectId) || this.#blocked.has(projectId)) return
    const next = this.#db.select().from(turns).where(and(eq(turns.projectId, projectId), eq(turns.status, 'queued')))
      .orderBy(turns.messageId).get()
    if (!next) return
    const native = Object.hasOwn(ENGINE_CAPABILITIES, next.engine) &&
      ENGINE_CAPABILITIES[next.engine].toolTransport !== null
    this.#db.update(turns).set({ status: 'running', exitPending: native })
      .where(eq(turns.messageId, next.messageId)).run()
    const job: Job = { id: next.messageId, controller: new AbortController(), text: '', pending: '', seq: 0,
      steps: new Map(), dirty: new Set(), sent: new Set(), evicted: new Set(), removed: [] }
    this.#jobs.set(projectId, job)
    this.#changed(projectId)
    job.done = this.#run(next, job, native).catch(() => {
      this.#blocked.add(projectId)
    }).finally(() => {
      this.#jobs.delete(projectId)
      this.#changed(projectId)
      this.schedule(projectId)
    })
  }

  #flush(projectId: string, job: Job) {
    if (!job.pending && !job.dirty.size && !job.removed.length) return
    const textDelta = job.pending
    const steps = [...job.dirty].flatMap((id) => job.steps.get(id) ?? [])
    const removed = job.removed.splice(0)
    job.text = (job.text + textDelta).slice(-16_384)
    job.pending = ''
    for (const id of job.dirty) job.sent.add(id)
    job.dirty.clear()
    job.seq++
    this.#options.live?.({ projectId, lane: 'coordinator', id: job.id, seq: job.seq,
      ...(textDelta && { textDelta }), ...(steps.length && { steps }), ...(removed.length && { removed }) })
  }

  async #run(turn: Turn, job: Job, native: boolean) {
    const { projectId, messageId, engine } = turn
    const signal = job.controller.signal
    const context = { projectId, role: 'coordinator', messageId } as const
    const hooks = this.#options.hooks
    const live = () => !signal.aborted && this.#jobs.get(projectId) === job
    const scope = eq(turns.messageId, messageId)
    const cancel = Promise.withResolvers<TurnResult>()
    const off = addAbortListener(signal, () => cancel.resolve(interrupted))
    let grant: ReturnType<Options['grant']> | undefined
    let session: EngineSession | undefined
    let safe = true
    let result: TurnResult = { status: 'failed' }
    let refresh: ReturnType<typeof setTimeout> | undefined
    const emit = (event: EngineEvent) => {
      if (signal.aborted) return
      if (event.type === 'usage') hooks?.usage({ ...context, engine, model: turn.model ?? undefined }, event)
      if (event.type === 'textDelta') job.pending += event.text
      if (event.type === 'toolCall') {
        job.tool = event.phase === 'started' ? event.name.slice(0, 200) : undefined
        track(job, event)
      }
      if (!refresh && (event.type === 'toolCall' || event.type === 'textDelta')) {
        refresh = setTimeout(() => {
          refresh = undefined
          this.#flush(projectId, job)
          this.#changed(projectId)
        }, 100)
      }
    }
    try {
      const adapter = this.#engines.get(engine)
      if (!adapter) throw new Error('Engine unavailable')
      const prompt = this.#db.select({ text: messages.text, workerId: messages.workerId, workerStatus: workers.status })
        .from(messages).leftJoin(workers, eq(workers.id, messages.workerId)).where(eq(messages.id, messageId)).get()
      if (!prompt) throw new Error('Turn has no user message')
      const text = prompt.workerId
        ? '[Worker ' + prompt.workerId + ' ' + (prompt.workerStatus ?? 'report') + ']\n' + JSON.stringify(prompt.text)
        : prompt.text
      const preparation = hooks?.beforeTurn({ ...context, text }, live)
      const additions = preparation && await preparation
      if (!live()) throw new Error('Turn interrupted')
      const settings = executionSettings(this.#db, projectId, this.#options.cwd)
      const previous = this.#db.select({ sessionId: turns.sessionId, cwd: turns.sessionCwd,
        permissionMode: turns.sessionPermissionMode }).from(turns)
        .where(and(eq(turns.projectId, projectId), eq(turns.engine, engine), eq(turns.status, 'completed'),
          isNotNull(turns.sessionId))).orderBy(desc(turns.messageId)).get()
      const resumeId = previous?.cwd === settings.cwd && previous.permissionMode === settings.permissionMode
        ? previous.sessionId : null
      if (native) grant = this.#options.grant(projectId, live, messageId)
      const project = this.#db.select().from(projects).where(eq(projects.id, projectId)).get()!
      const room = project.subBotKind === 'discussion'
        ? 'This is a discussion room. Discuss with the user. Edit project files only when asked.' : ''
      const options: SessionOptions = { projectId, role: 'coordinator', ...settings,
        systemAppend: [room, additions?.().systemAppend].filter(Boolean).join('\n\n') || undefined,
        mcp: grant?.connection, model: turn.model ?? undefined, effort: turn.effort ?? undefined,
        approve: (input) =>
          this.#options.approve(projectId, { ...input, signal: AbortSignal.any([signal, input.signal]) }),
      }
      session = await (resumeId ? adapter.resume(resumeId, options) : adapter.start(options))
      this.#db.update(turns).set({ sessionId: session.id, sessionCwd: settings.cwd,
        sessionPermissionMode: settings.permissionMode }).where(scope).run()
      const files = messageFiles(this.#db, projectId, messageId)
      const prefix = additions?.().promptPrefix
      const augmented = prefix ? prefix + '\n\n' + text : text
      result = signal.aborted ? interrupted :
        await Promise.race([session.turn(augmented, signal, emit, files), cancel.promise])
    } catch (error) {
      safe = !(error instanceof ExitUnconfirmed)
    } finally {
      clearTimeout(refresh)
      this.#flush(projectId, job)
      off[Symbol.dispose]()
      grant?.revoke()
    }
    if (session && signal.aborted) await within(session.interrupt(), 1_000).catch(() => {})
    try {
      if (session) await within(session.stop(), 6_000, new ExitUnconfirmed())
    } catch {
      safe = false
    }
    if (!safe) this.#blocked.add(projectId)
    if (!safe) result = { status: 'failed' }
    else if (signal.aborted) result = interrupted
    this.#db.transaction((tx) => {
      const reply = result.status === 'completed' ? tx.insert(messages)
        .values({ projectId, role: 'worker', text: result.text }).returning({ id: messages.id }).get() : undefined
      tx.update(turns).set({ status: result.status, exitPending: !safe, replyId: reply?.id,
        steps: settled(job, result.status === 'completed') }).where(scope).run()
    }, { behavior: 'immediate' })
    hooks?.afterTurn(context, result)
  }
}
