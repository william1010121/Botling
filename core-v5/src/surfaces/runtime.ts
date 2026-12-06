import { htmlRefs } from '../visuals/store.ts'
import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, isNull, lt, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database, Transaction } from '../db/init.ts'
import { pluginWorkers, projects, workers } from '../db/schema.ts'
import { snapshot } from '../db/store.ts'
import { surfaceEntities as entities, surfaceEvents, surfaceJobs as jobs,
  surfaceObservations as observations } from '../db/surface-schema.ts'
import type { Engine } from '../engines/adapter.ts'
import { EffectConflict, EffectDenied, EffectLimit } from '../host/errors.ts'
import { byteBudget } from '../host/input.ts'
import type { Changes } from '../http/events.ts'
import type { WorkerManager } from '../workers/manager.ts'
import { scopedDispatch, type Owner } from '../workers/scoped.ts'
import {
  append, surfaceFact, applyDecision, decisionView, diagnostics, eventCenter, latestState, maintainEvents,
  resolveDecision,
} from './events.ts'
import type { Command, Ref, Target, eventInput, resolveInput, threadInput, withdrawInput } from './input.ts'
import { confirmDuel, createData, duelSurface, researchSurface, staleAfter } from './pilot.ts'
import { canonical, once } from './receipts.ts'
import { chat, surfaceWorkerScope, type Actor, type SurfaceRegistry } from './registry.ts'

type RuntimeOptions = {
  clock?: () => number
  engine?: (projectId: string) => { engine: Engine; cwd: string } | undefined
}
const pluginJobs = sql<number>`surface_jobs.rowid`.mapWith(Number)
const maintenanceInterval = 15 * 60_000
const byEntity = (projectId: string, { surfaceId, entityId }: Required<Target>) =>
  and(eq(entities.projectId, projectId), eq(entities.surfaceId, surfaceId), eq(entities.id, entityId))
type Active = NonNullable<ReturnType<SurfaceRegistry['active']>>

export class SurfaceRuntime {
  readonly registry: SurfaceRegistry
  readonly #db: Database
  readonly #publish: Changes['publishSurface']
  readonly #workers: Readonly<Pick<WorkerManager, 'kick' | 'cancelScoped'>>
  readonly #engine: NonNullable<RuntimeOptions['engine']>
  readonly #clock: () => number
  #timer?: ReturnType<typeof setTimeout>
  #closed = false

  constructor(db: Database, registry: SurfaceRegistry, changes: Changes,
    workers: Readonly<Pick<WorkerManager, 'kick' | 'cancelScoped'>>,
    options: RuntimeOptions = {}) {
    this.#db = db
    this.registry = registry
    this.#publish = changes.publishSurface
    this.#workers = workers
    this.#engine = options.engine ?? (() => undefined)
    this.#clock = options.clock ?? Date.now
  }

  start() { this.#maintain() }
  close() { this.#closed = true; clearTimeout(this.#timer) }

  #maintain() {
    if (this.#closed) return
    clearTimeout(this.#timer)
    const now = this.#clock()
    const { expired, next } = maintainEvents(this.#db, now)
    for (const { projectId } of expired) this.#publish(projectId)
    this.#timer = setTimeout(() => this.#maintain(),
      next == null ? maintenanceInterval : Math.min(maintenanceInterval, Math.max(1, next - now)))
    this.#timer.unref()
  }

  open(actor: Actor, target: Target, crossSurface = false) {
    this.registry.authorize(actor, target, 'open', crossSurface)
    if (target.entityId) this.registry.checkRefs(this.#db, actor, [{ surfaceId: target.surfaceId,
      entityId: target.entityId }])
    return { projectId: actor.projectId, ...target }
  }

  thread(actor: Actor, target: Target, before?: number) {
    const route = this.open(actor, target)
    const { projectId } = actor
    const { surfaceId } = target
    if (surfaceId === chat) {
      const project = this.#db.select().from(projects).where(eq(projects.id, projectId)).get()!
      const { messages, nextBefore } = snapshot(this.#db, project, before, true)
      return { messages, nextBefore, execution: null }
    }
    const page = this.#threadPage(projectId, surfaceId, 101, before, target.entityId)
    const active = this.registry.active(projectId, surfaceId)!
    const engine = this.#engine(projectId)
    const execution = !active.declaration.executionScopes.includes('thread') ? 'thread-unavailable' :
      !engine ? 'verified-engine-required' : 'available'
    const rows = page.slice(0, 100).reverse()
    const renders = htmlRefs(this.#db, projectId, 'thread', rows.map(({ workerId }) => workerId))
    return { route, messages: rows.map((row) => {
      const visual = renders.get(row.workerId)
      return visual ? { ...row, htmlRenders: visual } : row
    }), nextBefore: page.length > 100 ? page[99].sequence : null, execution }
  }

  #threadPage(projectId: string, surfaceId: string, limit: number, before?: number, entityId?: string | null) {
    return this.#db.select({ sequence: pluginJobs, workerId: jobs.workerId, entityId: jobs.entityId, text: jobs.text,
      status: workers.status, reply: pluginWorkers.report, exitPending: workers.exitPending })
      .from(jobs).innerJoin(workers, eq(workers.id, jobs.workerId))
      .innerJoin(pluginWorkers, eq(pluginWorkers.workerId, jobs.workerId))
      .where(and(eq(jobs.projectId, projectId), eq(jobs.surfaceId, surfaceId), eq(jobs.kind, 'thread'),
        before === undefined ? undefined : lt(pluginJobs, before),
        entityId === undefined ? undefined : entityId === null ? isNull(jobs.entityId) : eq(jobs.entityId, entityId)))
      .orderBy(desc(pluginJobs)).limit(limit).all()
  }

  send(actor: Actor, surfaceId: string, input: z.infer<typeof threadInput>) {
    const { projectId } = actor
    const target = { surfaceId, entityId: input.entityId }
    const active = this.registry.authorize(actor, target, 'open')
    if (!active?.declaration.executionScopes.includes('thread')) throw new EffectDenied()
    const subject = target.entityId ? this.registry.requireEntity(this.#db, { projectId, ...target }) : null
    if (!byteBudget(input, 16 * 1024)) throw new EffectLimit()
    const result = once(this.#db, { projectId, actor: actor.actor, operation: 'thread:' + surfaceId,
      requestId: input.requestId }, input, (tx) =>
      this.#enqueue(tx, projectId, active, 'thread', input.text, input.text, subject?.id))
    if (result.changed) {
      this.#publish(projectId)
      this.#workers.kick()
    }
    return result.result
  }

  command(actor: Actor, input: Command, scoped = false) {
    const { target, kind, requestId } = input
    const { projectId } = actor
    const ownObservation = kind === 'observe' && target.surfaceId === actor.source &&
      actor.entityId !== undefined && actor.entityId === target.entityId
    if (scoped && !(kind === 'create' && actor.source === chat) && kind !== 'link' && !ownObservation) {
      throw new EffectDenied()
    }
    const crossSurface = scoped || kind === 'create' || kind === 'link'
    const active = this.registry.authorize(actor, target, kind, crossSurface)
    if ('refs' in input && active && input.refs.some(({ surfaceId }) =>
      surfaceId !== target.surfaceId && !active.declaration.acceptsFrom.includes(surfaceId))) throw new EffectDenied()
    const result = once(this.#db, { projectId, actor: actor.actor, operation: kind, requestId }, input, (tx) => {
      this.registry.authorize(actor, target, kind, crossSurface)
      if (kind === 'create') {
        this.registry.checkRefs(tx, actor, input.refs, scoped)
        const data = createData(target.surfaceId, input.input)
        if (data.kind === 'workstream') {
          for (const entityId of data.dependsOn) this.registry.requireEntity(tx, { projectId, ...target, entityId })
        }
        const scope = and(eq(entities.projectId, projectId), eq(entities.surfaceId, target.surfaceId))
        if (tx.select({ size: count() }).from(entities).where(scope).get()!.size >= 512) throw new EffectLimit()
        const entityId = randomUUID()
        tx.insert(entities).values({ projectId, ...target, id: entityId, data, version: 1, refs: input.refs }).run()
        surfaceFact(tx, { projectId, ...target, entityId }, { producer: 'create:' + actor.actor, sourceId: requestId },
          { kind: 'created', priority: 3, payload: { entityVersion: 1 } }, this.#clock())
        return { requestId, target: { ...target, entityId }, entityVersion: 1, status: 'created' }
      }
      if (kind === 'link') {
        this.registry.checkRefs(tx, actor, input.refs, scoped)
        this.open(actor, target, scoped)
        const row = surfaceFact(tx, { projectId, ...target }, { producer: 'link:' + actor.actor, sourceId: requestId },
          { kind: 'link', priority: 3, payload: { refs: input.refs, summary: input.summary } }, this.#clock())
        return { requestId, target, status: 'linked', seq: row.seq }
      }
      const row = this.registry.requireEntity(tx, { projectId, ...input.target })
      if (row.version !== input.expectedVersion) throw new StaleSurface(row.version)
      if (kind === 'observe') return this.#observe(tx, actor, input, row, scoped)
      if (!active?.declaration.executionScopes.includes('command')) throw new EffectDenied()
      const data = confirmDuel(target.surfaceId, row.data)
      this.registry.checkRefs(tx, actor, row.refs)
      const worker = this.#enqueue(tx, projectId, active, 'command', data.title,
        JSON.stringify({ task: 'Run the confirmed design brief', entity: row.id, data, refs: row.refs }), row.id)
      tx.update(entities).set({ data, version: row.version + 1 }).where(byEntity(projectId, input.target)).run()
      append(tx, { projectId, ...target }, { producer: 'bus:' + actor.actor, sourceId: requestId },
        { kind: 'milestone', state: 'confirmed', summary: 'Design brief confirmed' }, this.#clock())
      return { requestId, target, status: 'queued', entityVersion: row.version + 1, worker }
    })
    if (result.changed) {
      this.#publish(projectId)
      if (kind === 'confirm') this.#workers.kick()
    }
    return result.result
  }

  #observe(tx: Transaction, actor: Actor, command: Extract<Command, { kind: 'observe' }>,
    row: typeof entities.$inferSelect, scoped: boolean) {
    const { projectId } = actor
    const { target, input, requestId } = command
    if (target.surfaceId !== researchSurface) throw new EffectDenied()
    this.registry.checkRefs(tx, actor, [input.evidence])
    const attached = row.refs.some((ref) => canonical(ref) === canonical(input.evidence))
    if (scoped && !attached && (input.evidence.surfaceId !== row.surfaceId || input.evidence.entityId !== row.id)) {
      throw new EffectDenied()
    }
    const key = JSON.stringify([input.runId, input.cohort, input.metric])
    const producer = scoped ? actor.source : 'socket:' + actor.actor
    const scope = and(eq(observations.projectId, projectId), eq(observations.surfaceId, target.surfaceId),
      eq(observations.entityId, target.entityId), eq(observations.key, key))
    const rows = tx.select().from(observations).where(scope).all()
    const prior = rows.find((entry) => entry.producer === producer)
    if (input.observedAt > this.#clock() || prior && (input.sourceSeq <= prior.sourceSeq ||
        input.observedAt < prior.observedAt || prior.payload.total !== input.total)) {
      throw new EffectConflict()
    }
    const conflict = rows.some((entry) => {
      const previous = entry.payload
      return entry.producer !== producer && (previous.total !== input.total || previous.done !== input.done)
    })
    const values = { sourceSeq: input.sourceSeq, observedAt: input.observedAt, payload: input }
    tx.insert(observations).values({ projectId, ...target, key, producer, ...values }).onConflictDoUpdate({
      target: [observations.projectId, observations.surfaceId, observations.entityId, observations.key,
        observations.producer], set: values,
    }).run()
    tx.update(entities).set({ version: row.version + 1 }).where(byEntity(projectId, target)).run()
    append(tx, { projectId, ...target }, { producer: 'observation:' + actor.actor, sourceId: requestId },
      { kind: 'progress', summary: 'Workstream observation recorded' }, this.#clock())
    return { requestId, target, status: 'observed', entityVersion: row.version + 1, conflict }
  }

  #enqueue(tx: Transaction, projectId: string, active: Active, kind: 'thread' | 'command', text: string,
    task: string, entityId?: string) {
    const engine = this.#engine(projectId)
    if (!engine) throw new SurfaceEngineUnavailable()
    const { pluginId, revision } = active.manifest
    const result = scopedDispatch(tx, { projectId, pluginId, revision, epoch: active.epoch,
      executionScope: surfaceWorkerScope }, { requestId: randomUUID(), task, engine: engine.engine }, engine.engine)
    if (!result) throw new EffectLimit()
    tx.insert(jobs).values({ workerId: result.id, projectId, surfaceId: pluginId, entityId,
      schemaVersion: active.declaration.schemaVersion, text, kind }).run()
    return result
  }

  workerBinding(owner: Owner) {
    const active = this.registry.active(owner.projectId, owner.pluginId)
    if (!active || active.epoch !== owner.epoch || active.manifest.revision !== owner.revision) return
    const saved = this.#db.select({ job: jobs, sequence: pluginJobs }).from(jobs).where(and(
      eq(jobs.workerId, owner.workerId), eq(jobs.projectId, owner.projectId), eq(jobs.surfaceId, owner.pluginId))).get()
    const engine = this.#engine(owner.projectId)
    if (!saved || !engine || saved.job.schemaVersion !== active.declaration.schemaVersion ||
        !active.declaration.executionScopes.includes(saved.job.kind)) return
    const { job, sequence } = saved
    const entity = job.entityId ? this.registry.entity(this.#db, { ...job, entityId: job.entityId }) : undefined
    if (job.entityId && !entity) return
    return { job, sequence, entity, active, ...engine }
  }

  threadPrompt({ job, sequence, entity }: NonNullable<ReturnType<SurfaceRuntime['workerBinding']>>) {
    if (job.kind !== 'thread') return
    const history = this.#threadPage(job.projectId, job.surfaceId, 8, sequence, job.entityId)
      .filter(({ status }) => status === 'completed').map(({ text, reply }) => ({ text, reply })).reverse()
    const surfaceActor = { projectId: job.projectId, source: job.surfaceId, entityId: job.entityId ?? undefined,
      actor: 'context', live: () => true }
    const evidence = entity?.refs.map((ref) => this.#reference(surfaceActor, ref))
    const prompt = { message: job.text, entity: entity && {
      id: entity.id, version: entity.version, data: entity.data, evidence,
    }, history }
    while (history.length && !byteBudget(prompt, 32 * 1024)) history.shift()
    if (!byteBudget(prompt, 32 * 1024)) throw new EffectLimit()
    return JSON.stringify(prompt)
  }

  jobView(actor: Actor, surfaceId: string, workerId: string) {
    this.registry.authorize(actor, { surfaceId }, 'open')
    return this.#db.select({ workerId: jobs.workerId, entityId: jobs.entityId, report: pluginWorkers.report,
      status: workers.status, exitPending: workers.exitPending }).from(jobs)
      .innerJoin(workers, eq(workers.id, jobs.workerId))
      .innerJoin(pluginWorkers, eq(pluginWorkers.workerId, jobs.workerId))
      .where(and(eq(jobs.projectId, actor.projectId), eq(jobs.surfaceId, surfaceId), eq(jobs.workerId, workerId))).get()
  }

  cancel(actor: Actor, surfaceId: string, workerId: string) {
    const row = this.jobView(actor, surfaceId, workerId)
    if (!row) throw new EffectConflict()
    if (row.status === 'queued') {
      this.#db.update(workers).set({ status: 'interrupted' })
        .where(and(eq(workers.id, workerId), eq(workers.status, 'queued'))).run()
      this.#publish(actor.projectId)
    }
    if (row.status === 'running') this.#workers.cancelScoped(workerId)
    return this.jobView(actor, surfaceId, workerId)
  }

  view(actor: Actor, target: Target, before?: string) {
    const route = this.open(actor, target)
    const { projectId } = actor
    const scope = and(eq(entities.projectId, projectId), eq(entities.surfaceId, target.surfaceId),
      target.entityId ? eq(entities.id, target.entityId) : undefined, before ? lt(entities.id, before) : undefined)
    const rows = this.#db.select().from(entities).where(scope).orderBy(desc(entities.id)).limit(51).all()
    const state = rows.slice(0, 50).map((row) => this.#entityView(actor, row))
    const linked = this.#db.select().from(surfaceEvents).where(and(eq(surfaceEvents.projectId, projectId),
      eq(surfaceEvents.surfaceId, target.surfaceId), eq(surfaceEvents.kind, 'link'),
      target.entityId ? eq(surfaceEvents.entityId, target.entityId) : undefined)).orderBy(desc(surfaceEvents.seq))
      .limit(100).all().map(({ seq, payload, entityId }) => {
        const data = payload as { refs: Ref[]; summary?: string }
        return { seq, entityId, summary: data.summary, refs: data.refs.map((ref) => this.#reference(actor, ref)) }
      })
    return { route, state, links: linked, tab: this.registry.tab(projectId, target.surfaceId),
      diagnostics: target.entityId && target.surfaceId !== chat ?
        diagnostics(this.#db, { projectId, surfaceId: target.surfaceId, entityId: target.entityId }) : [],
      nextBefore: rows.length > 50 ? rows[49].id : null }
  }

  #entityView(actor: Actor, row: typeof entities.$inferSelect) {
    const { projectId, surfaceId, id } = row
    const rows = this.#db.select().from(observations).where(and(eq(observations.projectId, projectId),
      eq(observations.surfaceId, surfaceId), eq(observations.entityId, id))).orderBy(desc(observations.observedAt))
      .limit(100).all()
    const cohorts = new Map<string, Set<string>>()
    for (const { key, payload } of rows) {
      const values = cohorts.get(key) ?? new Set<string>()
      values.add(JSON.stringify([payload.done, payload.total]))
      cohorts.set(key, values)
    }
    const latest = rows.map(({ key, producer, payload, observedAt }) => ({ key, producer,
      payload: { ...payload, evidence: this.#reference(actor, payload.evidence) },
      conflict: (cohorts.get(key)?.size ?? 0) > 1, stale: this.#clock() - observedAt > staleAfter }))
    const data = row.data as { observedAt?: number }
    const state = latestState(this.#db, { projectId, surfaceId, entityId: id })
    const command = surfaceId === duelSurface ? this.#db.select({ workerId: jobs.workerId,
      status: workers.status, report: pluginWorkers.report, exitPending: workers.exitPending }).from(jobs)
      .innerJoin(workers, eq(workers.id, jobs.workerId))
      .innerJoin(pluginWorkers, eq(pluginWorkers.workerId, jobs.workerId))
      .where(and(eq(jobs.projectId, projectId), eq(jobs.surfaceId, surfaceId), eq(jobs.entityId, id),
        eq(jobs.kind, 'command'))).get() : undefined
    return { ...row, command, refs: row.refs.map((ref) => this.#reference(actor, ref)), observations: latest, ...state,
      stale: data.observedAt !== undefined && this.#clock() - data.observedAt > staleAfter }
  }

  #reference(actor: Actor, ref: Parameters<SurfaceRegistry['checkRefs']>[2][number]) {
    try {
      this.registry.checkRefs(this.#db, actor, [ref])
      return { ...ref, available: true }
    } catch (error) {
      if (error instanceof EffectConflict || error instanceof EffectDenied) return { available: false }
      throw error
    }
  }

  submit(actor: Actor, input: z.infer<typeof eventInput>) {
    const { projectId } = actor
    const { event, target, sourceEventId, historical } = input
    this.registry.authorize(actor, target, 'open')
    const source = { producer: 'socket:' + actor.actor, sourceId: sourceEventId }
    if (event.kind === 'decision') this.#maintain()
    const result = once(this.#db, { projectId, actor: source.producer, operation: 'event',
      requestId: sourceEventId }, input, (tx) => {
      this.registry.requireEntity(tx, { projectId, ...target })
      if ('evidence' in event) this.registry.checkRefs(tx, actor, event.evidence)
      return append(tx, { projectId, ...target }, source, event, this.#clock(), historical)
    })
    if (result.changed) {
      this.#publish(projectId)
      if (event.kind === 'decision') this.#maintain()
    }
    return result.result
  }

  center(actor: Actor, after?: number, before?: number) {
    this.#maintain()
    const center = eventCenter(this.#db, actor.projectId, after, before)
    const entries = center.entries.map((event) => {
      if (!this.registry.active(actor.projectId, event.surfaceId)) return
      const payload = event.payload as { evidence?: Ref[] }
      return { ...event, payload: payload.evidence ?
        { ...payload, evidence: payload.evidence.map((ref) => this.#reference(actor, ref)) } : payload }
    }).filter((entry) => entry !== undefined)
    const pending = center.pending.filter(({ surfaceId }) => this.registry.active(actor.projectId, surfaceId))
      .map((decision) => ({ ...decision, evidence: decision.evidence.map((ref) => this.#reference(actor, ref)) }))
    return { ...center, projectId: actor.projectId, entries, pending }
  }

  decision(actor: Actor, id: string) {
    this.#maintain()
    const decision = decisionView(this.#db, actor.projectId, id)
    if (!decision || !this.registry.active(actor.projectId, decision.surfaceId)) return
    return { ...decision, evidence: decision.evidence.map((ref) => this.#reference(actor, ref)) }
  }

  resolve(actor: Actor, id: string, input: z.infer<typeof resolveInput> | z.infer<typeof withdrawInput>) {
    const { projectId } = actor
    if (!this.decision(actor, id)) throw new EffectDenied()
    const result = once(this.#db, { projectId, actor: actor.actor, operation: 'decision:' + id,
      requestId: input.requestId }, input, (tx) =>
      resolveDecision(tx, projectId, id, actor.actor, this.#clock(), input, (decision) => {
        this.registry.authorize(actor, decision, 'open')
        if ('optionId' in input) this.registry.checkRefs(tx, actor, decision.evidence)
      }, (row, optionId) => applyDecision(tx, row, optionId)))
    if (result.changed) this.#publish(projectId)
    const { evidence, ...receipt } = result.result
    return { ...receipt, evidence: evidence.map((ref) => this.#reference(actor, ref)) }
  }
}

export class SurfaceEngineUnavailable extends Error {}
export class StaleSurface extends EffectConflict {
  readonly version: number
  constructor(version: number) {
    super()
    this.version = version
  }
}
