import { createHash, randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-sqlite'
import { migrate } from 'drizzle-orm/node-sqlite/migrator'
import { expect, test } from 'vitest'
import { CoordinatorTurns } from '../src/coordinator/turns.ts'
import { openDatabase } from '../src/db/init.ts'
import { executionSettings } from '../src/db/project-settings.ts'
import { createProject, seedSystemBots } from '../src/db/store.ts'
import { blobs, coordinatorTurns, projects, rehearsalProjects, workerMessages } from '../src/db/schema.ts'
import { startDaemon } from '../src/daemon.ts'
import type { Attachment, Engine, EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { engineRegistry } from '../src/engines/registry.ts'
import { createApp } from '../src/http/app.ts'
import { Changes } from '../src/http/events.ts'
import { WorkerManager } from '../src/workers/manager.ts'
import { mcpCall, socketJson } from './fixtures/socket.ts'

function adapter(engine: Engine, run: (options: SessionOptions) => EngineSession): EngineAdapter {
  return { engine, start: async (options) => run(options), resume: async (id, options) => ({ ...run(options), id }) }
}

function session(turn: EngineSession['turn'], stop: EngineSession['stop'] = async () => {}): EngineSession {
  return { id: randomUUID(), turn, stop, async interrupt() {} }
}

test('upgrades existing ask projects to workspace-write once and defaults new projects to workspace-write', () => {
  const temp = mkdtempSync(join(tmpdir(), 'wave0a-permission-'))
  const path = join(temp, 'state.sqlite')
  const earlier = join(temp, 'migrations')
  const source = fileURLToPath(new URL('../src/db/migrations/', import.meta.url))
  for (const name of readdirSync(source).filter((name) => name < '20261207000400')) {
    cpSync(join(source, name), join(earlier, name), { recursive: true })
  }
  const modes = (db: ReturnType<typeof openDatabase>['db']) => Object.fromEntries(db.select({
    id: projects.id, mode: projects.permissionMode }).from(projects).all().map(({ id, mode }) => [id, mode]))
  const sqlite = new DatabaseSync(path)
  migrate(drizzle({ client: sqlite }), { migrationsFolder: earlier })
  sqlite.exec(`INSERT INTO projects (id, name, role) VALUES ('old', 'Old', 'project'), ('main', 'Main bot', 'main');
    INSERT INTO projects (id, name, permission_mode) VALUES ('wide', 'Wide', 'full'), ('edit', 'Edit', 'workspace-write')`)
  expect(sqlite.prepare("SELECT permission_mode AS mode FROM projects WHERE id = 'old'").get()).toEqual({ mode: 'ask' })
  sqlite.close()
  try {
    const first = openDatabase(path)
    try {
      expect(modes(first.db)).toEqual({ old: 'workspace-write', main: 'workspace-write', wide: 'full', edit: 'workspace-write' })
      seedSystemBots(first.db)
      expect(createProject(first.db, { id: 'fresh', name: 'Fresh' })).toMatchObject({
        status: 'created', project: { permissionMode: 'workspace-write' } })
      expect(createProject(first.db, { id: 'strict', name: 'Strict', permissionMode: 'ask' })).toMatchObject({
        status: 'created', project: { permissionMode: 'ask' } })
      expect(modes(first.db)).toMatchObject({ maintainer: 'workspace-write' })
      first.db.update(projects).set({ permissionMode: 'ask' }).where(eq(projects.id, 'old')).run()
    } finally {
      first.close()
    }
    const second = openDatabase(path)
    try {
      expect(modes(second.db)).toMatchObject({ old: 'ask', strict: 'ask', fresh: 'workspace-write', wide: 'full' })
    } finally {
      second.close()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('socket settings canonicalize directories, reject invalid paths, and take effect on the next turn', async () => {
  const database = openDatabase(':memory:')
  const { db } = database
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'wave0a-cwd-')))
  const a = join(temp, 'a with space #測試')
  const b = join(temp, 'b')
  const alias = join(temp, 'alias')
  mkdirSync(a)
  mkdirSync(b)
  symlinkSync(a, alias)
  const seen: SessionOptions[] = []
  const registry = engineRegistry([adapter('mock', (options) => {
    seen.push(options)
    return session(async () => ({ status: 'completed', text: 'done' }))
  })])
  const changes = new Changes()
  const manager = new WorkerManager(db, registry, changes.publish, { cwd: temp })
  let completed = Promise.withResolvers<void>()
  const coordinator = new CoordinatorTurns(db, registry, (id) => {
    if (!coordinator.view(id).live) completed.resolve()
  }, { cwd: temp, engine: 'mock', async approve() { return 'deny' }, grant() { throw new Error('No native grant') } })
  const app = createApp(db, manager, changes, undefined, undefined, coordinator)
  const save = (method: string, path: string, value: object, transport: 'socket' | 'loopback' = 'socket') =>
    app.request(path, { method, headers: { host: 'localhost', 'content-type': 'application/json' },
      body: JSON.stringify(value) }, { transport })

  try {
    expect((await save('POST', '/api/bots', { id: 'demo', name: 'Demo', cwd: 'relative' })).status).toBe(400)
    expect((await save('POST', '/api/bots', { id: 'demo', name: 'Demo', cwd: a }, 'loopback')).status).toBe(404)
    const created = await save('POST', '/api/bots', { id: 'demo', name: 'Demo', cwd: alias, permissionMode: 'full' })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ cwd: a, permissionMode: 'full' })
    const root = '/api/bots/demo'
    expect((await save('POST', root + '/messages', { text: 'one', requestId: 'one' })).status).toBe(201)
    await completed.promise
    expect(seen[0]).toMatchObject({ cwd: a, permissionMode: 'full' })
    expect((await save('PATCH', root, { cwd: join(temp, 'missing') })).status).toBe(400)
    expect((await save('PATCH', root, { permissionMode: 'bypassPermissions' })).status).toBe(400)
    const patched = await save('PATCH', root, { cwd: b, name: 'Renamed', permissionMode: 'workspace-write' })
    expect(await patched.json()).toMatchObject({ cwd: b, name: 'Renamed', permissionMode: 'workspace-write' })
    completed = Promise.withResolvers()
    expect((await save('POST', root + '/messages', { text: 'two', requestId: 'two' })).status).toBe(201)
    await completed.promise
    expect(seen[1]).toMatchObject({ cwd: b, permissionMode: 'workspace-write' })
    expect(new Set(db.select({ id: coordinatorTurns.sessionId }).from(coordinatorTurns).all().map(({ id }) => id))
      .size).toBe(2)
    db.insert(rehearsalProjects).values({ projectId: 'demo', legacyId: 'legacy', waitingCount: 0,
      archived: { sourceProfile: { folder: alias } } }).run()
    await save('PATCH', root, { cwd: null, permissionMode: 'ask' })
    expect(executionSettings(db, 'demo', temp)).toEqual({ cwd: a, permissionMode: 'ask' })
    const updateFolder = (folder: string) => db.update(rehearsalProjects).set({ archived: { sourceProfile: { folder } } })
      .where(eq(rehearsalProjects.projectId, 'demo')).run()
    updateFolder(pathToFileURL(a).href)
    expect(executionSettings(db, 'demo', temp)).toEqual({ cwd: a, permissionMode: 'ask' })
    completed = Promise.withResolvers()
    const migrated = await save('POST', root + '/messages', { text: 'migrated', requestId: 'migrated' })
    expect(migrated.status).toBe(201)
    const { id: messageId } = await migrated.json()
    await completed.promise
    expect(seen[2]).toMatchObject({ cwd: a, permissionMode: 'ask' })
    expect(coordinator.view('demo').recent).toContainEqual({ messageId, status: 'completed' })

    for (const folder of ['file://remote.example' + pathToFileURL(a).pathname, 'file:///%ZZ', 'file:///%2F']) {
      updateFolder(folder)
      expect(() => executionSettings(db, 'demo', temp)).toThrow('Invalid imported project directory URL')
    }
    expect((await save('PATCH', root, { cwd: b })).status).toBe(200)
    rmSync(b, { recursive: true })
    symlinkSync(a, b)
    expect(() => executionSettings(db, 'demo', temp)).toThrow('Project directory changed')
  } finally {
    await Promise.all([manager.close(), coordinator.close()])
    database.close()
    rmSync(temp, { recursive: true, force: true })
  }
})

test('uploads beyond the JSON limit and binds deduplicated bytes to project-scoped, idempotent messages', async () => {
  const database = openDatabase(':memory:')
  const { db } = database
  const seen = Promise.withResolvers<readonly Attachment[]>()
  const registry = engineRegistry([adapter('mock', () => session(async (_text, _signal, _emit, files) => {
    seen.resolve(files ?? [])
    return { status: 'completed', text: 'seen' }
  }))])
  const changes = new Changes()
  const workers = new WorkerManager(db, registry, changes.publish)
  const coordinator = new CoordinatorTurns(db, registry, changes.publish, { cwd: process.cwd(), engine: 'mock',
    async approve() { return 'deny' }, grant() { throw new Error('No native grant') } })
  const app = createApp(db, workers, changes, undefined, undefined, coordinator)
  db.insert(projects).values([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]).run()
  const send = (path: string, input?: unknown, transport: 'socket' | 'loopback' = 'socket') =>
    app.request(path, { method: input ? 'POST' : 'GET',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      body: input ? JSON.stringify(input) : undefined }, { transport })
  const path = '/api/bots/a/attachments'
  const upload = (file: BodyInit, name = 'data.txt', mime = 'text/plain', transport: 'socket' | 'loopback' = 'socket') =>
    app.request(path, { method: 'POST', body: file,
      headers: { host: 'localhost', 'content-type': 'application/octet-stream',
        'x-filename': name, 'x-mime-type': mime } }, { transport })
  try {
    const data = 'x'.repeat(75 * 1024)
    expect((await upload(data, 'data.txt', 'text/plain', 'loopback')).status).toBe(404)
    expect((await upload(data, '../x.txt')).status).toBe(400)
    expect((await upload(data, 'fake.png', 'image/png')).status).toBe(415)
    expect((await upload(data, 'data.bin', 'application/octet-stream')).status).toBe(415)
    expect((await upload(new Uint8Array(16 * 1024 * 1024 + 1))).status).toBe(413)
    const first = await upload(data)
    expect(first.status).toBe(201)
    const file = await first.json()
    expect(file).toMatchObject({
      sha256: createHash('sha256').update(data).digest('hex'), mimeType: 'text/plain', size: data.length,
    })
    const multipart = new FormData()
    multipart.append('file', new File([data], 'alternate.txt', { type: 'text/plain' }))
    const second = await app.request(path, { method: 'POST', headers: { host: 'localhost' }, body: multipart },
      { transport: 'socket' })
    expect(second.status).toBe(201)
    const alternate = await second.json()
    expect(alternate.id).not.toBe(file.id)
    expect(db.select({ id: blobs.sha256 }).from(blobs).all()).toHaveLength(1)
    const input = { requestId: 'note', text: '', attachmentIds: [file.id] }
    expect((await send('/api/bots/b/messages', input)).status).toBe(409)
    expect((await send('/api/bots/a/messages', input, 'loopback')).status).toBe(404)
    const created = await send('/api/bots/a/messages', input)
    expect(created.status).toBe(201)
    const message = await created.json()
    expect(await seen.promise).toEqual([{ name: file.name, mimeType: file.mimeType, bytes: Buffer.from(data) }])
    expect((await send('/api/bots/a/messages', input)).status).toBe(200)
    expect((await send('/api/bots/a/messages', { ...input, attachmentIds: [alternate.id] })).status).toBe(409)
    expect((await send('/api/bots/a/messages', { ...input, attachmentIds: [file.id, file.id] })).status).toBe(400)
    const download = await send(path + '/' + message.id + '/0')
    expect(download.headers.get('content-disposition')).toBe('attachment')
    expect(await download.text()).toBe(data)
    expect((await send('/api/bots/b/attachments/' + message.id + '/0')).status).toBe(404)
    expect((await (await send('/api/bots/a/snapshot')).json()).attachments).toEqual([
      { id: 0, messageId: message.id, name: file.name, sha256: file.sha256, mimeType: file.mimeType, size: file.size },
    ])
  } finally {
    await Promise.all([workers.close(), coordinator.close()])
    database.close()
  }
})

test.each(['completed', 'failed'] as const)('receives parallel worker reports when the follow-up is %s', async (followUpStatus) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave0a-daemon-'))
  const codexStarted = Promise.withResolvers<SessionOptions>()
  const agyStarted = Promise.withResolvers<SessionOptions>()
  const dispatches = Promise.withResolvers<[string, string]>()
  const giveNote = Promise.withResolvers<void>()
  const allowDone = Promise.withResolvers<void>()
  const noteSeen = Promise.withResolvers<string>()
  const completionSeen = Promise.withResolvers<string>()
  const steered = Promise.withResolvers<string>()
  const claude = adapter('claude', (options) => session(async (text) => {
    if (text === 'delegate') {
      const connection = options.mcp!
      const codex = await mcpCall(connection, 'app_handoff', { requestId: 'codex', task: 'first' })
      const agy = await mcpCall(connection, 'app_handoff', {
        requestId: 'agy', task: 'second', engine: 'agy', model: 'gemini-example', effort: 'medium',
      })
      dispatches.resolve([codex.id, agy.id])
    } else if (text.includes('progress note')) noteSeen.resolve(text)
    else if (text.includes('First pass')) completionSeen.resolve(text)
    return { status: 'completed', text: 'Acknowledged' }
  }))
  const codex = adapter('codex', (options) => session(async (text) => {
    if (text === 'first') {
      codexStarted.resolve(options)
      await giveNote.promise
      expect(await mcpCall(options.mcp!, 'app_notify_owner', {
        kind: 'report', message: 'progress note', files: ['result.txt'],
      })).toEqual({ sent: true })
      await allowDone.promise
      return { status: 'completed', text: 'First pass' }
    }
    steered.resolve(text)
    return followUpStatus === 'completed' ? { status: 'completed', text: 'Codex done' } : { status: 'failed' }
  }))
  const agy = adapter('agy', (options) => session(async (_text, signal) => {
    agyStarted.resolve(options)
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { status: 'interrupted' }
  }))
  const daemon = await startDaemon({ stateDir: dir, port: null, coordinatorEngine: 'claude',
    engines: [claude, codex, agy] })
  try {
    await socketJson(daemon.socketPath, '/api/bots', {
      id: 'a', name: 'A', cwd: dir, permissionMode: 'workspace-write',
      defaultWorkerEngine: 'codex', defaultWorkerModel: 'gpt-example', defaultWorkerEffort: 'high',
    })
    await socketJson(daemon.socketPath, '/api/bots', { id: 'b', name: 'B' })
    const response = await socketJson(daemon.socketPath, '/api/bots/a/messages', { requestId: 'go', text: 'delegate' })
    expect(response.status).toBe(201)
    const [codexId, agyId] = await dispatches.promise
    expect(await codexStarted.promise).toMatchObject({
      cwd: realpathSync.native(dir), permissionMode: 'workspace-write', model: 'gpt-example', effort: 'high',
    })
    expect(await agyStarted.promise).toMatchObject({ model: 'gemini-example', effort: 'medium' })
    const alpha = daemon.coordinatorMcp('a').connection
    const beta = daemon.coordinatorMcp('b').connection
    expect((await mcpCall(beta, 'app_workers_list', {})).workers).toEqual([])
    expect(await mcpCall(beta, 'app_cancel_task', { workerId: agyId })).toMatchObject({ isError: true })
    expect(await mcpCall(beta, 'app_send_message', { workerId: codexId, text: 'forged' })).toMatchObject({ isError: true })
    expect((await mcpCall(alpha, 'app_workers_list', {})).workers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: codexId, status: 'running', engine: 'codex' }),
      expect.objectContaining({ id: agyId, status: 'running', engine: 'agy' }),
    ]))
    giveNote.resolve()
    expect(await noteSeen.promise).toContain('result.txt')
    expect(await mcpCall(alpha, 'app_send_message', { workerId: codexId, text: 'Continue on the result' }))
      .toEqual({ workerId: codexId, queued: true })
    expect(await mcpCall(alpha, 'app_cancel_task', { workerId: agyId }))
      .toEqual({ workerId: agyId, cancellationRequested: true })
    allowDone.resolve()
    expect(await steered.promise).toContain('Continue on the result')
    const completion = await completionSeen.promise
    expect(completion).toContain('[Worker ' + codexId + ' ' + followUpStatus + ']')
    expect(completion).toContain(JSON.stringify(followUpStatus === 'completed' ? 'First pass\n\nCodex done' : 'First pass'))
    const database = openDatabase(join(dir, 'core.sqlite'))
    try {
      expect(database.db.select().from(workerMessages).all()).toMatchObject([
        { workerId: codexId, kind: 'report', text: 'progress note' },
        { workerId: codexId, kind: 'steer', text: 'Continue on the result',
          deliveredAt: followUpStatus === 'completed' ? expect.any(Number) : null },
      ])
    } finally { database.close() }
  } finally {
    giveNote.resolve()
    allowDone.resolve()
    await daemon.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
