import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { approvals, coordinatorTurns, frameRefs, messages, projects, routines, workerCheckpoints, workers } from '../src/db/schema.ts'
import type { EngineAdapter, SessionOptions } from '../src/engines/adapter.ts'
import { MockEngineAdapter } from '../src/engines/mock.ts'
import * as registry from '../src/engines/registry.ts'
import { cloudflareAccess } from '../src/http/remote/access.ts'

import { AgyAdapter } from '../src/engines/agy.ts'
import { CodexAdapter } from '../src/engines/codex.ts'
import { defineTool } from '../src/mcp/tools.ts'
import { fixture } from './fixtures/cli.ts'

type Daemon = Awaited<ReturnType<typeof startDaemon>>
const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function stateDir() {
  const path = mkdtempSync(join(tmpdir(), 'core-v5-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

async function start(options: Partial<Parameters<typeof startDaemon>[0]> = {}) {
  const daemon = await startDaemon({ stateDir: options.stateDir ?? stateDir(), port: 0, ...options })
  cleanups.push(daemon.close)
  return daemon
}

function http(daemon: Daemon, path: string, input?: unknown, token?: string) {
  return fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    signal: AbortSignal.timeout(4_000),
    method: input === undefined ? 'GET' : 'POST',
    headers: {
      ...input === undefined ? {} : { 'content-type': 'application/json' },
      ...token ? { 'cf-access-jwt-assertion': token } : {},
    },
    body: input === undefined ? undefined : JSON.stringify(input),
  })
}

test('lists projects case-insensitively and breaks equal names by id', async () => {
  const daemon = await start()
  for (const [id, name] of [['z-botling', 'Botling'], ['zebra', 'Zebra'], ['alpha', 'ALPHA'], ['a-botling', 'botling']]) {
    expect((await socket(daemon, '/api/bots', { id, name })).status).toBe(201)
  }
  const bots = await socket(daemon, '/api/bots')
  const rows = z.array(z.object({ id: z.string(), name: z.string() })).parse(bots.body)
  const ids = ['alpha', 'a-botling', 'z-botling', 'zebra']
  expect(rows.filter(({ id }) => ids.includes(id)).map(({ id }) => id)).toEqual(ids)
})

function socket(daemon: Pick<Daemon, 'socketPath'>, path: string, input?: unknown, host = 'localhost') {
  return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    const payload = JSON.stringify(input)
    const req = request({
      socketPath: daemon.socketPath, path, method: payload === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(4_000),
      headers: { host, ...payload === undefined ? {} :
        { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } },
    }, async (response) => {
      try {
        response.setEncoding('utf8')
        let text = ''
        for await (const chunk of response) text += chunk
        resolve({ status: response.statusCode, body: JSON.parse(text) })
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function subscribe(daemon: Daemon, token?: string) {
  const response = await http(daemon, '/api/events', undefined, token)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  expect(response.headers.get('cache-control')).toBe('no-store')
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  cleanups.push(() => reader.cancel().catch(() => {}))
  let buffer = ''
  return async function next() {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read()
      if (done) throw new Error('SSE closed')
      buffer += value
    }
    const index = buffer.indexOf('\n\n')
    const frame = buffer.slice(0, index)
    buffer = buffer.slice(index + 2)
    return {
      event: frame.match(/^event: (.+)$/m)?.[1],
      data: JSON.parse(frame.match(/^data: (.+)$/m)?.[1] ?? 'null'),
    }
  }
}

const bot = '/api/bots/demo'
const readSnapshot = async (daemon: Daemon, token?: string) =>
  (await http(daemon, bot + '/snapshot', undefined, token)).json()

test('restarts after a process dies and leaves its Unix socket behind', async () => {
  const directory = stateDir()
  const socketPath = join(directory, 'botling.sock')
  const crashed = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { startDaemon } from './src/daemon.ts'
    await startDaemon({ stateDir: process.argv[1], port: 0 })
    process.kill(process.pid, 'SIGKILL')
  `, directory], { cwd: new URL('../', import.meta.url), timeout: 3_000 })
  expect(crashed.error).toBeUndefined()
  expect(crashed.signal).toBe('SIGKILL')
  expect(lstatSync(socketPath).isSocket()).toBe(true)

  const daemon = await start({ stateDir: directory })
  expect((await socket(daemon, '/api/bots', { id: 'demo', name: 'Restarted' })).status).toBe(201)
})

test('refuses a second daemon and leaves the active worker and Unix socket intact', async () => {
  const directory = stateDir()
  const running = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  const daemon = await start({ stateDir: directory, engine: new MockEngineAdapter(() => {
    running.resolve()
    return release.promise
  }) })
  cleanups.push(() => release.resolve('finished'))
  expect((await socket(daemon, '/api/bots', { id: 'demo', name: 'First' })).status).toBe(201)
  expect((await http(daemon, bot + '/workers', { requestId: 'w', task: 'work' })).status).toBe(202)
  await running.promise

  await expect(start({ stateDir: directory })).rejects.toMatchObject({ code: 'EADDRINUSE' })
  expect(await readSnapshot(daemon)).toMatchObject({ workers: [{ status: 'running' }] })
  expect((await socket(daemon, '/api/bots', { id: 'other', name: 'Still active' })).status).toBe(201)
})

test('allows only one of two simultaneous starts for a fresh state directory', async () => {
  const directory = stateDir()
  const results = await Promise.allSettled([start({ stateDir: directory }), start({ stateDir: directory })])
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.find((result) => result.status === 'rejected')).toMatchObject({
    reason: { code: 'EADDRINUSE' },
  })
})

test('refuses a non-socket file at the socket path', async () => {
  const directory = stateDir()
  const socketPath = join(directory, 'botling.sock')
  writeFileSync(socketPath, 'keep')
  await expect(start({ stateDir: directory })).rejects.toThrow('occupied by a non-socket file')
  expect(lstatSync(socketPath).isFile()).toBe(true)
})

test('M22 refuses a state directory with mode 0755', async () => {
  const directory = stateDir()
  chmodSync(directory, 0o755)
  await expect(start({ stateDir: directory })).rejects.toThrow('State directory must be private')
  expect(existsSync(join(directory, 'core.sqlite'))).toBe(false)
})

test('M02 refuses duplicate Access subjects at startup', () => {
  const grant = { subject: 'duplicate', projectIds: ['demo'], permissions: ['reply'] }
  const child = spawnSync(process.execPath, ['src/daemon.ts'], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 3_000,
    env: {
      ...process.env,
      BOTLING_STATE_DIR: stateDir(),
      BOTLING_PORT: '0',
      BOTLING_ACCESS_JSON: JSON.stringify({
        issuer: 'https://fixture.cloudflareaccess.com', audience: 'phase-1',
        grants: [grant, { ...grant, permissions: ['approve'] }],
      }),
    },
  })
  expect(child.error).toBeUndefined()
  expect(child.status).toBe(1)
  expect(child.stderr).toContain('Duplicate Access subject')
})

test('creates a project on Unix socket, dedupes concurrent loopback sends, streams changes and delivers a worker report', async () => {
  const gate = Promise.withResolvers<string>()
  const executeStarted = Promise.withResolvers<string>()
  const daemon = await start({ engine: new MockEngineAdapter((prompt) => {
    executeStarted.resolve(prompt)
    return gate.promise
  }) })
  cleanups.push(() => gate.resolve('cancelled'))
  const nextEvent = await subscribe(daemon)
  expect(await nextEvent()).toMatchObject({ event: 'ready' })

  const project = { id: 'demo', name: 'Phase 1' }
  expect(await socket(daemon, '/api/bots', project)).toEqual({ status: 201, body: project })
  expect(await nextEvent()).toEqual({ event: 'changed', data: { projectIds: ['demo'] } })

  const input = { requestId: 'constructor', text: '你好' }
  const sends = await Promise.all([http(daemon, bot + '/messages', input), http(daemon, bot + '/messages', input)])
  expect(sends.map(({ status }) => status).sort()).toEqual([200, 201])
  const [message, retry] = await Promise.all(sends.map((result) => result.json()))
  expect(retry).toEqual(message)
  expect(await nextEvent()).toMatchObject({ event: 'changed' })
  expect((await http(daemon, bot + '/messages', { ...input, text: 'changed' })).status).toBe(409)

  const task = { requestId: 'task-1', task: 'Verify the vertical slice' }
  expect((await http(daemon, bot + '/workers', task)).status).toBe(202)
  expect(await executeStarted.promise).toBe(task.task)
  expect(await nextEvent()).toMatchObject({ event: 'changed' })
  expect(await readSnapshot(daemon)).toMatchObject({
    project, messages: [message], workers: [{ status: 'running', task: task.task }], approvals: [],
  })
  const duplicate = await http(daemon, bot + '/workers', task)
  expect(duplicate.status).toBe(200)
  const worker = await duplicate.json()
  expect((await http(daemon, bot + '/workers', { ...task, task: 'another task' })).status).toBe(409)

  gate.resolve('Finished once')
  do {
    expect(await nextEvent()).toMatchObject({ event: 'changed' })
  } while ((await readSnapshot(daemon)).workers.length)
  expect(await readSnapshot(daemon)).toMatchObject({
    messages: [message, { role: 'worker', text: 'Finished once', workerId: worker.id }], workers: [],
  })
  daemon.plugins.load({ pluginId: 'fixture', revision: '1.0.0', commands: [{ id: 'summarize' }] },
    new Map([['summarize', (value: unknown) => ({ value })]]))
  await expect(daemon.plugins.dispatch('summarize', message.text)).resolves.toEqual({ value: '你好' })
  const replay = await http(daemon, bot + '/workers', task)
  expect(replay.status).toBe(200)
  expect(await replay.json()).toMatchObject({ id: worker.id, status: 'completed' })
})

test('refuses project settings updates over loopback TCP without changing the project', async () => {
  const dir = stateDir()
  const daemon = await start({ stateDir: dir })
  expect(await socket(daemon, '/api/bots', { id: 'demo', name: 'Original', permissionMode: 'ask' }))
    .toMatchObject({ status: 201 })
  const database = openDatabase(join(dir, 'core.sqlite'))
  try {
    const read = () => database.db.select().from(projects).where(eq(projects.id, 'demo')).get()
    const before = read()
    expect(before).toMatchObject({ name: 'Original', permissionMode: 'ask', cwd: null })
    const response = await fetch(`http://127.0.0.1:${daemon.port}${bot}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Changed', permissionMode: 'full', cwd: dir }),
    })
    expect(response.status).toBe(404)
    expect(read()).toEqual(before)
  } finally { database.close() }
})

test('refuses worker cancellation over loopback TCP without changing the worker', async () => {
  const dir = stateDir()
  const daemon = await start({ stateDir: dir })
  expect(await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })).toMatchObject({ status: 201 })
  const database = openDatabase(join(dir, 'core.sqlite'))
  try {
    const before = database.db.insert(workers).values({
      id: 'queued-worker', projectId: 'demo', requestId: 'queued', status: 'queued', task: 'Stay queued',
    }).returning().get()
    const read = () => database.db.select().from(workers).where(eq(workers.id, before.id)).get()
    const path = bot + '/workers/' + before.id + '/cancel'
    expect((await http(daemon, path, {})).status).toBe(404)
    expect(read()).toEqual(before)
    expect(await socket(daemon, path, {})).toMatchObject({ status: 200 })
    expect(read()).toMatchObject({ status: 'interrupted' })
  } finally { database.close() }
})

test('serves desktop capabilities and persistent writes on the Unix socket with product HTTP disabled', async () => {
  const dir = stateDir()
  const desktop = await start({ stateDir: dir, port: null })
  const daily = await start()
  expect(desktop.port).toBeNull()
  expect(await socket(desktop, '/api/capabilities')).toEqual({ status: 200, body: { desktopProtocol: 1, messageTime: true, messageMeta: true } })
  expect((await http(daily, '/api/capabilities')).status).toBe(404)
  expect(await socket(desktop, '/api/bots', { id: 'demo', name: 'Pilot' })).toMatchObject({ status: 201 })
  expect(await socket(daily, '/api/bots')).toMatchObject({
    status: 200, body: [{ id: 'main' }, { id: 'maintainer' }],
  })
  const input = { requestId: '__proto__', text: '\u0001'.repeat(8192) }
  const original = await socket(desktop, bot + '/messages', input)
  expect(original.status).toBe(201)
  await desktop.close()

  const reopened = await start({ stateDir: dir, port: null })
  expect(await socket(reopened, bot + '/messages', input)).toEqual({ status: 200, body: original.body })
  expect(await socket(reopened, bot + '/snapshot')).toMatchObject({ body: { messages: [original.body] } })
  const { connection: grant } = reopened.coordinatorMcp('demo')
  const client = new Client({ name: 'desktop-pilot-test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(grant.url, {
    requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
  }))
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('app_handoff')
  } finally {
    await client.close()
  }
})

test('runs the desktop CLI sidecar until its parent closes stdin', async () => {
  const dir = stateDir()
  const child = spawn(process.execPath, ['src/daemon.ts', '--desktop'], {
    cwd: new URL('../', import.meta.url),
    env: { PATH: process.env.PATH, BOTLING_STATE_DIR: dir, BOTLING_PORT: 'invalid-in-desktop-mode' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = once(child, 'close')
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })
  const output = createInterface({ input: child.stdout })
  expect(await Promise.race([once(output, 'line'), closed])).toEqual(['Botling core listening on Unix socket'])
  expect(lstatSync(join(dir, 'botling.sock')).isSocket()).toBe(true)
  child.stdin.end()
  expect(await closed).toEqual([0, null])
  expect(existsSync(join(dir, 'botling.sock'))).toBe(false)
})

test('the managed CLI skips unusable grants, enforces project cwd and holds existing routines', async () => {
  const dir = realpathSync.native(stateDir())
  const workspace = join(dir, 'workspace')
  const other = join(dir, 'other')
  const alias = join(dir, 'alias')
  mkdirSync(workspace)
  mkdirSync(other)
  symlinkSync(workspace, alias)
  const grants = { alpha: workspace, beta: alias, gamma: join(dir, 'missing'), delta: other, epsilon: 'relative' }
  const { db, close } = openDatabase(join(dir, 'core.sqlite'))
  db.insert(projects).values(Object.keys(grants).map((id) => ({ id, name: id, cwd: workspace }))).run()
  db.insert(routines).values({ id: 'due', projectId: 'alpha', request_id: 'due', status: 'active',
    kind: 'once', task: 'Hold', at: 1, baseline: 0, createdAt: 0, timezone: 'UTC' }).run()
  close()
  const child = spawn(process.execPath, ['src/daemon.ts', '--desktop'], {
    cwd: new URL('../', import.meta.url),
    env: { PATH: process.env.PATH, BOTLING_STATE_DIR: dir, BOTLING_ENABLE_WATCH: '1',
      BOTLING_WATCH_PROJECTS_JSON: JSON.stringify(grants), BOTLING_WATCH_REQUIRE_PROJECT_CWD: '1',
      BOTLING_PAUSE_ROUTINES_ON_START: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  cleanups.push(async () => { child.kill('SIGKILL'); await closed })
  const output = createInterface({ input: child.stdout })
  const warnings: string[] = []
  createInterface({ input: child.stderr }).on('line', (line) => warnings.push(line))
  expect(await Promise.race([once(output, 'line'), closed])).toEqual(['Botling core listening on Unix socket'])
  const daemon = { socketPath: join(dir, 'botling.sock') }
  const base = '/api/bots'
  expect(await socket(daemon, base + '/alpha/routines'))
    .toMatchObject({ body: { routines: [{ id: 'due', status: 'paused' }] } })
  const watch = { kind: 'watch', request_id: 'check', task: 'Check', cron: '* * * * *', command: 'true' }
  expect(await socket(daemon, base + '/alpha/routines', watch)).toMatchObject({ status: 201 })
  for (const id of ['beta', 'gamma', 'delta', 'epsilon']) {
    expect(await socket(daemon, `${base}/${id}/routines`, watch)).toMatchObject({ status: 403 })
  }
  child.stdin.end()
  expect(await closed).toEqual([0, null])
  expect(warnings).toEqual([
    'Core v5 watch skipped for beta: workspace path is not canonical',
    'Core v5 watch skipped for gamma: workspace is unavailable or not a directory',
    'Core v5 watch skipped for epsilon: expected an absolute workspace path',
  ])
})

test.each(['malformed', 'relative', 'missing'] as const)(
  'a non-strict CLI allowlist fails closed for a %s configuration', async (kind) => {
    const dir = realpathSync.native(stateDir())
    const { db, close } = openDatabase(join(dir, 'core.sqlite'))
    db.insert(projects).values({ id: 'alpha', name: 'Alpha', cwd: dir }).run()
    close()
    const raw = kind === 'malformed' ? '{' : JSON.stringify({ alpha: kind === 'relative' ? 'relative' : join(dir, 'missing') })
    const child = spawn(process.execPath, ['src/daemon.ts', '--desktop'], {
      cwd: new URL('../', import.meta.url),
      env: { PATH: process.env.PATH, BOTLING_STATE_DIR: dir, BOTLING_ENABLE_WATCH: '1', BOTLING_WATCH_PROJECTS_JSON: raw },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const closed = once(child, 'close')
    cleanups.push(async () => { child.kill('SIGKILL'); await closed })
    const output = createInterface({ input: child.stdout })
    const warnings: string[] = []
    createInterface({ input: child.stderr }).on('line', (line) => warnings.push(line))
    const first = await Promise.race([once(output, 'line'), closed])
    if (kind === 'malformed') {
      expect(first).toEqual([1, null])
      expect(warnings).toContain('Botling core command failed: "Invalid BOTLING_WATCH_PROJECTS_JSON configuration"')
      return
    }
    expect(first).toEqual(['Botling core listening on Unix socket'])
    const daemon = { socketPath: join(dir, 'botling.sock') }
    const watch = { kind: 'watch', request_id: 'check', task: 'Check', cron: '* * * * *', command: 'true' }
    expect(await socket(daemon, '/api/bots/alpha/routines', watch)).toMatchObject({ status: 403 })
    child.stdin.end()
    expect(await closed).toEqual([0, null])
  },
)

test('serves the SSH CLI over a private Unix socket after stdin closes and removes it on SIGTERM', async () => {
  const dir = stateDir()
  const socketPath = join(dir, 'botling.sock')
  const child = spawn(process.execPath, ['src/daemon.ts', '--ssh'], {
    cwd: new URL('../', import.meta.url),
    env: { PATH: process.env.PATH, BOTLING_STATE_DIR: dir, BOTLING_PORT: 'invalid-in-ssh-mode',
      BOTLING_ACCESS_JSON: 'invalid-in-ssh-mode' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = once(child, 'close')
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })
  child.stdin.end()
  const output = createInterface({ input: child.stdout })
  expect(await Promise.race([once(output, 'line'), closed])).toEqual(['Botling core listening on Unix socket'])
  expect(lstatSync(socketPath).mode & 0o777).toBe(0o600)
  expect(await socket({ socketPath }, '/api/capabilities')).toEqual({
    status: 200, body: { desktopProtocol: 1, coordinator: true, liveSteps: true, sshUnix: true, messageTime: true,
      messageMeta: true },
  })
  expect(await socket({ socketPath }, '/api/bots', undefined, 'untrusted.example')).toMatchObject({ status: 403 })
  expect(await socket({ socketPath }, '/api/bots', { id: 'demo', name: 'Remote' })).toMatchObject({ status: 201 })
  child.kill('SIGTERM')
  expect(await closed).toEqual([0, null])
  expect(existsSync(socketPath)).toBe(false)
  const loopback = await start({ sshUnix: true })
  expect(await socket(loopback, '/api/capabilities')).toEqual({ status: 200, body: { desktopProtocol: 1, messageTime: true, messageMeta: true } })
})

test('refuses an existing shared socket without probing or replacing it', async () => {
  const daemon = await start()
  const before = lstatSync(daemon.socketPath)
  chmodSync(daemon.socketPath, 0o666)
  await expect(start({ stateDir: dirname(daemon.socketPath) })).rejects.toThrow('State socket must be private')
  expect(lstatSync(daemon.socketPath).ino).toBe(before.ino)
  expect(await socket(daemon, '/api/bots')).toMatchObject({
    status: 200, body: [{ id: 'main' }, { id: 'maintainer' }],
  })
})

test('refuses an existing socket owned by a different uid and leaves it intact', async () => {
  const daemon = await start()
  const before = lstatSync(daemon.socketPath)
  // Let the directory check see the real uid, then simulate a different owner for the socket check.
  const getuid = vi.spyOn(process, 'getuid').mockReturnValueOnce(before.uid).mockReturnValue(before.uid + 1)
  try {
    await expect(start({ stateDir: dirname(daemon.socketPath) })).rejects.toThrow('State socket must be private')
    expect(lstatSync(daemon.socketPath).ino).toBe(before.ino)
  } finally {
    getuid.mockRestore()
  }
})

test('persists project, deduplication and terminal worker states across daemon restart', async () => {
  const directory = stateDir()
  const first = await start({ stateDir: directory })
  expect((await http(first, '/api/bots', { id: 'demo', name: 'Persistent' })).status).toBe(201)
  const input = { requestId: 'persist', text: 'one row' }
  const original = await http(first, bot + '/messages', input)
  expect(original.status).toBe(201)
  const message = await original.json()
  await first.close()

  const database = openDatabase(join(directory, 'core.sqlite'))
  try {
    database.db.insert(workers).values([
      { id: 'cut', projectId: 'demo', requestId: 'cut', task: 'may have run', status: 'running' },
      { id: 'waiting', projectId: 'demo', requestId: 'waiting', task: 'queued task', status: 'queued' },
    ]).run()
  } finally {
    database.close()
  }

  const executed: string[] = []
  const engine = new MockEngineAdapter((prompt) => {
    executed.push(prompt)
    return 'Recovered queue'
  })
  const startSession = engine.start.bind(engine)
  const socketAtRecovery: boolean[] = []
  vi.spyOn(engine, 'start').mockImplementation((options) => {
    socketAtRecovery.push(existsSync(first.socketPath))
    return startSession(options)
  })
  const second = await start({ stateDir: directory, engine })
  expect(socketAtRecovery).toEqual([false])
  const replay = await http(second, bot + '/messages', input)
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual(message)
  const aborted = await http(second, bot + '/workers', { requestId: 'cut', task: 'may have run' })
  expect(aborted.status).toBe(200)
  expect(await aborted.json()).toMatchObject({ status: 'failed' })
  expect(await readSnapshot(second)).toMatchObject({
    messages: [message, { text: 'Recovered queue', workerId: 'waiting' }], workers: [],
  })
  expect(executed).toEqual(['queued task'])
})

test('loopback local mode rejects other origins, invalid hosts and oversized or non-JSON requests', async () => {
  const daemon = await start()
  const url = `http://127.0.0.1:${daemon.port}`
  const project = { id: 'demo', name: 'Local' }
  expect((await socket(daemon, '/api/bots', project, 'other.example')).status).toBe(403)
  expect((await fetch(url + '/api/bots', {
    method: 'POST', body: JSON.stringify(project),
    headers: { origin: 'https://other.example', 'content-type': 'application/json' },
  })).status).toBe(403)
  expect((await fetch(url + '/api/bots', { method: 'POST', body: JSON.stringify(project) })).status).toBe(415)
  expect((await http(daemon, '/api/bots', project)).status).toBe(201)
  expect((await http(daemon, bot + '/messages', { requestId: 'huge', text: '字'.repeat(23_000) })).status).toBe(413)
  const largest = { requestId: 'x'.repeat(64), text: '\u0000'.repeat(8_192) }
  expect((await http(daemon, bot + '/messages', largest)).status).toBe(201)
})

test('Access enforces JWT claims, projects, stored card kind and version, with separate reply and approval grants', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const wrongKey = (await generateKeyPair('RS256')).privateKey
  const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture' }] })
  const issuer = 'https://fixture.cloudflareaccess.com'
  const audience = 'phase-1'
  const access = cloudflareAccess({
    issuer, audience,
    grants: [
      { subject: 'replier', projectIds: ['demo'], permissions: ['reply'] },
      { subject: 'approver', projectIds: ['demo'], permissions: ['approve'] },
      { subject: 'second-approver', projectIds: ['demo'], permissions: ['approve'] },
      { subject: 'other', projectIds: ['other'], permissions: ['reply', 'approve'] },
    ],
  }, jwks)
  const jwt = (subject: string, options: {
    aud?: string; iss?: string; exp?: string | number; type?: string; signWith?: typeof privateKey
  } = {}) => new SignJWT({ type: options.type ?? 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setSubject(subject)
    .setIssuer(options.iss ?? issuer).setAudience(options.aud ?? audience)
    .setExpirationTime(options.exp ?? '2m').sign(options.signWith ?? privateKey)

  const daemon = await start({ access })
  const invalid = await Promise.all([
    jwt('replier', { aud: 'other' }), jwt('replier', { iss: 'https://other.example' }),
    jwt('replier', { exp: 1 }), jwt('replier', { signWith: wrongKey }),
    jwt('replier', { type: 'org' }), jwt('__proto__'),
  ])
  for (const token of [undefined, 'bad', ...invalid]) {
    expect((await http(daemon, '/api/events', undefined, token)).status).toBe(401)
  }
  const reply = await jwt('replier')
  const approve = await jwt('approver')
  const other = await jwt('other')
  const secondApprover = await jwt('second-approver')
  expect((await http(daemon, '/api/bots', { id: 'demo', name: 'Remote' }, reply)).status).toBe(403)
  expect((await socket(daemon, '/api/bots', { id: 'demo', name: 'Remote' })).status).toBe(201)
  expect((await socket(daemon, '/api/bots', { id: 'other', name: 'Private' })).status).toBe(201)
  expect((await http(daemon, bot + '/snapshot', undefined, other)).status).toBe(404)
  expect((await http(daemon, bot + '/workers', { requestId: 'w', task: 'blocked' }, reply)).status).toBe(403)
  expect((await http(daemon, bot + '/approvals', { kind: 'approve', prompt: 'blocked' }, approve)).status).toBe(403)

  const readEvents = await subscribe(daemon, reply)
  expect(await readEvents()).toMatchObject({ event: 'ready' })
  const msg = { requestId: 'm', text: 'allowed' }
  expect((await http(daemon, bot + '/messages', msg, approve)).status).toBe(403)
  expect((await http(daemon, '/api/bots/other/messages', msg, other)).status).toBe(201)
  expect((await http(daemon, bot + '/messages', msg, reply)).status).toBe(201)
  expect(await readEvents()).toEqual({ event: 'changed', data: { projectIds: ['demo'] } })

  const approvalCard = await socket(daemon, bot + '/approvals', { kind: 'approve', prompt: 'Allow?' })
  const replyCard = await socket(daemon, bot + '/approvals', { kind: 'reply', prompt: 'What should we do?' })
  expect([approvalCard.status, replyCard.status]).toEqual([201, 201])
  const cardPath = ({ id }: { id: string }) => '/api/approvals/' + id
  const yes = { kind: 'approve', version: 1, decision: 'allow' }
  const answer = { kind: 'reply', version: 1, text: 'Proceed' }
  const approvalPath = cardPath(approvalCard.body as { id: string })
  const replyPath = cardPath(replyCard.body as { id: string })
  expect((await http(daemon, approvalPath, yes, reply)).status).toBe(403)
  expect((await http(daemon, replyPath, answer, approve)).status).toBe(403)
  expect((await http(daemon, approvalPath, yes, other)).status).toBe(404)
  expect((await http(daemon, approvalPath, answer, reply)).status).toBe(403)
  expect((await http(daemon, approvalPath, answer, approve)).status).toBe(400)
  expect((await http(daemon, approvalPath, { ...yes, version: undefined }, approve)).status).toBe(400)
  expect((await http(daemon, approvalPath, { ...yes, version: 2 }, approve)).status).toBe(409)
  expect((await readSnapshot(daemon, reply)).approvals).toHaveLength(2)

  for (const result of await Promise.all([
    http(daemon, approvalPath, yes, approve), http(daemon, approvalPath, yes, approve),
  ])) {
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ version: 2 })
  }
  // M14: the other actor can resolve this kind of card, but cannot replay its resolution.
  const secondCard = await socket(daemon, bot + '/approvals', { kind: 'approve', prompt: 'Another decision?' })
  expect(secondCard.status).toBe(201)
  expect((await http(daemon, cardPath(secondCard.body as { id: string }), yes, secondApprover)).status).toBe(200)
  expect((await http(daemon, approvalPath, yes, secondApprover)).status).toBe(409)
  // M16: even the original actor needs the original request version.
  expect((await http(daemon, approvalPath, { ...yes, version: 2 }, approve)).status).toBe(409)
  expect((await http(daemon, approvalPath, { ...yes, decision: 'deny' }, approve)).status).toBe(409)
  expect((await http(daemon, replyPath, answer, reply)).status).toBe(200)
  expect((await readSnapshot(daemon, reply)).approvals).toEqual([])
})

test('M12/M13 closes an idle Access event stream when its JWT expires', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture' }] })
  const issuer = 'https://fixture.cloudflareaccess.com'
  const audience = 'phase-1'
  const access = cloudflareAccess({
    issuer, audience, grants: [{ subject: 'reader', projectIds: ['demo'], permissions: [] }],
  }, keys)
  const daemon = await start({ access })
  const expires = Math.ceil(Date.now() / 1_000) + 1
  const token = await new SignJWT({ type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setSubject('reader')
    .setIssuer(issuer).setAudience(audience).setExpirationTime(expires).sign(privateKey)
  const next = await subscribe(daemon, token)
  expect(await next()).toMatchObject({ event: 'ready' })
  await expect(next()).rejects.toThrow('SSE closed')
  expect(Date.now()).toBeGreaterThanOrEqual(expires * 1_000)
})

test.each(['codex', 'agy'] as const)('dispatches %s through the daemon and scoped MCP server', async (engine) => {
  const directory = stateDir()
  const daemon = await start({
    stateDir: directory,
    engines: [new CodexAdapter(fixture('codex')), new AgyAdapter(fixture('agy'))],
    pluginRoots: { builtin: undefined },
  })
  const events = await subscribe(daemon)
  await events()
  expect((await http(daemon, '/api/bots', { id: 'demo', name: 'MCP' })).status).toBe(201)
  expect(() => daemon.coordinatorMcp('missing')).toThrow('scope')
  const { connection, revoke } = daemon.coordinatorMcp('demo')
  expect(connection.url.port).not.toBe(String(daemon.port))
  expect((await fetch(`http://127.0.0.1:${daemon.port}/mcp`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + connection.token },
  })).status).toBe(404)
  expect((await fetch(new URL('/api/bots', connection.url), {
    headers: { Authorization: 'Bearer ' + connection.token },
  })).status).toBe(404)
  const connect = () => new StreamableHTTPClientTransport(connection.url, {
    requestInit: { headers: { Authorization: 'Bearer ' + connection.token } },
  })
  const client = new Client({ name: 'coordinator fixture', version: '1' })
  cleanups.push(() => client.close())
  await client.connect(connect())

  const run = vi.fn(({ text }: { text: string }) => ({ text }))
  const read = defineTool('Project note', ['coordinator'], z.strictObject({ text: z.string().max(16) }), run)
  const plugin = (revision: string) => ({ pluginId: 'fixture', revision, mcp: { tools: [{ id: 'fixture.note' }] } })
  daemon.plugins.load(plugin('1.0.0'), new Map(), new Map([['fixture.note', read]]))
  expect(() => daemon.plugins.load({ pluginId: 'reserved', revision: '1.0.0',
    mcp: { tools: [{ id: 'app_handoff' }] } }, new Map(), new Map([['app_handoff', read]]))).toThrow()
  for (const id of ['html_preview', 'html_render']) {
    expect(() => daemon.plugins.load({ pluginId: 'reserved', revision: '1.0.0',
      mcp: { tools: [{ id }] } }, new Map(), new Map([[id, read]]))).toThrow()
  }
  const list = await client.listTools()
  expect(list.tools.map(({ name }) => name)).toEqual([
    'app_handoff', 'app_send_message', 'app_cancel_task', 'app_workers_list',
    'html_preview', 'html_render', 'app_routines', 'fixture.note',
  ])
  expect(list.tools.find(({ name }) => name === 'fixture.note')?.inputSchema).toMatchObject({
    type: 'object', required: ['text'], additionalProperties: false, properties: { text: { maxLength: 16 } },
  })
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
  expect(await call('fixture.note', { text: 'x', extra: true })).toMatchObject({ isError: true })
  expect(await call('constructor', {})).toMatchObject({ isError: true })
  const wrongRole = await call('app_task_checkpoint', { requestId: 'x', text: 'not a worker' })
  expect(wrongRole).toMatchObject({ isError: true })
  expect(run).not.toHaveBeenCalled()
  expect(await call('fixture.note', { text: 'valid' })).toMatchObject({ content: [{ text: '{"text":"valid"}' }] })
  daemon.plugins.load(plugin('2.0.0'), new Map(), new Map([['fixture.note',
    defineTool('Worker note', ['worker'], z.strictObject({ text: z.string() }), run)]]))
  expect(await call('fixture.note', { text: 'blocked' })).toMatchObject({ isError: true })
  expect(run).toHaveBeenCalledTimes(1)

  const task = { requestId: 'handoff', engine, task: 'use mcp' }
  expect(await call('app_handoff', { ...task, projectId: 'other' })).toMatchObject({ isError: true })
  expect(await call('app_handoff', task)).not.toHaveProperty('isError')
  expect(await call('app_handoff', task)).not.toHaveProperty('isError')
  expect(await call('app_handoff', { ...task, engine: 'mock' })).toMatchObject({ isError: true })
  while (!(await readSnapshot(daemon)).messages.length) await events()
  expect(await readSnapshot(daemon)).toMatchObject({
    messages: [{ text: 'checkpoint stored' }], workers: [], halted: false,
  })
  expect((await http(daemon, bot + '/workers', task)).status).toBe(200)
  const db = openDatabase(join(directory, 'core.sqlite'))
  try {
    expect(db.db.select().from(workers).all()).toMatchObject([{ engine, status: 'completed', exitPending: false }])
    expect(db.db.select().from(workerCheckpoints).all()).toMatchObject([{ text: 'progress' }])
  } finally {
    db.close()
  }

  expect((await fetch(connection.url, { method: 'POST' })).status).toBe(401)
  expect((await fetch(connection.url, { method: 'POST', headers: {
    Origin: 'https://other.example', Authorization: 'Bearer ' + connection.token,
  } })).status).toBe(403)
  revoke()
  await expect(client.listTools()).rejects.toThrow()
})

test('native approval waits for the existing daemon approval endpoint', async () => {
  const daemon = await start({ engines: [new CodexAdapter(fixture('codex'))] })
  const events = await subscribe(daemon)
  await events()
  await http(daemon, '/api/bots', { id: 'demo', name: 'Approve' })
  const task = { requestId: 'approval', engine: 'codex', task: 'request permission' }
  expect((await http(daemon, bot + '/workers', task)).status).toBe(202)
  let snapshot = await readSnapshot(daemon)
  while (!snapshot.approvals.length) {
    await events()
    snapshot = await readSnapshot(daemon)
  }
  const [card] = snapshot.approvals
  expect(snapshot.messages).toEqual([])
  expect((await http(daemon, '/api/approvals/' + card.id, {
    kind: 'approve', version: 1, decision: 'allow',
  })).status).toBe(200)
  while (!(await readSnapshot(daemon)).messages.length) await events()
  expect(await readSnapshot(daemon)).toMatchObject({ approvals: [], messages: [{ text: 'approved' }] })
})

test('Codex declines an approval for a different turn without creating an approval card', async () => {
  const daemon = await start({ engines: [new CodexAdapter(fixture('codex'))] })
  const events = await subscribe(daemon)
  await events()
  expect((await http(daemon, '/api/bots', { id: 'demo', name: 'Approve' })).status).toBe(201)
  const task = { requestId: 'stale-approval', engine: 'codex', task: 'request stale permission' }
  expect((await http(daemon, bot + '/workers', task)).status).toBe(202)
  let snapshot = await readSnapshot(daemon)
  while (!snapshot.messages.length && !snapshot.approvals.length) {
    await events()
    snapshot = await readSnapshot(daemon)
  }
  expect(snapshot.approvals).toEqual([])
  expect(snapshot.messages).toMatchObject([{ text: 'approval decision: decline' }])
})

test('snapshot reports a halted queue and restart preserves the unconfirmed native exit', async () => {
  const directory = stateDir()
  const db = openDatabase(join(directory, 'core.sqlite'))
  try {
    const daemon = await start({ stateDir: directory })
    await http(daemon, '/api/bots', { id: 'demo', name: 'Halt' })
    await daemon.close()
    db.db.insert(workers).values([
      { id: 'uncertain', projectId: 'demo', requestId: 'uncertain', task: 'first', status: 'running',
        engine: 'codex', exitPending: true },
      { id: 'queued', projectId: 'demo', requestId: 'queued', task: 'next', status: 'queued' },
    ]).run()
    const restarted = await start({ stateDir: directory })
    expect(await readSnapshot(restarted)).toMatchObject({ halted: true, workers: [{ id: 'queued', status: 'queued' }] })
  } finally {
    db.close()
  }
})

test('desktop coordinator dedupes sends and resumes a completed session after restart', async () => {
  const adapter = new MockEngineAdapter((prompt) => 'Answer ' + prompt)
  const startSession = vi.spyOn(adapter, 'start')
  const resumeSession = vi.spyOn(adapter, 'resume')
  const dir = stateDir()
  const options = { stateDir: dir, coordinatorEngine: 'mock', engine: adapter } as const
  const first = await start(options)
  await http(first, '/api/bots', { id: 'demo', name: 'Demo' })
  const events = await subscribe(first)
  await events()
  const payload = { requestId: 'one', text: 'first' }
  const results = await Promise.all([socket(first, bot + '/messages', payload), socket(first, bot + '/messages', payload)])
  expect(results.map(({ status }) => status).sort()).toEqual([200, 201])
  expect(results[0].body).toEqual(results[1].body)
  expect((await socket(first, bot + '/messages', { ...payload, text: 'different' })).status).toBe(409)
  while (!(await readSnapshot(first)).messages.some(({ role }: { role: string }) => role === 'coordinator')) await events()
  expect(startSession).toHaveBeenCalledTimes(1)
  const session = (await startSession.mock.results[0].value).id
  await first.close()
  const second = await start(options)
  const resumed = await subscribe(second)
  await resumed()
  expect((await socket(second, bot + '/messages', payload)).status).toBe(200)
  await socket(second, bot + '/messages', { requestId: 'two', text: 'second' })
  while ((await readSnapshot(second)).messages.length < 4) await resumed()
  // MockEngineAdapter.start also delegates to resume; only the second call reuses a durable ID.
  expect(resumeSession.mock.calls.map(([id]) => id)).toEqual([session, session])
  expect(await readSnapshot(second)).toMatchObject({ messages: [
    { role: 'user', text: 'first' }, { role: 'coordinator', text: 'Answer first' },
    { role: 'user', text: 'second' }, { role: 'coordinator', text: 'Answer second' },
  ] })
})

test('coordinator cancellation is project scoped and waits for group exit before starting the queue', async () => {
  const stopped = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const prompts: string[] = []
  const adapter = new MockEngineAdapter((prompt) => {
    prompts.push(prompt)
    return prompt === 'first' ? new Promise(() => {}) : prompt
  })
  const original = adapter.start.bind(adapter)
  vi.spyOn(adapter, 'start').mockImplementation(async (options) => {
    if (prompts.length) return original(options)
    return {
      id: 'first-session',
      async turn(prompt, signal, emit) {
        prompts.push(prompt)
        emit({ type: 'textDelta', text: 'partial' })
        emit({ type: 'toolCall', id: 'tool', name: 'example', phase: 'started' })
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        return { status: 'interrupted' }
      },
      async interrupt() {},
      async stop() { stopped.resolve(); await release.promise },
    }
  })
  const daemon = await start({ coordinatorEngine: 'mock', engine: adapter })
  cleanups.push(() => release.resolve())
  await http(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  await http(daemon, '/api/bots', { id: 'other', name: 'Other' })
  const events = await subscribe(daemon)
  await events()
  const send = await http(daemon, bot + '/messages', { requestId: 'one', text: 'first' })
  const { id: messageId } = await send.json()
  while ((await readSnapshot(daemon)).coordinator.live?.text !== 'partial') await events()
  expect((await readSnapshot(daemon)).coordinator.live.tool).toBe('example')
  const queued = await http(daemon, bot + '/messages', { requestId: 'two', text: 'second' })
  expect(queued.status).toBe(201)
  const { id: queuedId } = await queued.json()
  expect((await http(daemon, '/api/bots/other/turns/cancel', { messageId })).status).toBe(404)
  expect((await http(daemon, '/api/bots/other/turns/cancel', { messageId: queuedId })).status).toBe(404)
  expect((await readSnapshot(daemon)).coordinator.recent[0]).toEqual({ messageId: queuedId, status: 'queued' })
  expect((await http(daemon, bot + '/turns/cancel', { messageId })).status).toBe(200)
  await stopped.promise
  expect(prompts).toEqual(['first'])
  expect((await readSnapshot(daemon)).coordinator.recent).toMatchObject([
    { status: 'queued' }, { status: 'running' },
  ])
  release.resolve()
  while (!(await readSnapshot(daemon)).messages.some(({ role }: { role: string }) => role === 'coordinator')) {
    await events()
  }
  expect(prompts).toEqual(['first', 'second'])
  expect((await http(daemon, bot + '/turns/cancel', { messageId })).status).toBe(200)
})

test('a rejected coordinator stop persists the unconfirmed exit and halts its queue across restart', async () => {
  const dir = stateDir()
  const release = Promise.withResolvers<string>()
  const run = vi.fn((prompt: string) => prompt === 'first' ? release.promise : prompt)
  const adapter = new MockEngineAdapter(run)
  const original = adapter.start.bind(adapter)
  const stop = vi.fn(async () => { throw new Error('Exit unconfirmed') })
  const startSession = vi.spyOn(adapter, 'start').mockImplementationOnce(async (options) => ({
    ...await original(options), stop,
  }))
  const options = { stateDir: dir, coordinatorEngine: 'mock', engine: adapter } as const
  const daemon = await start(options)
  cleanups.push(() => release.resolve('first'))
  expect((await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })).status).toBe(201)
  const events = await subscribe(daemon)
  await events()
  const send = async (text: string) => {
    const created = await socket(daemon, bot + '/messages', { requestId: text, text })
    expect(created.status).toBe(201)
    return z.object({ id: z.int() }).parse(created.body).id
  }
  const firstId = await send('first')
  const secondId = await send('second')
  const queued = { messageId: secondId, status: 'queued' }
  expect((await readSnapshot(daemon)).coordinator.recent).toEqual([
    queued, { messageId: firstId, status: 'running' },
  ])
  release.resolve('first')
  let view = (await readSnapshot(daemon)).coordinator
  while (!view.halted && view.recent[0].status === 'queued') {
    await events()
    view = (await readSnapshot(daemon)).coordinator
  }
  const halted = { halted: true, recent: [queued, { messageId: firstId, status: 'failed' }] }
  expect(view).toMatchObject(halted)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(startSession).toHaveBeenCalledTimes(1)
  const database = openDatabase(join(dir, 'core.sqlite'))
  try {
    expect(database.db.select().from(coordinatorTurns).all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: firstId, projectId: 'demo', status: 'failed', exitPending: true }),
      expect.objectContaining({ messageId: secondId, projectId: 'demo', status: 'queued', exitPending: false }),
    ]))
  } finally { database.close() }
  await daemon.close()
  const restarted = await start(options)
  expect((await readSnapshot(restarted)).coordinator).toMatchObject(halted)
  expect(startSession).toHaveBeenCalledTimes(1)
  expect(run.mock.calls).toEqual([['first', expect.any(AbortSignal)]])
})

test('frame asset and call routes bind exact active revision, slot, project and instance', async () => {
  const daemon = await start()
  await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  await socket(daemon, '/api/bots', { id: 'other', name: 'Other' })
  const revision = daemon.plugins.list().find(({ pluginId }) => pluginId === 'pilot-sample')!.revision
  const path = `/api/plugins/pilot-sample/revisions/${revision}/assets/`
  function asset(file: string) {
    return new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = request({ socketPath: daemon.socketPath, path: path + file, headers: { host: 'localhost' } }, async (res) => {
        try {
          let body = ''
          for await (const chunk of res) body += chunk
          resolve({ status: res.statusCode, body })
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.end()
    })
  }
  expect(await asset('frame.html')).toMatchObject({ status: 200, body: expect.stringContaining('frame.js') })
  expect(await asset('frame.js')).toMatchObject({ status: 200 })
  for (const file of ['manifest.json', 'index.ts', '../frame.html', '%2e%2e/frame.html', 'missing.html']) {
    expect(await asset(file)).toMatchObject({ status: 404 })
  }
  expect((await http(daemon, path + 'frame.html')).status).toBe(404)
  const route = '/api/plugins/frame-call'
  const call = {
    pluginId: 'pilot-sample', revision, projectId: 'demo', slot: 'tabs',
    contribution: 'pilot-sample.tab', command: 'pilot-sample.inspect', params: null,
  }
  expect(await socket(daemon, route, call)).toEqual({ status: 200, body: { projectId: 'demo', instance: null } })
  expect((await http(daemon, route, call)).status).toBe(404)
  expect((await socket(daemon, route, { ...call, revision: '1.0.0' })).status).toBe(409)
  expect((await socket(daemon, route, { ...call, projectId: 'missing' })).status).toBe(404)
  expect((await socket(daemon, route, { ...call, command: 'report.build' })).status).toBe(404)
  expect((await socket(daemon, route, { ...call, params: { projectId: 'other' } })).status).toBe(422)
  expect((await socket(daemon, route, { ...call, instance: 'fake' })).status).toBe(404)
  const record = { slot: 'pinItems', contribution: 'pilot-sample.pin', id: 'pin', pluginId: call.pluginId,
    revision, fallback: 'Saved pin', data: { text: 'Pin' } }
  expect((await socket(daemon, bot + '/frame-records', record)).status).toBe(201)
  expect((await socket(daemon, bot + '/frame-records', record)).status).toBe(409)
  const pin = { ...call, slot: record.slot, contribution: record.contribution, instance: record.id }
  expect(await socket(daemon, route, pin)).toEqual({ status: 200, body: { projectId: 'demo', instance: 'pin' } })
  expect((await socket(daemon, route, { ...pin, projectId: 'other' })).status).toBe(404)
  expect(await socket(daemon, bot + '/snapshot')).toMatchObject({ body: { pins: [record] } })
  expect(await readSnapshot(daemon)).not.toHaveProperty('pins')
  const removal = bot + '/frame-records/remove'
  expect((await http(daemon, removal, { id: 'pin' })).status).toBe(404)
  expect((await socket(daemon, removal, { id: 'missing' })).status).toBe(404)
  expect((await socket(daemon, removal, { id: 'pin', slot: 'chatCards' })).status).toBe(400)
  expect((await socket(daemon, removal, { id: 'pin' })).status).toBe(200)
  expect((await socket(daemon, removal, { id: 'pin' })).status).toBe(404)
  expect((await socket(daemon, route, pin)).status).toBe(404)
  expect((await socket(daemon, bot + '/frame-records', record)).status).toBe(409)
  expect((await socket(daemon, bot + '/snapshot')).body).not.toHaveProperty('pins')
})

test('frame record add and remove refuse malformed, foreign and contract-breaking input', async () => {
  const directory = stateDir()
  const daemon = await start({ stateDir: directory })
  await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  await socket(daemon, '/api/bots', { id: 'other', name: 'Other' })
  const seeded = await socket(daemon, bot + '/messages', { requestId: 'seed', text: 'seed' })
  const messageId = z.object({ id: z.int() }).parse(seeded.body).id
  const foreign = await socket(daemon, '/api/bots/other/messages', { requestId: 'seed', text: 'foreign' })
  const foreignId = z.object({ id: z.int() }).parse(foreign.body).id
  const revision = daemon.plugins.list().find(({ pluginId }) => pluginId === 'pilot-sample')!.revision
  const records = bot + '/frame-records'
  const removal = records + '/remove'
  const base = { pluginId: 'pilot-sample', revision }
  const card = { ...base, slot: 'chatCards', contribution: 'pilot-sample.card', id: 'card', messageId,
    fallback: 'A card', data: { text: 'Card note', n: 1, tags: ['a', 'b'] } }
  const pin = { ...base, slot: 'pinItems', contribution: 'pilot-sample.pin', id: 'pin', fallback: 'A pin', data: { text: 'Pin' } }
  const status = async (input: unknown, path = records) => (await socket(daemon, path, input)).status

  // Add: the slot/messageId pairing, project scope, sizes, identifiers and unknown keys.
  expect(await status({ ...pin, messageId })).toBe(400)
  const { messageId: _omitted, ...withoutMessage } = card
  expect(await status(withoutMessage)).toBe(400)
  expect(await status({ ...card, messageId: foreignId })).toBe(404)
  expect(await status({ ...card, messageId: 0 })).toBe(400)
  expect(await status({ ...card, messageId: 1.5 })).toBe(400)
  expect(await status({ ...pin, slot: 'tabs' })).toBe(400)
  expect(await status({ ...pin, extra: true })).toBe(400)
  expect(await status({ ...pin, fallback: '' })).toBe(400)
  expect(await status({ ...pin, fallback: 'x'.repeat(8193) })).toBe(400)
  for (const id of ['', 'a/b', 'a b', 'x'.repeat(65), 7]) expect(await status({ ...pin, id }), String(id)).toBe(400)
  expect(await status({ ...pin, pluginId: 'No Spaces' })).toBe(400)
  expect(await status({ ...pin, revision: '../x' })).toBe(400)
  expect(await status({ ...pin, data: 'x'.repeat(2047) })).toBe(400)
  expect(await status({ ...pin, id: 'edge', data: 'x'.repeat(2046) })).toBe(201)
  expect(await status(pin, '/api/bots/missing/frame-records')).toBe(404)
  expect((await http(daemon, records, pin)).status).toBe(404)
  expect((await socket(daemon, records, pin, 'example.com')).status).toBe(403)
  expect((await readSnapshot(daemon)).pins).toBeUndefined()

  // A card's own data is kept exactly when it is pinned on the same plugin's pin contribution.
  expect(await status(card)).toBe(201)
  expect(await status(pin)).toBe(201)
  const pinned = { ...pin, id: 'card-pin', data: card.data, fallback: card.fallback }
  expect(await status(pinned)).toBe(201)
  const snapshot = (await socket(daemon, bot + '/snapshot')).body as { pins: Record<string, unknown>[]; cards: Record<string, unknown>[] }
  expect(snapshot.cards).toMatchObject([{ id: 'card', data: card.data }])
  expect(snapshot.pins.find(({ id }) => id === 'card-pin')).toMatchObject({ pluginId: 'pilot-sample', revision, data: card.data })

  // Contract limit: a pin record is only callable on a contribution the plugin declares for pinItems.
  const route = '/api/plugins/frame-call'
  const call = { ...base, projectId: 'demo', command: 'pilot-sample.inspect', params: null }
  expect(await socket(daemon, route, { ...call, slot: 'pinItems', contribution: 'pilot-sample.pin', instance: 'card-pin' }))
    .toEqual({ status: 200, body: { projectId: 'demo', instance: 'card-pin' } })
  expect(await status({ ...pin, id: 'wrong', contribution: 'pilot-sample.card' })).toBe(201)
  expect((await socket(daemon, route, { ...call, slot: 'pinItems', contribution: 'pilot-sample.card', instance: 'wrong' })).status)
    .toBe(404)
  expect(await status({ ...pin, id: 'foreign', pluginId: 'no-such-plugin' })).toBe(201)
  expect((await socket(daemon, route, { ...call, pluginId: 'no-such-plugin', slot: 'pinItems',
    contribution: 'pilot-sample.pin', instance: 'foreign' })).status).toBe(409)

  // Remove: only the local operator, only a pin of this project, and only once.
  for (const body of [{}, { id: '' }, { id: 'a/b' }, { id: 'x'.repeat(65) }, { id: 7 }, { id: 'pin', extra: 1 }, [], null, 'pin']) {
    expect(await status(body, removal), JSON.stringify(body)).toBe(400)
  }
  expect((await http(daemon, removal, { id: 'pin' })).status).toBe(404)
  expect(await status({ id: 'pin' }, '/api/bots/missing/frame-records/remove')).toBe(404)
  expect(await status({ id: 'pin' }, '/api/bots/other/frame-records/remove')).toBe(404)
  expect(await status({ id: 'card' }, removal)).toBe(404)
  expect(await status({ id: 'Pin' }, removal)).toBe(404)
  const kept = (await socket(daemon, bot + '/snapshot')).body as { pins: { id: string }[]; cards: { id: string }[] }
  expect(kept.cards.map(({ id }) => id)).toEqual(['card'])
  expect(kept.pins.map(({ id }) => id)).toContain('pin')

  expect(await status({ id: 'pin' }, removal)).toBe(200)
  expect(await status({ id: 'pin' }, removal)).toBe(404)
  const after = (await socket(daemon, bot + '/snapshot')).body as { pins: { id: string }[] }
  expect(after.pins.map(({ id }) => id)).not.toContain('pin')
  expect(after.pins.map(({ id }) => id)).toContain('card-pin')
  expect(await socket(daemon, route, { ...call, slot: 'pinItems', contribution: 'pilot-sample.pin', instance: 'card-pin' }))
    .toEqual({ status: 200, body: { projectId: 'demo', instance: 'card-pin' } })

  // The removal is kept across a restart; the id stays taken and the version moved on.
  await daemon.close()
  const database = openDatabase(join(directory, 'core.sqlite'))
  try {
    const rows = database.db.select().from(frameRefs).where(eq(frameRefs.projectId, 'demo')).all()
    expect(rows.find(({ id }) => id === 'pin')).toMatchObject({ removed: true, version: 2 })
    expect(rows.find(({ id }) => id === 'card-pin')).toMatchObject({ removed: false, version: 1 })
    expect(rows.find(({ id }) => id === 'card')).toMatchObject({ removed: false, version: 1 })
  } finally { database.close() }
  const restarted = await start({ stateDir: directory })
  expect((await socket(restarted, bot + '/frame-records', pin)).status).toBe(409)
  expect(((await socket(restarted, bot + '/snapshot')).body as { pins: { id: string }[] }).pins.map(({ id }) => id))
    .not.toContain('pin')
})

test('frame reload retains the previous revision on invalid input and revokes replaced calls and assets', async () => {
  const dir = stateDir()
  const installed = join(dir, 'plugins')
  const plugin = join(installed, 'sample')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(join(plugin, 'index.js'), 'export const commands = { "sample.ping": () => "pong", "sample.hidden": () => "hidden" }')
  writeFileSync(join(plugin, 'frame.html'), '<p>original</p>')
  writeFileSync(join(plugin, 'guide.html'), '<p>Private guide</p>')
  function manifest(entry: string, assets: string[] = []) {
    writeFileSync(join(plugin, 'manifest.json'), JSON.stringify({
      pluginId: 'sample', version: '1.0.0', entry: 'index.js', guides: ['guide.html'],
      commands: [{ id: 'sample.ping' }, { id: 'sample.hidden' }],
      ui: {
        chatCards: [{ id: 'sample.card', entry, assets, commands: ['sample.ping'] }],
        pinItems: [
          { id: 'sample.card', entry, commands: ['sample.ping'] },
          { id: 'sample.pin', entry, commands: ['sample.ping', 'sample.hidden'] },
        ],
      },
    }))
  }
  manifest('frame.html')
  const daemon = await start({ stateDir: dir })
  await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  const created = await socket(daemon, bot + '/messages', { requestId: 'seed', text: 'seed' })
  const messageId = z.object({ id: z.int() }).parse(created.body).id
  expect((await socket(daemon, '/api/bots', { id: 'other', name: 'Other' })).status).toBe(201)
  const foreign = await socket(daemon, '/api/bots/other/messages', { requestId: 'seed', text: 'foreign' })
  expect(foreign.status).toBe(201)
  const foreignId = z.object({ id: z.int() }).parse(foreign.body).id
  const current = () => daemon.plugins.list().find(({ pluginId }) => pluginId === 'sample')!.revision
  const revision = current()
  const identity = { pluginId: 'sample', revision, slot: 'chatCards', contribution: 'sample.card' }
  const record = { ...identity, id: 'card', messageId, fallback: 'Saved historical card', data: null }
  const records = bot + '/frame-records'
  expect((await socket(daemon, records, { ...record, messageId: foreignId })).status).toBe(404)
  expect((await socket(daemon, records, { ...record, messageId: foreignId + 1 })).status).toBe(404)
  expect((await socket(daemon, records, record)).status).toBe(201)
  const pin = { ...identity, slot: 'pinItems', id: 'pin', fallback: 'Saved pin', data: null }
  const otherPin = { ...pin, id: 'other-pin', contribution: 'sample.pin' }
  expect((await socket(daemon, records, pin)).status).toBe(201)
  expect((await socket(daemon, records, otherPin)).status).toBe(201)
  const call = { ...identity, projectId: 'demo', command: 'sample.ping', instance: 'card', params: null }
  const route = '/api/plugins/frame-call'
  const pinCall = { ...call, slot: pin.slot, instance: pin.id }
  const otherPinCall = { ...pinCall, contribution: otherPin.contribution, instance: otherPin.id }
  expect(await socket(daemon, route, pinCall)).toEqual({ status: 200, body: 'pong' })
  expect(await socket(daemon, route, { ...otherPinCall, command: 'sample.hidden' })).toEqual({
    status: 200, body: 'hidden',
  })
  expect((await socket(daemon, route, { ...call, command: 'sample.hidden' })).status).toBe(404)
  expect((await socket(daemon, route, { ...otherPinCall, instance: pin.id })).status).toBe(404)
  expect((await socket(daemon, route, { ...pinCall, instance: record.id })).status).toBe(404)

  for (const [entry, assets] of [
    ['absent.html', []], ['frame.html', ['index.js']], ['frame.html', ['guide.html']],
  ] as const) {
    manifest(entry, [...assets])
    expect(await socket(daemon, '/api/plugins/reload', {}), `${entry} ${assets.join(', ')}`).toEqual({
      status: 200, body: { rejected: ['sample'] },
    })
    expect(current()).toBe(revision)
  }
  expect(daemon.plugins.asset('sample', revision, 'frame.html')?.toString()).toBe('<p>original</p>')
  expect(await socket(daemon, '/api/plugins/frame-call', call)).toEqual({ status: 200, body: 'pong' })

  manifest('frame.html')
  writeFileSync(join(plugin, 'frame.html'), '<p>replacement</p>')
  expect(await socket(daemon, '/api/plugins/reload', {})).toEqual({ status: 200, body: { rejected: [] } })
  expect(current()).not.toBe(revision)
  expect(daemon.plugins.asset('sample', revision, 'frame.html')).toBeUndefined()
  expect((await socket(daemon, '/api/plugins/frame-call', call)).status).toBe(409)
  expect((await socket(daemon, '/api/plugins/frame-call', { ...call, revision: current() })).status).toBe(404)
  expect(await socket(daemon, bot + '/snapshot')).toMatchObject({ body: { cards: [record] } })
})

test('coordinator gets a live project MCP grant and shares native approval decisions with the host', async () => {
  const opened = Promise.withResolvers<SessionOptions>()
  const adapter: EngineAdapter = {
    engine: 'codex',
    async start(options) {
      opened.resolve(options)
      return {
        id: 'native-session',
        async turn(_prompt, signal) {
          const decision = await options.approve!({ id: 'native-tool', prompt: 'Authorize this project?', signal })
          return { status: 'completed', text: decision }
        },
        async interrupt() {},
        async stop() {},
      }
    },
    async resume() { throw new Error('Unexpected resume') },
  }
  const daemon = await start({ engine: adapter, coordinatorEngine: 'codex' })
  await http(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  const events = await subscribe(daemon)
  await events()
  await socket(daemon, bot + '/messages', { requestId: 'approval', text: 'need approval' })
  const options = await opened.promise
  expect(options).toMatchObject({ role: 'coordinator', projectId: 'demo', mcp: { token: expect.any(String) } })
  const mcp = options.mcp!
  const connection = new Client({ name: 'test', version: '1' })
  await connection.connect(new StreamableHTTPClientTransport(mcp.url, {
    requestInit: { headers: { Authorization: `Bearer ${mcp.token}` } },
  }))
  try {
    const names = (await connection.listTools()).tools.map(({ name }) => name)
    expect(names).toContain('app_handoff')
    expect(names).not.toContain('app_task_checkpoint')
    const handoff = await connection.callTool({
      name: 'app_handoff', arguments: { requestId: 'worker', task: 'test', engine: 'mock', projectId: 'another' },
    })
    expect(handoff.isError).toBe(true)
    const snapshot = await readSnapshot(daemon)
    expect(snapshot.workers).toEqual([])
    const card = snapshot.approvals[0]
    const reply = { kind: 'approve', version: card.version, decision: 'deny' }
    expect((await socket(daemon, '/api/approvals/' + card.id, reply)).status).toBe(200)
    expect((await socket(daemon, '/api/approvals/' + card.id, reply)).status).toBe(200)
    while (!(await readSnapshot(daemon)).messages.some(({ role }: { role: string }) => role === 'coordinator')) {
      await events()
    }
    expect(await readSnapshot(daemon)).toMatchObject({ approvals: [], messages: [
      { role: 'user' }, { role: 'coordinator', text: 'deny' },
    ] })
    await expect(connection.listTools()).rejects.toThrow()
  } finally { await connection.close() }
})

test('recovery preserves queued intents, retires orphan approvals and blocks only projects with unconfirmed exit', async () => {
  const dir = stateDir()
  const database = openDatabase(join(dir, 'core.sqlite'))
  try {
    database.db.insert(projects).values([{ id: 'demo', name: 'Demo' }, { id: 'other', name: 'Other' }]).run()
    database.db.insert(messages).values([
      { id: 1, projectId: 'demo', role: 'user', text: 'crashed' },
      { id: 2, projectId: 'demo', role: 'user', text: 'blocked' },
      { id: 3, projectId: 'other', role: 'user', text: 'recover' },
    ]).run()
    database.db.insert(coordinatorTurns).values([
      { messageId: 1, projectId: 'demo', engine: 'codex', status: 'running', exitPending: true },
      { messageId: 2, projectId: 'demo', engine: 'mock', status: 'queued' },
      { messageId: 3, projectId: 'other', engine: 'mock', status: 'queued' },
    ]).run()
    database.db.insert(approvals).values([
      { id: 'native', projectId: 'demo', kind: 'approve', prompt: 'Orphan', version: 1, engineOwned: true },
      { id: 'manual', projectId: 'demo', kind: 'reply', prompt: 'Manual', version: 1 },
    ]).run()
  } finally { database.close() }

  const done = Promise.withResolvers<void>()
  const run = vi.fn((prompt: string) => { done.resolve(); return prompt })
  const daemon = await start({ stateDir: dir, coordinatorEngine: 'mock', engine: new MockEngineAdapter(run) })
  await done.promise
  expect(run.mock.calls).toEqual([['recover', expect.any(AbortSignal)]])
  expect(await readSnapshot(daemon)).toMatchObject({
    approvals: [{ id: 'manual' }],
    coordinator: { halted: true, recent: [
      { messageId: 2, status: 'queued' }, { messageId: 1, status: 'interrupted' },
    ] },
  })
  expect((await socket(daemon, bot + '/turns/cancel', { messageId: 2 })).status).toBe(200)
  expect((await socket(daemon, bot + '/turns/cancel', { messageId: 2 })).status).toBe(200)
  expect((await readSnapshot(daemon)).coordinator.recent[0]).toEqual({ messageId: 2, status: 'interrupted' })
})

test.each([false, true])(
  'discovers native models and applies engine, model and effort to chat and workers (ACP advertised catalog %s)',
  async (advertiseModels) => {
    // The default registry includes Claude. Restrict this daemon to the supplied fixtures.
    using engineRegistry = vi.spyOn(registry, 'engineRegistry').mockImplementationOnce(
      (adapters = []) => new Map(adapters.map((adapter) => [adapter.engine, adapter])),
    )
    const daemon = await start({
      coordinatorEngine: 'mock',
      engines: [new CodexAdapter(fixture('codex')), new AgyAdapter(advertiseModels ? [...fixture('agy'), '--advertise-models'] : fixture('agy'))],
    })
    await socket(daemon, '/api/bots', { id: 'demo', name: 'Pilot project' })
    const codex = { id: 'gpt-example', name: 'GPT Example', efforts: ['high'] }
    const agy = { id: 'gemini-example', name: 'Gemini Example', efforts: ['low', 'high'] }
    expect(await socket(daemon, '/api/engines/codex/models')).toEqual({ status: 200, body: [codex] })
    expect((await socket(daemon, '/api/engines/agy/models')).body).toContainEqual(agy)
    expect((await socket(daemon, '/api/engines/unknown/models')).status).toBe(400)
    expect((await http(daemon, '/api/engines/codex/models')).status).toBe(404)

    const chat = { requestId: 'chat', text: 'show selection', engine: 'codex', model: codex.id, effort: 'high' }
    const worker = { requestId: 'work', task: 'show selection', engine: 'agy', model: agy.id, effort: 'high' }
    expect((await http(daemon, bot + '/messages', chat)).status).toBe(404)
    expect((await http(daemon, bot + '/workers', worker)).status).toBe(400)
    expect((await socket(daemon, bot + '/messages', { ...chat, engine: 'mock' })).status).toBe(400)
    expect((await socket(daemon, bot + '/messages', {
      requestId: 'unregistered-engine', text: 'show selection', engine: 'claude',
    })).status).toBe(409)
    expect((await socket(daemon, bot + '/workers', { ...worker, effort: 'max' })).status).toBe(400)
    expect((await socket(daemon, bot + '/workers', { ...worker, model: 'a'.repeat(201) })).status).toBe(400)
    expect((await socket(daemon, bot + '/messages', chat)).status).toBe(201)
    expect((await socket(daemon, bot + '/messages', chat)).status).toBe(200)
    expect((await socket(daemon, bot + '/messages', { ...chat, model: 'different' })).status).toBe(409)
    expect((await socket(daemon, bot + '/messages', { ...chat, engine: 'agy' })).status).toBe(409)
    expect((await socket(daemon, bot + '/messages', { ...chat, effort: 'low' })).status).toBe(409)
    expect((await socket(daemon, bot + '/workers', worker)).status).toBe(202)
    expect((await socket(daemon, bot + '/workers', worker)).status).toBe(200)
    expect((await socket(daemon, bot + '/workers', { ...worker, effort: 'low' })).status).toBe(409)
    expect((await socket(daemon, bot + '/workers', { ...worker, model: 'different' })).status).toBe(409)
    await vi.waitFor(async () => expect((await readSnapshot(daemon)).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'codex:gpt-example:high' }),
      expect.objectContaining({ text: 'agy:gemini-example:high' }),
    ])))
  })
