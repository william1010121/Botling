import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import type { Database, Transaction } from '../db/init.ts'
import { executionSettings } from '../db/project-settings.ts'
import { coordinatorTurns, messages, projects, routines, routineOccurrences as occurrences } from '../db/schema.ts'
import type { CoordinatorTurns } from '../coordinator/turns.ts'
import { latestToday, parseCron, zoneFormatter } from './cron.ts'
import { scheduleValues, type Control, type ScheduleValues } from './input.ts'
import { runWatch, type Watch } from './watch.ts'

type Routine = typeof routines.$inferSelect
type Occurrence = typeof occurrences.$inferSelect
const runnable = sql`EXISTS (SELECT 1 FROM projects WHERE id = ${routines.projectId}
  AND closed = 0 AND sub_bot_kind IS NOT 'workflow')`
type Coordinator = Readonly<Pick<CoordinatorTurns, 'engine' | 'schedule'>>
type Options = {
  cwd: string
  coordinator?: Coordinator
  watchEnabled?: boolean
  watchWorkspaces?: ReadonlyMap<string, string>
  watchRequireProjectCwd?: boolean
  watchTimeoutMs?: number
  now?: () => number
  watch?: Watch
}
export class RoutineConflict extends Error {}
export class RoutineDenied extends Error {}

const immediate = { behavior: 'immediate' } as const
const scope = (projectId: string, id: string) => and(eq(routines.projectId, projectId), eq(routines.id, id))
const ref = ({ projectId, routineId, dueAt }: Pick<Occurrence, 'projectId' | 'routineId' | 'dueAt'>) =>
  and(eq(occurrences.projectId, projectId), eq(occurrences.routineId, routineId), eq(occurrences.dueAt, dueAt))

function view(row: Routine, includeCommand = false) {
  const { projectId: _project, command: _command, baseline: _baseline,
    controlVersion: _version, ...visible } = row
  return { ...visible, at: row.at === null ? null : new Date(row.at).toISOString(),
    ...(includeCommand && row.command !== null && { command: row.command }) }
}

function notify(tx: Transaction, job: Routine, occurrence: Occurrence, coordinator: Coordinator) {
  const name = JSON.stringify(job.task.replace(/[\p{Cc}\p{Cf}]/gu, ' '))
  const text = job.kind === 'watch'
    ? `[Routine watch] ${name} failed (${occurrence.reason}). Review the watch in the project settings.`
    : `[Scheduled routine]\n${job.task}`
  const { id } = tx.insert(messages).values({ projectId: job.projectId, role: 'user', source: 'routine', text })
    .returning({ id: messages.id }).get()
  const project = tx.select({ engine: projects.coordinatorEngine }).from(projects)
    .where(eq(projects.id, job.projectId)).get()
  tx.insert(coordinatorTurns).values({ messageId: id, projectId: job.projectId,
    engine: project?.engine ?? coordinator.engine,
    status: 'queued' }).run()
  tx.update(occurrences).set({ state: 'queued', messageId: id }).where(ref(occurrence)).run()
  if (job.kind === 'once') tx.update(routines).set({ status: 'fired' }).where(scope(job.projectId, job.id)).run()
}

export class Routines {
  readonly #shutdown = new AbortController()
  readonly #running = new Map<string, Promise<void>>()
  readonly #cron = new Map<string, { pattern: NonNullable<ReturnType<typeof parseCron>>; zone: Intl.DateTimeFormat }>()
  readonly #now: () => number
  readonly #zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  #timer?: ReturnType<typeof setInterval>
  readonly #db: Database
  readonly #changed: (projectId: string) => void
  readonly #options: Options

  constructor(db: Database, changed: (projectId: string) => void, options: Options) {
    this.#db = db
    this.#changed = changed
    this.#options = options
    this.#now = options.now ?? Date.now
  }

  pauseBeforeStart() {
    this.#db.transaction((tx) => {
      const claim = tx.select({ id: occurrences.routineId }).from(occurrences)
        .where(inArray(occurrences.state, ['pending', 'running'])).get()
      const turn = tx.select({ id: messages.id }).from(coordinatorTurns)
        .innerJoin(messages, eq(messages.id, coordinatorTurns.messageId))
        .where(and(eq(messages.source, 'routine'), or(
          inArray(coordinatorTurns.status, ['queued', 'running']), eq(coordinatorTurns.exitPending, true),
        ))).get()
      if (claim || turn) throw new Error('Cannot pause routines at startup while routine delivery is unresolved')
      tx.update(routines).set({ status: 'paused', controlVersion: sql`${routines.controlVersion} + 1` })
        .where(eq(routines.status, 'active')).run()
    }, immediate)
  }

  start() {
    // A durable claim covers the gap between writing it and starting the shell.
    this.#db.transaction((tx) => {
      const unfinished = tx.update(occurrences).set({ state: 'delivery_uncertain' })
        .where(eq(occurrences.state, 'running')).returning().all()
      for (const { projectId, routineId } of unfinished) {
        tx.update(routines).set({ status: 'delivery_uncertain' }).where(scope(projectId, routineId)).run()
      }
    }, immediate)
    this.tick()
    this.#timer = setInterval(() => {
      try { this.tick() } catch { console.error('Routine scheduling tick failed') }
    }, 15_000)
    this.#timer.unref()
  }

  async close() {
    clearInterval(this.#timer)
    this.#shutdown.abort()
    await Promise.all(this.#running.values())
  }

  list(projectId: string, before?: string, includeCommand = false) {
    const rows = this.#db.select().from(routines)
      .where(and(eq(routines.projectId, projectId), before === undefined ? undefined : lt(routines.id, before)))
      .orderBy(desc(routines.id)).limit(51).all()
    return { routines: rows.slice(0, 50).map((row) => view(row, includeCommand)),
      nextBefore: rows.length > 50 ? rows[49].id : null }
  }

  history(projectId: string, id: string, before?: number) {
    if (!this.#db.select({ id: routines.id }).from(routines).where(scope(projectId, id)).get()) return
    const rows = this.#db.select().from(occurrences)
      .where(and(eq(occurrences.projectId, projectId), eq(occurrences.routineId, id),
        before === undefined ? undefined : lt(occurrences.dueAt, before)))
      .orderBy(desc(occurrences.dueAt)).limit(51).all()
    return { runs: rows.slice(0, 50), nextBefore: rows.length > 50 ? rows[49].dueAt : null }
  }

  #requireRunnable(projectId: string) {
    const project = this.#db.select().from(projects).where(eq(projects.id, projectId)).get()
    if (!project || project.closed || project.subBotKind === 'workflow') throw new RoutineDenied()
  }

  create(projectId: string, input: Parameters<typeof scheduleValues>[0]) {
    this.#requireRunnable(projectId)
    const value = scheduleValues(input, this.#zone)
    const { row, created } = this.#db.transaction((tx) => {
      const existing = tx.select().from(routines).where(and(eq(routines.projectId, projectId),
        eq(routines.request_id, value.request_id))).get()
      if (existing) {
        if (!input.timezone) value.timezone = existing.timezone
        if (!sameSchedule(existing, value)) throw new RoutineConflict()
        return { row: existing, created: false }
      }
      this.#allowWatch(projectId, value)
      const now = this.#now()
      if ((value.at !== null && value.at <= now) || !this.#hasCapacity(tx, projectId)) throw new RoutineConflict()
      return { row: tx.insert(routines).values({ ...value, projectId, id: randomUUID(),
        createdAt: now, baseline: now,
        status: 'active' }).returning().get(), created: true }
    }, immediate)
    if (created) this.#changed(projectId)
    return { routine: view(row), created }
  }

  control(projectId: string, { id, operation }: Control) {
    const row = this.#db.select().from(routines).where(scope(projectId, id)).get()
    if (!row) return
    const status = { pause: 'paused', resume: 'active', cancel: 'cancelled' }[operation] as Routine['status']
    if (row.status === status || (row.status === 'fired' && operation === 'cancel')) return view(row)
    if (row.status !== 'active' && row.status !== 'paused') throw new RoutineConflict()
    if (status === 'active') {
      this.#requireRunnable(projectId)
      this.#allowWatch(projectId, row)
      if (!this.#hasCapacity(this.#db, projectId)) throw new RoutineConflict()
    }
    const updated = this.#db.update(routines).set({ status, controlVersion: row.controlVersion + 1,
      ...(status === 'active' && { baseline: this.#now() }) })
      .where(scope(projectId, id)).returning().get()
    this.#changed(projectId)
    return view(updated)
  }

  #hasCapacity(tx: Pick<Transaction, 'select'>, projectId: string) {
    const active = eq(routines.status, 'active')
    const size = (where: typeof active | ReturnType<typeof and>) =>
      tx.select({ size: count() }).from(routines).where(where).get()!.size
    return size(and(active, eq(routines.projectId, projectId))) < 100 && size(active) < 1_000
  }

  #allowWatch(projectId: string, value: Pick<ScheduleValues, 'kind'>) {
    if (value.kind === 'watch' && this.#watchWorkspace(projectId) === undefined) throw new RoutineDenied()
  }

  #watchWorkspace(projectId: string) {
    const { watchEnabled, watchRequireProjectCwd, watchWorkspaces, cwd } = this.#options
    if (!watchEnabled) return
    if (!watchRequireProjectCwd) return watchWorkspaces ? watchWorkspaces.get(projectId) : cwd
    const approved = watchWorkspaces?.get(projectId)
    if (!approved) return
    const project = this.#db.select({ role: projects.role }).from(projects).where(eq(projects.id, projectId)).get()
    if (project?.role !== 'project') return
    try {
      // An empty fallback requires an explicit or imported workspace for this project.
      if (executionSettings(this.#db, projectId, '').cwd === approved) return approved
    } catch {
      // A missing or changed directory does not authorize a check.
    }
  }

  tick(now = this.#now()) {
    if (this.#shutdown.signal.aborted) return
    const coordinator = this.#options.coordinator
    if (coordinator) {
      const delivered = new Set<string>()
      this.#db.transaction((tx) => {
        const pending = tx.select({ job: routines, occurrence: occurrences }).from(occurrences)
          .innerJoin(routines, and(eq(routines.projectId, occurrences.projectId),
            eq(routines.id, occurrences.routineId))).where(and(eq(occurrences.state, 'pending'), runnable))
          .orderBy(occurrences.dueAt).limit(100).all()
        for (const { job, occurrence } of pending) {
          if (job.kind === 'watch' && this.#options.watchRequireProjectCwd && !this.#watchWorkspace(job.projectId)) {
            tx.update(occurrences).set({ state: 'quiet' }).where(ref(occurrence)).run()
            continue
          }
          notify(tx, job, occurrence, coordinator)
          delivered.add(job.projectId)
        }
      }, immediate)
      for (const projectId of delivered) this.#publish(projectId)
    }
    const active = this.#db.select().from(routines).where(and(eq(routines.status, 'active'), runnable)).all()
    const patterns = new Set<string>()
    for (const job of active) {
      const workspace = job.kind === 'watch' ? this.#watchWorkspace(job.projectId) : undefined
      if (job.kind === 'watch' && workspace === undefined) continue
      const key = JSON.stringify([job.cron, job.timezone])
      patterns.add(key)
      const dueAt = job.at === null ? this.#due(job, key, now) : job.at <= now ? job.at : undefined
      if (dueAt === undefined) continue
      const runKey = JSON.stringify([job.projectId, job.command])
      if (workspace !== undefined) {
        if (this.#running.size >= 4 || this.#running.has(runKey) || this.#watchBlocked(job)) continue
        if (this.#claim(job, dueAt, 'running')) {
          const running = this.#watch(job, dueAt, workspace).finally(() => this.#running.delete(runKey))
          this.#running.set(runKey, running)
        }
      } else if (this.#claim(job, dueAt, 'pending')) this.#publish(job.projectId)
    }
    for (const key of this.#cron.keys()) if (!patterns.has(key)) this.#cron.delete(key)
  }

  #due(job: Routine, key: string, now: number) {
    let parsed = this.#cron.get(key)
    if (!parsed) {
      const pattern = parseCron(job.cron!)
      if (!pattern) return
      parsed = { pattern, zone: zoneFormatter(job.timezone) }
      this.#cron.set(key, parsed)
    }
    return latestToday(parsed.pattern, parsed.zone, now, Math.max(job.baseline, job.lastDue ?? job.baseline))
  }

  #watchBlocked(job: Routine) {
    return this.#db.select({ id: routines.id }).from(routines).where(and(eq(routines.projectId, job.projectId),
      eq(routines.command, job.command!), eq(routines.status, 'delivery_uncertain')))
      .get() !== undefined
  }

  #claim(job: Routine, dueAt: number, state: 'running' | 'pending') {
    return this.#db.transaction((tx) => {
      const occurrence = tx.insert(occurrences).values({ projectId: job.projectId, routineId: job.id, dueAt, state })
        .onConflictDoNothing().returning().get()
      if (!occurrence) return false
      tx.update(routines).set({ lastDue: dueAt, ...(job.kind === 'once' && { status: 'pending_delivery' as const }) })
        .where(scope(job.projectId, job.id)).run()
      if (state === 'pending' && this.#options.coordinator) notify(tx, job, occurrence, this.#options.coordinator)
      return true
    }, immediate)
  }

  async #watch(job: Routine, dueAt: number, workspace: string) {
    const key = ref({ projectId: job.projectId, routineId: job.id, dueAt })
    const signal = this.#shutdown.signal
    try {
      const runner = this.#options.watch ?? runWatch
      const result = await runner(job.command!, workspace, this.#options.watchTimeoutMs ?? 120_000, signal)
      const queued = this.#db.transaction((tx) => {
        const current = tx.select().from(routines).where(scope(job.projectId, job.id)).get()!
        const now = this.#now()
        const wake = !signal.aborted && !result.ok && current.status === 'active' &&
          current.controlVersion === job.controlVersion &&
          (!this.#options.watchRequireProjectCwd || this.#watchWorkspace(job.projectId) === workspace) &&
          (current.lastWake === null || now - current.lastWake >= job.cooldownMs!)
        const occurrence = tx.update(occurrences).set({
          state: wake ? 'pending' : 'quiet', outcome: signal.aborted ? 'interrupted' : result.ok ? 'passed' : 'failed',
          reason: signal.aborted ? null : result.reason,
        }).where(key).returning().get()
        if (!signal.aborted && (wake || result.ok)) {
          tx.update(routines).set({ lastWake: wake ? now : null }).where(scope(job.projectId, job.id)).run()
        }
        if (wake && this.#options.coordinator) {
          notify(tx, job, occurrence, this.#options.coordinator)
          return true
        }
        return false
      }, immediate)
      if (queued) this.#publish(job.projectId)
      else this.#changed(job.projectId)
    } catch {
      try {
        this.#db.transaction((tx) => {
          tx.update(routines).set({ status: 'delivery_uncertain' }).where(scope(job.projectId, job.id)).run()
          tx.update(occurrences).set({ state: 'delivery_uncertain' }).where(key).run()
        }, immediate)
        this.#changed(job.projectId)
      } catch {
        // The retained running claim blocks further work if persistence failed.
        this.#shutdown.abort()
        console.error('Routine watch settlement failed')
      }
    }
  }

  #publish(projectId: string) {
    this.#changed(projectId)
    this.#options.coordinator?.schedule(projectId)
  }
}

function sameSchedule(row: Routine, value: ScheduleValues) {
  return row.kind === value.kind && row.task === value.task && row.timezone === value.timezone &&
    row.at === value.at && row.cron === value.cron && row.command === value.command &&
    row.cooldownMs === value.cooldownMs
}
