import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { coordinatorTurns, messages, projects, rehearsalProjects, routineOccurrences, routines as rows } from '../src/db/schema.ts'
import { MockEngineAdapter } from '../src/engines/mock.ts'
import { ExitUnconfirmed } from '../src/engines/process.ts'
import { latestToday, parseCron, zoneFormatter } from '../src/routines/cron.ts'
import { schedule } from '../src/routines/input.ts'
import { Routines, RoutineConflict, RoutineDenied } from '../src/routines/service.ts'
import { runWatch, type Watch } from '../src/routines/watch.ts'
import { importRehearsal } from '../scripts/import-rehearsal.ts'
import { mcpCall, socketJson } from './fixtures/socket.ts'

const minute = 60_000
const epoch = Date.parse('2026-12-05T06:02:00Z')
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
})

function temp() {
  const path = mkdtempSync(join(tmpdir(), 'bl-r-'))
  cleanups.push(() => rmSync(path, { force: true, recursive: true }))
  return path
}

function setup(watch?: Watch, watchWorkspaces?: ReadonlyMap<string, string>, watchRequireProjectCwd = false,
  cwd = '/tmp') {
  const state = openDatabase(':memory:')
  cleanups.push(state.close)
  const { db } = state
  db.insert(projects).values([{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }]).run()
  let now = epoch
  const wake = vi.fn()
  const changed = vi.fn()
  const service = new Routines(db, changed, {
    watch, watchEnabled: !!watch, watchWorkspaces, watchRequireProjectCwd, cwd, now: () => now,
    coordinator: { engine: 'mock', schedule: wake },
  })
  cleanups.push(() => service.close())
  return { db, service, wake, changed, jump: (at: number) => { now = at; service.tick() } }
}

const recurring = (request_id = 'daily') => schedule.parse({
  kind: 'recurring', request_id, task: 'Daily task', cron: '0,5 14 * * *', timezone: 'Asia/Taipei',
})
const watchSchedule = (request_id = 'watch') => schedule.parse({
  kind: 'watch', request_id, task: 'Check', cron: '* * * * *', timezone: 'UTC', command: 'fixture',
  cooldownMs: 3 * minute,
})

test('cron supports steps, ranges, lists, Sunday 7, and OR between day fields', () => {
  for (const expression of ['0 0 * *', '60 0 * * *', '1/0 0 * * *', '*-4 0 * * *', '0 0 0 * 2', '8-2 0 * * *']) {
    expect(parseCron(expression)).toBeUndefined()
  }
  const cron = parseCron('2-12/5,13 12 31 * 7')!
  const utc = zoneFormatter('UTC')
  const date = (iso: string) => Date.parse(iso)
  expect(latestToday(cron, utc, date('2026-12-06T12:12:30Z'), 0)).toBe(date('2026-12-06T12:12:00Z'))
  expect(latestToday(cron, utc, date('2026-12-31T12:15:30Z'), 0)).toBe(date('2026-12-31T12:13:00Z'))
  expect(latestToday(cron, utc, date('2026-12-07T12:13:00Z'), 0)).toBeUndefined()
})

test('cron matches real minutes in the original time zone through both DST transitions', () => {
  const date = (iso: string) => Date.parse(iso)
  const zone = zoneFormatter('America/New_York')
  expect(latestToday(parseCron('30 2 * * *')!, zone, date('2026-03-08T12:00:00Z'), 0)).toBeUndefined()
  const cron = parseCron('30 1 * * *')!
  const first = date('2026-11-01T05:30:00Z')
  const second = date('2026-11-01T06:30:00Z')
  expect(latestToday(cron, zone, date('2026-11-01T05:59:00Z'), 0)).toBe(first)
  expect(latestToday(cron, zone, date('2026-11-01T07:00:00Z'), first)).toBe(second)
  expect(latestToday(cron, zone, date('2026-11-01T07:00:00Z'), second)).toBeUndefined()
  expect(latestToday(cron, zone, date('2026-11-02T05:20:00Z'), 0)).toBeUndefined()
})

test('idempotency, pause/resume baseline, cancellation, project scope, and one occurrence per due time', () => {
  const { db, service, jump, wake } = setup()
  const input = recurring()
  const { routine } = service.create('alpha', input)
  expect(service.create('alpha', input)).toEqual({ routine, created: false })
  expect(() => service.create('alpha', { ...input, task: 'other' })).toThrow(RoutineConflict)
  expect(service.create('beta', input).routine.id).not.toBe(routine.id)
  expect(service.control('beta', { id: routine.id, operation: 'pause' })).toBeUndefined()
  expect(service.history('beta', routine.id)).toBeUndefined()
  expect(service.control('alpha', { id: routine.id, operation: 'pause' })?.status).toBe('paused')
  jump(epoch + 4 * minute)
  expect(wake.mock.calls).toEqual([['beta']])
  expect(service.control('alpha', { id: routine.id, operation: 'resume' })?.status).toBe('active')
  jump(epoch + 5 * minute)
  expect(wake.mock.calls).toEqual([['beta']])
  jump(epoch + 24 * 60 * minute + 4 * minute)
  jump(epoch + 24 * 60 * minute + 5 * minute)
  const history = service.history('alpha', routine.id)!
  expect(history.runs).toMatchObject([{ state: 'queued', dueAt: epoch + (24 * 60 + 3) * minute }])
  expect(db.select().from(messages).where(eq(messages.projectId, 'alpha')).all()).toMatchObject([{ source: 'routine' }])
  expect(service.control('alpha', { id: routine.id, operation: 'cancel' })?.status).toBe('cancelled')
  expect(() => service.control('alpha', { id: routine.id, operation: 'resume' })).toThrow(RoutineConflict)
  jump(epoch + 2 * 24 * 60 * minute + 4 * minute)
  expect(service.history('alpha', routine.id)?.runs).toEqual(history.runs)
})

test('watch success rearms cooldown, ALERT and nonzero are classified, timeouts reap the group', async () => {
  const signal = new AbortController().signal
  await expect(runWatch('printf "safe\n"', '/tmp', 2000, signal)).resolves.toEqual({ ok: true })
  await expect(runWatch('printf AL; printf "ERT check\n" >&1', '/tmp', 2000, signal))
    .resolves.toEqual({ ok: false, reason: 'ALERT line' })
  await expect(runWatch('printf "not ALERT\n"; exit 3', '/tmp', 2000, signal))
    .resolves.toEqual({ ok: false, reason: 'exit code 3' })
  await expect(runWatch('exec sleep 60', '/tmp', 30, signal)).resolves.toEqual({ ok: false, reason: 'timed out' })
}, 8_000)

test('quiet passes, cooldown and rearm survive in SQLite; pause during a watch suppresses its stale alert', async () => {
  const completions: ReturnType<typeof Promise.withResolvers<{ ok: boolean; reason?: string }>>[] = []
  const { service, jump, wake } = setup(() => {
    const completion = Promise.withResolvers<{ ok: boolean; reason?: string }>()
    completions.push(completion)
    return completion.promise
  })
  const { routine: { id } } = service.create('alpha', watchSchedule())
  async function run(n: number, ok: boolean, state: string, before?: () => void) {
    jump(epoch + n * minute)
    before?.()
    completions.at(-1)!.resolve({ ok, reason: ok ? undefined : 'ALERT line' })
    await vi.waitFor(() => expect(service.history('alpha', id)?.runs[0]).toMatchObject({
      dueAt: epoch + n * minute, state,
    }))
  }
  await run(1, true, 'quiet')
  await run(2, false, 'queued')
  await run(3, false, 'quiet')
  await run(5, false, 'queued')
  await run(6, true, 'quiet')
  await run(7, false, 'queued')
  await run(8, false, 'quiet', () => {
    service.control('alpha', { id, operation: 'pause' })
    service.control('alpha', { id, operation: 'resume' })
  })
  expect(wake.mock.calls).toEqual([['alpha'], ['alpha'], ['alpha']])
})

test('a retiring watch blocks a replacement until exit confirms and close clears its periodic timer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const retirement = Promise.withResolvers<{ ok: boolean }>()
  const aborted = Promise.withResolvers<void>()
  const watch = vi.fn<Watch>((_command, _cwd, _timeout, signal) => {
    signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    return retirement.promise
  })
  const { service, jump } = setup(watch)
  service.create('alpha', watchSchedule())
  service.create('alpha', watchSchedule('same-command'))
  service.start()
  expect(vi.getTimerCount()).toBe(1)
  jump(epoch + minute)
  jump(epoch + 2 * minute)
  expect(watch).toHaveBeenCalledTimes(1)
  let closed = false
  const close = service.close().then(() => { closed = true })
  await aborted.promise
  expect(closed).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  retirement.resolve({ ok: true })
  await close
  jump(epoch + 3 * minute)
  expect(watch).toHaveBeenCalledTimes(1)
})

test('watch workspaces restrict admission and the next watch waits for the preceding runner to settle', async () => {
  const old = Promise.withResolvers<{ ok: boolean }>()
  const replacement = Promise.withResolvers<string>()
  const watch = vi.fn<Watch>()
    .mockImplementationOnce(() => old.promise)
    .mockImplementationOnce(async (_command, cwd) => { replacement.resolve(cwd); return { ok: true } })
  const { service, jump } = setup(watch, new Map([['alpha', '/approved-alpha']]))
  const { routine: { id } } = service.create('alpha', watchSchedule())
  expect(() => service.create('beta', watchSchedule())).toThrow(RoutineDenied)
  expect(service.list('alpha').routines[0]).not.toHaveProperty('command')
  expect(service.list('alpha', undefined, true).routines[0]).toMatchObject({ command: 'fixture' })
  jump(epoch + minute)
  jump(epoch + 2 * minute)
  expect(watch).toHaveBeenCalledTimes(1)
  old.resolve({ ok: true })
  await vi.waitFor(() => expect(service.history('alpha', id)?.runs[0].state).toBe('quiet'))
  jump(epoch + 2 * minute)
  expect(await replacement.promise).toBe('/approved-alpha')
  expect(watch).toHaveBeenCalledTimes(2)
})

test('unconfirmed watch exit and a prior daemon claim both stay uncertain instead of starting a replacement', async () => {
  const watch = vi.fn<Watch>().mockRejectedValue(new ExitUnconfirmed())
  const { db, service, jump } = setup(watch)
  const { routine: { id } } = service.create('alpha', watchSchedule())
  jump(epoch + minute)
  await vi.waitFor(() => expect(service.history('alpha', id)?.runs[0].state).toBe('delivery_uncertain'))
  const second = service.create('beta', watchSchedule())
  db.insert(routineOccurrences).values({
    projectId: 'beta', routineId: second.routine.id, dueAt: epoch, state: 'running',
  }).run()
  service.start()
  service.create('alpha', watchSchedule('replacement'))
  jump(epoch + 2 * minute)
  expect(watch).toHaveBeenCalledTimes(1)
  expect(service.list('beta').routines[0].status).toBe('delivery_uncertain')
  expect(service.history('beta', second.routine.id)?.runs[0].state).toBe('delivery_uncertain')
})

test('v3 backup imports Swift dates and legacy IDs, catches up once in its zone, and retains uncertain claims', () => {
  const root = temp()
  const input = join(root, 'export.json')
  const assets = join(root, 'assets')
  const target = join(root, 'state')
  const now = Date.now()
  const swift = (at: number) => (at - Date.UTC(2001, 0, 1)) / 1000
  const defaults = { timezone: 'Asia/Taipei', createdAt: swift(now - 3 * minute), baseline: swift(now - 3 * minute) }
  mkdirSync(assets)
  writeFileSync(input, JSON.stringify({
    format: 'botling-v3-rehearsal-1', projects: [{ id: 'legacy', name: 'Legacy', waitingCount: 0, archived: {},
      messages: [], routineBackup: {
        timezone: 'Asia/Taipei', cron: '@once Legacy script\n# * * * * * Paused line',
        scheduled: { version: 1, routines: [
          { ...defaults, id: 'once', requestID: 'once-key', task: 'Backup once', kind: 'once',
            state: 'pending', at: swift(now - minute) },
          { ...defaults, id: 'cron', requestID: 'cron-key', task: 'Backup recurring', kind: 'recurring',
            state: 'pending', cron: '* * * * *' },
          { ...defaults, id: 'claimed', requestID: 'claimed-key', task: 'Uncertain', kind: 'once',
            state: 'claimed', at: swift(now - minute) },
        ] },
      },
    }],
  }))
  const [{ projectId }] = importRehearsal(input, assets, target)
  const { db, close } = openDatabase(join(target, 'core.sqlite'))
  cleanups.push(close)
  const service = new Routines(db, () => {}, { cwd: root, coordinator: { engine: 'mock', schedule() {} } })
  cleanups.push(() => service.close())
  service.tick(Date.now())
  service.tick(Date.now())
  expect(service.list(projectId).routines).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'once', timezone: 'Asia/Taipei', status: 'fired' }),
    expect.objectContaining({ id: 'claimed', sourceId: 'claimed', status: 'delivery_uncertain' }),
    expect.objectContaining({ sourceId: '* * * * * Paused line', status: 'paused' }),
  ]))
  expect(db.select().from(coordinatorTurns).all()).toHaveLength(3)
  expect(service.history(projectId, 'claimed')?.runs[0].state).toBe('delivery_uncertain')
})

test('socket and MCP manage the same routines; an overdue once waits for a coordinator across two restarts', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const stateDir = temp()
  let daemon = await startDaemon({ stateDir, port: 0 })
  expect(vi.getTimerCount()).toBe(1)
  cleanups.push(() => daemon.close())
  const api = (path: string, input?: unknown) => socketJson(daemon.socketPath, path, input)
  for (const id of ['alpha', 'beta']) expect((await api('/api/bots', { id, name: id })).status).toBe(201)
  const base = '/api/bots/alpha/routines'
  const at = new Date(Date.now() + minute).toISOString()
  const input = { kind: 'once', request_id: 'due', task: 'Wake me', at, timezone: 'UTC' }
  const { connection, revoke } = daemon.coordinatorMcp('alpha')
  const created = await mcpCall(connection, 'app_routines', { operation: 'create', ...input })
  expect(created).toMatchObject({ request_id: 'due', status: 'active' })
  expect(await api(base, input)).toEqual({ status: 200, body: created })
  expect((await api(base, { ...input, task: 'Conflict' })).status).toBe(409)
  expect((await api(base, { ...input, request_id: 'invalid', at: '2026-12-05T10:00:00' })).status).toBe(400)
  expect((await api(base, watchSchedule())).status).toBe(403)
  expect((await fetch('http://localhost:' + daemon.port + base)).status).toBe(404)
  expect(await mcpCall(connection, 'app_routines', { operation: 'list', projectId: 'beta' }))
    .toMatchObject({ isError: true })
  expect((await api('/api/bots/beta/routines/control', { id: created.id, operation: 'cancel' })).status).toBe(404)
  expect((await api(base + '/control', { id: created.id, operation: 'pause' })).body.status).toBe('paused')
  expect((await api(base + '/control', { id: created.id, operation: 'resume' })).body.status).toBe('active')
  revoke()
  await daemon.close()
  expect(vi.getTimerCount()).toBe(0)

  const db = openDatabase(join(stateDir, 'core.sqlite'))
  db.db.update(rows).set({ at: Date.now() - minute })
    .where(and(eq(rows.projectId, 'alpha'), eq(rows.id, created.id))).run()
  const now = new Date()
  const timezone = now.getUTCHours() === 23 ? 'Pacific/Honolulu' : 'UTC'
  const [hour, minuteOfHour] = zoneFormatter(timezone).formatToParts(now.getTime())
    .filter(({ type }) => type === 'hour' || type === 'minute').map(({ value }) => Number(value))
  db.db.insert(rows).values({
    projectId: 'beta', id: 'recurring', request_id: 'recurring', timezone, kind: 'recurring',
    cron: `${minuteOfHour} ${hour} * * *`, task: 'Daily wake', createdAt: now.getTime() - minute,
    baseline: now.getTime() - minute - 1, status: 'active',
  }).run()
  db.close()
  daemon = await startDaemon({ stateDir, port: null })
  const history = base + '/' + created.id + '/history'
  expect((await api(history)).body.runs).toMatchObject([{ state: 'pending', messageId: null }])
  expect((await api(base)).body.routines[0].status).toBe('pending_delivery')
  const recurringHistory = '/api/bots/beta/routines/recurring/history'
  expect((await api(recurringHistory)).body.runs).toMatchObject([{ state: 'pending', messageId: null }])
  await daemon.close()

  const seen = Promise.withResolvers<string>()
  const mock = new MockEngineAdapter((prompt) => { seen.resolve(prompt); return 'Routine delivered' })
  daemon = await startDaemon({ stateDir, port: null, coordinatorEngine: 'mock', engine: mock })
  expect(await seen.promise).toContain('Wake me')
  await vi.waitFor(async () => {
    expect((await api('/api/bots/alpha/snapshot')).body.messages).toMatchObject([
      { source: 'routine', role: 'coordinator', text: expect.stringContaining('Wake me') },
      { role: 'coordinator', text: 'Routine delivered' },
    ])
  })
  await daemon.close()
  daemon = await startDaemon({ stateDir, port: null, coordinatorEngine: 'mock', engine: mock })
  expect((await api(history)).body.runs).toMatchObject([{ state: 'queued', messageId: expect.any(Number) }])
  expect((await api(recurringHistory)).body.runs).toMatchObject([{ state: 'queued', messageId: expect.any(Number) }])
  expect((await api('/api/bots/beta/snapshot')).body.messages.filter(({ source }: { source?: string }) =>
    source === 'routine')).toHaveLength(1)
  expect((await api('/api/bots/alpha/snapshot')).body.messages).toHaveLength(2)
}, 20_000)

test('probe R1: pause/resume during a first failing watch suppresses its stale alert', async () => {
  const done = Promise.withResolvers<{ ok: boolean; reason?: string }>()
  const { service, jump, wake } = setup(() => done.promise)
  const { routine: { id } } = service.create('alpha', watchSchedule())
  jump(epoch + minute)
  service.control('alpha', { id, operation: 'pause' })
  service.control('alpha', { id, operation: 'resume' })
  done.resolve({ ok: false, reason: 'ALERT line' })
  await vi.waitFor(() => expect(service.history('alpha', id)?.runs[0]).toMatchObject({ state: 'quiet' }))
  expect(wake).not.toHaveBeenCalled()
})

test('probe R15: a watch failure seen after shutdown does not wake the coordinator', async () => {
  const done = Promise.withResolvers<{ ok: boolean; reason?: string }>()
  const { db, service, jump, wake } = setup(() => done.promise)
  const { routine: { id } } = service.create('alpha', watchSchedule())
  jump(epoch + minute)
  const closing = service.close()
  done.resolve({ ok: false, reason: 'did not finish' })
  await closing
  expect(wake).not.toHaveBeenCalled()
  expect(service.history('alpha', id)?.runs[0]).toMatchObject({ state: 'quiet', outcome: 'interrupted' })
  expect(db.select().from(coordinatorTurns).all()).toHaveLength(0)
})

test('probe R14: a stored watch is not claimed while watch execution is off', () => {
  const { db, service, jump } = setup()
  db.insert(rows).values({
    projectId: 'alpha', id: 'w', request_id: 'w', kind: 'watch', task: 'Check',
    cron: '* * * * *', timezone: 'UTC', command: 'fixture', cooldownMs: 3 * minute, status: 'active',
    createdAt: epoch, baseline: epoch,
  }).run()
  jump(epoch + minute)
  expect(service.history('alpha', 'w')?.runs).toEqual([])
  expect(db.select().from(coordinatorTurns).all()).toHaveLength(0)
})

test('probe R11: runWatch reaps background descendants before it resolves', async () => {
  const dir = temp()
  const signal = new AbortController().signal
  const startDescendant = 'sleep 60 >/dev/null 2>&1 & echo $! > pid'

  function expectDescendantGone() {
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    expect(pid).toBeGreaterThan(1)
    try {
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } catch (error) {
      // Stop the fixture process if the assertion finds it still running.
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // It may have exited after the assertion checked it.
      }
      throw error
    }
  }

  await expect(runWatch(startDescendant + '; exec sleep 60', dir, 300, signal))
    .resolves.toEqual({ ok: false, reason: 'timed out' })
  expectDescendantGone()
  await expect(runWatch(startDescendant + '; exit 0', dir, 10_000, signal)).resolves.toEqual({ ok: true })
  expectDescendantGone()
}, 15_000)

test('imported workflow timers and pending occurrences stay frozen; live sub bots use their coordinator engine', () => {
  const { db, service, jump, wake } = setup()
  db.insert(projects).values([
    { id: 'history', name: 'Workflow', parentId: 'alpha', subBotKind: 'workflow' },
    { id: 'child', name: 'Child', parentId: 'alpha', subBotKind: 'chat', coordinatorEngine: 'agy' },
  ]).run()
  const at = epoch + minute
  db.insert(rows).values([
    { projectId: 'history', id: 'active', request_id: 'active', status: 'active' as const },
    { projectId: 'history', id: 'pending', request_id: 'pending', status: 'pending_delivery' as const },
    { projectId: 'child', id: 'live', request_id: 'live', status: 'active' as const },
  ].map(row => ({ ...row, kind: 'once', task: row.id, timezone: 'UTC', at, baseline: epoch, createdAt: epoch } as const))).run()
  db.insert(routineOccurrences).values({ projectId: 'history', routineId: 'pending', dueAt: at, state: 'pending' }).run()
  jump(at)
  expect(wake.mock.calls).toEqual([['child']])
  expect(db.select().from(coordinatorTurns).all()).toMatchObject([{ projectId: 'child', engine: 'agy' }])
  expect(service.history('history', 'active')?.runs).toEqual([])
  expect(service.history('history', 'pending')?.runs).toMatchObject([{ state: 'pending', messageId: null }])
})

test('managed watch authority requires an approved project and its current explicit or imported directory', async () => {
  const workspace = realpathSync.native(temp())
  const outside = realpathSync.native(temp())
  const settled = Promise.withResolvers<{ ok: boolean; reason: string }>()
  const runner = vi.fn<Watch>(() => settled.promise)
  const approved = new Map([['alpha', workspace], ['beta', workspace], ['main', workspace]])
  const { db, service, wake, jump } = setup(runner, approved, true, workspace)
  db.insert(projects).values([
    { id: 'main', name: 'Main', role: 'main', cwd: workspace },
    { id: 'constructor', name: 'Unlisted', cwd: workspace },
  ]).run()
  db.insert(rehearsalProjects).values({
    projectId: 'alpha', legacyId: 'legacy', archived: { sourceProfile: { folder: workspace } }, waitingCount: 0,
  }).run()
  expect(() => service.create('beta', watchSchedule())).toThrow(RoutineDenied) // no workspace fallback
  expect(() => service.create('main', watchSchedule())).toThrow(RoutineDenied)
  expect(() => service.create('constructor', watchSchedule())).toThrow(RoutineDenied)
  db.update(projects).set({ cwd: outside }).where(eq(projects.id, 'beta')).run()
  expect(() => service.create('beta', watchSchedule())).toThrow(RoutineDenied)

  const { routine: { id } } = service.create('alpha', watchSchedule())
  jump(epoch + minute)
  expect(runner).toHaveBeenCalledWith('fixture', workspace, 120_000, expect.any(AbortSignal))
  db.update(projects).set({ cwd: outside }).where(eq(projects.id, 'alpha')).run()
  settled.resolve({ ok: false, reason: 'exit code 2' })
  await vi.waitFor(() => expect(service.history('alpha', id)?.runs[0]).toMatchObject({ state: 'quiet' }))
  expect(wake).not.toHaveBeenCalled()
  db.update(projects).set({ cwd: null }).where(eq(projects.id, 'alpha')).run()
  rmSync(workspace, { recursive: true })
  symlinkSync(outside, workspace)
  // A watch failure retained by an earlier coordinator-less daemon also checks authority before waking.
  db.insert(routineOccurrences).values({
    projectId: 'alpha', routineId: id, dueAt: epoch, state: 'pending', outcome: 'failed',
  }).run()
  const ordinary = service.create('alpha', recurring()).routine.id
  db.insert(routineOccurrences).values({
    projectId: 'alpha', routineId: ordinary, dueAt: epoch, state: 'pending',
  }).run()
  jump(epoch + 2 * minute)
  expect(runner).toHaveBeenCalledTimes(1)
  expect(service.history('alpha', id)?.runs).toMatchObject([{ state: 'quiet' }, { state: 'quiet' }])
  expect(service.history('alpha', ordinary)?.runs).toMatchObject([{ state: 'queued' }])
  expect(wake).toHaveBeenCalledExactlyOnceWith('alpha')
  service.control('alpha', { id, operation: 'pause' })
  expect(() => service.control('alpha', { id, operation: 'resume' })).toThrow(RoutineDenied)
})

test('safe startup pauses an imported active list and resumes only selected routines, including real watches', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(epoch)
  const root = temp()
  const workspace = realpathSync.native(temp())
  writeFileSync(join(workspace, 'marker'), '')
  const input = join(root, 'export.json')
  const stateDir = join(root, 'state')
  const baseline = (epoch - minute - Date.UTC(2001, 0, 1)) / 1000
  const saved = [
    { id: 'pass', task: 'Pass: !test -f marker' },
    { id: 'fail', task: 'Fail: !exit 7' },
    { id: 'recurring', task: 'Keep paused' },
  ].map((row) => ({ ...row, requestID: row.id, kind: 'recurring', state: 'pending',
    cron: '* * * * *', timezone: 'UTC', baseline, createdAt: baseline }))
  writeFileSync(input, JSON.stringify({
    format: 'botling-v3-rehearsal-1', projects: [{ id: 'legacy', name: 'Legacy', waitingCount: 0,
      archived: { sourceProfile: { folder: workspace } }, messages: [],
      routineBackup: { scheduled: { version: 1, routines: saved } },
    }],
  }))
  const [{ projectId }] = importRehearsal(input, root, stateDir)
  const options = {
    stateDir, port: null, coordinatorEngine: 'mock' as const, pauseRoutinesOnStart: true, watchEnabled: true,
    watchRequireProjectCwd: true, watchWorkspaces: new Map([[projectId, workspace]]),
  }
  const daemon = await startDaemon(options)
  cleanups.push(daemon.close)
  const base = '/api/bots/' + projectId
  const api = (path: string, value?: unknown) => socketJson(daemon.socketPath, base + path, value)
  const history = (id: string) => api('/routines/' + id + '/history')
  const expectHistory = async (id: string, runs: unknown[]) => {
    await vi.waitFor(async () => expect((await history(id)).body.runs).toMatchObject(runs))
  }
  const snapshot = () => api('/snapshot')
  expect((await api('/routines')).body.routines.map(({ id, status }: { id: string; status: string }) =>
    [id, status])).toEqual([['recurring', 'paused'], ['pass', 'paused'], ['fail', 'paused']])
  for (const { id } of saved) expect((await history(id)).body.runs).toEqual([])
  await vi.advanceTimersByTimeAsync(minute)
  expect((await snapshot()).body.messages).toEqual([])

  for (const id of ['pass', 'fail']) {
    expect(await api('/routines/control', { id, operation: 'resume' })).toMatchObject({
      status: 200, body: { id, status: 'active' },
    })
  }
  await vi.advanceTimersByTimeAsync(minute)
  await expectHistory('pass', [{ state: 'quiet', outcome: 'passed' }])
  await expectHistory('fail', [{ state: 'queued', outcome: 'failed', reason: 'exit code 7' }])
  await vi.waitFor(async () => expect((await snapshot()).body.coordinator.recent).toMatchObject([{ status: 'completed' }]))
  await vi.advanceTimersByTimeAsync(minute)
  await expectHistory('fail', [{ state: 'quiet', outcome: 'failed' }, { state: 'queued', outcome: 'failed' }])
  await expectHistory('pass', [{ state: 'quiet', outcome: 'passed' }, { state: 'quiet', outcome: 'passed' }])
  expect((await history('recurring')).body.runs).toEqual([])
  expect((await snapshot()).body.messages.filter(({ source }: { source: string }) => source === 'routine'))
    .toMatchObject([{ text: expect.stringContaining('"Fail" failed (exit code 7)') }])
  await daemon.close()

  // Without the launch flag, the individually resumed statuses survive the next startup.
  const reopened = await startDaemon({ ...options, pauseRoutinesOnStart: false })
  cleanups.push(reopened.close)
  expect((await api('/routines')).body.routines.map(({ status }: { status: string }) =>
    status)).toEqual(['paused', 'active', 'active'])
})

test.each(['pending', 'running', 'queued-turn', 'running-turn', 'unconfirmed-exit'] as const)(
  'safe startup refuses unresolved routine work (%s) before changing statuses or recovering turns', async (state) => {
    const stateDir = temp()
    const { db, close } = openDatabase(join(stateDir, 'core.sqlite'))
    db.insert(projects).values({ id: 'alpha', name: 'Alpha' }).run()
    db.insert(rows).values({ projectId: 'alpha', id: 'due', request_id: 'due', kind: 'once',
      task: 'Due', timezone: 'UTC', at: epoch, createdAt: epoch - minute, baseline: epoch - minute, status: 'active' }).run()
    if (state === 'pending' || state === 'running') {
      db.insert(routineOccurrences).values({ projectId: 'alpha', routineId: 'due', dueAt: epoch, state }).run()
    } else {
      const { id } = db.insert(messages).values({ projectId: 'alpha', role: 'user', source: 'routine', text: 'Due' })
        .returning({ id: messages.id }).get()
      db.insert(coordinatorTurns).values({ projectId: 'alpha', messageId: id, engine: 'mock',
        status: state === 'queued-turn' ? 'queued' : state === 'running-turn' ? 'running' : 'interrupted',
        exitPending: state === 'unconfirmed-exit' }).run()
    }
    const previousTurns = db.select().from(coordinatorTurns).all()
    close()
    await expect(startDaemon({ stateDir, port: null, coordinatorEngine: 'mock', pauseRoutinesOnStart: true }))
      .rejects.toThrow('Cannot pause routines at startup while routine delivery is unresolved')
    const after = openDatabase(join(stateDir, 'core.sqlite'))
    cleanups.push(after.close)
    expect(after.db.select().from(rows).get()?.status).toBe('active')
    expect(after.db.select().from(coordinatorTurns).all()).toEqual(previousTurns)
  },
)

test('non-strict mode delivers a retained watch failure even when the project cannot start another check', () => {
  const approved = new Map([['alpha', temp()]])
  const runner = vi.fn<Watch>()
  const { service, db, jump, wake } = setup(runner, approved)
  const { routine: { id } } = service.create('alpha', watchSchedule())
  db.insert(routineOccurrences).values({
    projectId: 'alpha', routineId: id, dueAt: epoch, state: 'pending', outcome: 'failed', reason: 'exit code 2',
  }).run()
  approved.clear()
  jump(epoch + minute)
  expect(service.history('alpha', id)?.runs).toMatchObject([{ state: 'queued' }])
  expect(wake).toHaveBeenCalledExactlyOnceWith('alpha')
  expect(runner).not.toHaveBeenCalled()
})

test('safe startup preserves non-active statuses and does not refuse an ordinary queued turn', async () => {
  const stateDir = temp()
  const { db, close } = openDatabase(join(stateDir, 'core.sqlite'))
  db.insert(projects).values({ id: 'alpha', name: 'Alpha' }).run()
  const { id } = db.insert(messages).values({ projectId: 'alpha', role: 'user', text: 'Ordinary queued chat' })
    .returning({ id: messages.id }).get()
  db.insert(coordinatorTurns).values({ projectId: 'alpha', messageId: id, engine: 'mock', status: 'queued' }).run()
  const statuses = ['active', 'paused', 'cancelled', 'fired', 'delivery_uncertain'] as const
  db.insert(rows).values(statuses.map((status) => ({
    projectId: 'alpha', id: status, request_id: status, kind: 'once', task: 'Routine', status,
    timezone: 'UTC', at: epoch, createdAt: epoch - minute, baseline: epoch - minute,
  }))).run()
  close()
  const daemon = await startDaemon({ stateDir, port: null, pauseRoutinesOnStart: true })
  cleanups.push(daemon.close)
  const { status, body } = await socketJson(daemon.socketPath, '/api/bots/alpha/routines')
  expect(status).toBe(200)
  expect(Object.fromEntries(body.routines.map(({ id, status }: { id: string; status: string }) => [id, status])))
    .toEqual({ active: 'paused', paused: 'paused', cancelled: 'cancelled', fired: 'fired',
      delivery_uncertain: 'delivery_uncertain' })
})

test('the shell sees the command environment and Homebrew PATH, with Botling and engine tokens filtered', async () => {
  vi.stubEnv('HOME', temp())
  vi.stubEnv('PATH', '/usr/bin:/bin')
  vi.stubEnv('BOTLING_TEST_TOKEN', 'watch-fixture-secret')
  vi.stubEnv('botling_test_token', 'watch-fixture-secret')
  vi.stubEnv('CLAUDECODE', '1')
  vi.stubEnv('CLAUDE_CODE_MESSAGING_SOCKET', '/test/watch-fixture.sock')
  vi.stubEnv('CLAUDE_CODE_MESSAGING_TOKEN', 'watch-fixture-secret')
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1')
  try {
    const result = await runWatch([
      'test -d "$HOME"',
      'test "$PATH" = "$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"',
      'test "$NO_COLOR" = 1',
      'test -z "${BOTLING_TEST_TOKEN+x}${botling_test_token+x}${ELECTRON_RUN_AS_NODE+x}"',
      'test -z "${CLAUDECODE+x}${CLAUDE_CODE_MESSAGING_SOCKET+x}${CLAUDE_CODE_MESSAGING_TOKEN+x}"',
    ].join(' && '), temp(), 2000, new AbortController().signal)
    expect(result).toEqual({ ok: true })
  } finally {
    vi.unstubAllEnvs()
  }
})
