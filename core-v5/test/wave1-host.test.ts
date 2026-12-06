import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { projects } from '../src/db/schema.ts'
import type { Engine, EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { EffectDenied } from '../src/host/errors.ts'
import { EffectBroker } from '../src/host/broker.ts'
import { TurnHooks } from '../src/host/hooks.ts'
import { workspaceFileLimit } from '../src/host/workspace-fs.ts'
import { Changes } from '../src/http/events.ts'
import { PluginHost } from '../src/plugins/host.ts'
import { connectSocket, socketJson } from './fixtures/socket.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function temporary() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'b5w1-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function plugin(root: string, name: string, metadata: object, source: string) {
  const folder = join(root, 'plugins', name)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
    pluginId: name, version: '1.0.0', entry: 'index.js', ...metadata,
  }))
  writeFileSync(join(folder, 'index.js'), source)
  writeFileSync(join(folder, 'guide.md'), 'Read this guide')
  writeFileSync(join(folder, 'skill.md'), 'Use this skill')
  writeFileSync(join(folder, 'frame.html'), '<p>Fixture</p>')
}

const hook = (id: string) => ({ id })
const frame = {
  commands: [{ id: 'storage' }],
  ui: { tabs: [{ id: 'storage', entry: 'frame.html', commands: ['storage'] }] },
}

async function open(root: string, engines: EngineAdapter[] = []) {
  const daemon = await startDaemon({ stateDir: root, port: null, cwd: root, coordinatorEngine: 'mock', engines })
  cleanups.push(daemon.close)
  const api = (path: string, value?: unknown) => socketJson(daemon.socketPath, path, value)
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.bot'), { recursive: true })
  for (const [id, cwd] of [['alpha', workspace], ['beta', undefined]]) {
    expect((await api('/api/bots', { id, name: id, cwd })).status).toBe(201)
  }
  const revision = (pluginId: string) => daemon.plugins.list().find((item) => item.pluginId === pluginId)!.revision
  const grant = (pluginId: string, capabilities: string[], projectId = 'alpha') =>
    api('/api/bots/' + projectId + '/plugin-grants', { pluginId, revision: revision(pluginId), capabilities })
  const effects = (pluginId: string, hostEffects: object[], projectId = 'alpha') =>
    api('/api/plugins/frame-call', { pluginId, revision: revision(pluginId), slot: 'tabs', contribution: 'storage',
      command: 'storage', projectId, params: { hostEffects } })
  return { api, grant, effects, workspace, daemon }
}

test('dispatches granted hot-reload hooks and publishes coordinator and worker usage over the snapshot feed', async () => {
  const root = temporary()
  const metadata = {
    ...frame, capabilities: ['hooks', 'records', 'workspace-fs'],
    hooks: ['beforeTurn', 'afterTurn', 'onUsage'].map(hook),
    guides: ['guide.md'], skills: ['skill.md'],
  }
  const source = `
    const save = (key, value) => ({ hostEffects: [{ op: 'records.put', key, value, version: 0 }] })
    export const commands = { storage: (input) => input }
    export const hooks = {
      beforeTurn(input, effects) {
        return effects ? { promptPrefix: effects[0].content, systemAppend: 'system ' + input.role }
          : { hostEffects: [{ op: 'fs.read', path: '.bot/plugins/observer/memory.md' }] }
      },
      afterTurn(input) { return save('after:' + (input.messageId ?? input.workerId), input) },
      onUsage(input) { return save('usage:' + (input.messageId ?? input.workerId) + ':' + input.inputTokens, input) },
    }`
  plugin(root, 'observer', metadata, source)
  plugin(root, 'broken', { capabilities: ['hooks'], hooks: [hook('beforeTurn'), hook('afterTurn')] }, `
    export const hooks = {
      beforeTurn() { throw new Error('isolated') },
      afterTurn() { throw new Error('isolated') },
    }`)
  plugin(root, 'oversize', { capabilities: ['hooks'], hooks: [hook('beforeTurn')] }, `
    export const hooks = { beforeTurn() { return { promptPrefix: '\\n'.repeat(18000) + 'OVERFLOW' } } }`)

  const started = Promise.withResolvers<void>()
  const emitUsage = Promise.withResolvers<void>()
  const used = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const seen: (SessionOptions & { prompt: string })[] = []
  const engine = (engine: Engine): EngineAdapter => {
    const openSession = async (options: SessionOptions, id: string = randomUUID()): Promise<EngineSession> => ({
      id, async turn(prompt, _signal, emit) {
        seen.push({ ...options, prompt })
        const held = options.role === 'coordinator' && options.projectId === 'alpha' && prompt.endsWith('hello')
        if (held) {
          started.resolve()
          await emitUsage.promise
        }
        if (held || options.role === 'worker') {
          emit({ type: 'usage', inputTokens: 5, outputTokens: 2, contextUsed: 24, contextLimit: 100 })
        }
        if (held) {
          used.resolve()
          await finish.promise
          emit({ type: 'usage', inputTokens: 7, outputTokens: 3, contextUsed: 30, contextLimit: 100 })
        }
        return { status: 'completed', text: 'answer ' + options.role }
      }, async interrupt() {}, async stop() {},
    })
    return { engine, start: openSession, resume: (id, options) => openSession(options, id) }
  }
  const { api, daemon, grant, effects, workspace } = await open(root, [engine('mock'), engine('agy')])
  mkdirSync(join(workspace, '.bot/plugins/observer'), { recursive: true })
  writeFileSync(join(workspace, '.bot/plugins/observer/memory.md'), 'project memory')
  const alpha = '/api/bots/alpha'
  const send = (id: string, text: string) => api(id + '/messages', { requestId: randomUUID(), text })
  const snapshot = (id = alpha) => api(id + '/snapshot')
  const message = (id: string, text: string) => vi.waitFor(async () => {
    expect((await snapshot(id)).body.messages).toContainEqual(expect.objectContaining({ text }))
  })
  const get = async (key: string) => (await effects('observer', [{ op: 'records.get', key }])).body.effects?.[0]?.value

  await send('/api/bots/beta', 'no grant')
  await message('/api/bots/beta', 'answer coordinator')
  expect(seen[0]).toMatchObject({ prompt: 'no grant', systemAppend: undefined })
  for (const [name, capabilities] of [
    ['observer', ['hooks', 'records', 'workspace-fs']], ['broken', ['hooks']], ['oversize', ['hooks']],
  ] as const) expect((await grant(name, [...capabilities])).status).toBe(200)

  const stream = await connectSocket(daemon.socketPath, '/api/events')
  try {
    const chunks = stream[Symbol.asyncIterator]()
    expect((await chunks.next()).value.toString()).toContain('event: ready')
    const sent = await send(alpha, 'hello')
    expect(sent.status).toBe(201)
    await started.promise
    expect((await chunks.next()).value.toString()).toContain('alpha')
    emitUsage.resolve()
    await used.promise
    expect((await chunks.next()).value.toString()).toContain('alpha')
    expect((await snapshot()).body).toMatchObject({
      engineUsage: { mock: 0.24 }, usageTelemetry: { mock: { inputTokens: 5, outputTokens: 2, role: 'coordinator' } },
    })
    expect(seen.find(({ prompt }) => prompt.endsWith('hello'))).toMatchObject({ prompt: 'project memory\n\nhello' })
    expect(seen.find(({ prompt }) => prompt.endsWith('hello'))?.systemAppend).toMatch(/Guide .*guide\.md.*\nSkill .*skill\.md.*\nsystem coordinator/)
    finish.resolve()
    await message(alpha, 'answer coordinator')
    await vi.waitFor(async () => {
      expect(await get('after:' + sent.body.id)).toMatchObject({
        projectId: 'alpha', messageId: sent.body.id, status: 'completed', replyText: 'answer coordinator',
      })
      expect(await get('usage:' + sent.body.id + ':5')).toMatchObject({ engine: 'mock', inputTokens: 5, outputTokens: 2 })
      expect(await get('usage:' + sent.body.id + ':7')).toMatchObject({ engine: 'mock', inputTokens: 7, outputTokens: 3 })
    })
  } finally {
    finish.resolve()
    emitUsage.resolve()
    stream.destroy()
  }

  const worker = await api(alpha + '/workers', { requestId: 'worker', task: 'job', engine: 'agy' })
  expect(worker.status).toBe(202)
  await vi.waitFor(async () => {
    expect(await get('after:' + worker.body.id)).toMatchObject({
      role: 'worker', workerId: worker.body.id, status: 'completed', replyText: 'answer worker',
    })
    expect(await get('usage:' + worker.body.id + ':5')).toMatchObject({ engine: 'agy', role: 'worker' })
  })
  const workerPrompt = seen.find(({ role }) => role === 'worker')
  expect(workerPrompt).toMatchObject({ prompt: 'project memory\n\njob' })
  expect(workerPrompt?.systemAppend).toContain('system worker')
  expect((await snapshot()).body).toMatchObject({ engineUsage: { mock: 0.3, agy: 0.24 } })

  plugin(root, 'observer', metadata, source.replace('system ', 'reloaded '))
  expect((await api('/api/plugins/reload', {})).status).toBe(200)
  await send(alpha, 'revoked by revision')
  await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ prompt: 'revoked by revision', systemAppend: undefined })))
  await grant('observer', ['hooks', 'records', 'workspace-fs'])
  await send(alpha, 'new revision')
  await vi.waitFor(() => expect(seen.find(({ prompt }) => prompt.endsWith('new revision'))?.systemAppend)
    .toContain('reloaded coordinator'))

  await daemon.close()
  const reopened = await startDaemon({ stateDir: root, port: null })
  cleanups.push(reopened.close)
  expect((await socketJson(reopened.socketPath, alpha + '/snapshot')).body)
    .toMatchObject({ engineUsage: { mock: 0.3, agy: 0.24 } })
}, 20_000)

test('rejects a revoked hook after it awaits, including revoke and regrant of the same revision', async () => {
  const database = openDatabase(':memory:')
  cleanups.push(database.close)
  const { db } = database
  db.insert(projects).values({ id: 'alpha', name: 'Alpha' }).run()
  const host = new PluginHost()
  const changes = new Changes()
  const broker = new EffectBroker(db, {
    kick() {}, cancelScoped() {}, engineFor: () => 'mock', refreshPluginAuthority() {},
  }, changes, (identity) => host.current(identity))
  const hooks = new TurnHooks(host, broker, db, changes.publish)
  const started = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  host.load({ pluginId: 'held', revision: '1.0.0', hooks: [hook('beforeTurn')], capabilities: ['hooks'] },
    new Map(), new Map(), new Map([['beforeTurn', async () => {
      started.resolve()
      await proceed.promise
      return { promptPrefix: 'revoked' }
    }]]))
  const identity = { pluginId: 'held', revision: '1.0.0', workerScopes: [] }
  broker.authorize('alpha', { ...identity, capabilities: ['hooks'] })
  const pending = hooks.beforeTurn({ projectId: 'alpha', role: 'coordinator', text: 'hello' }, () => true)
  if (!pending) throw new Error('Expected the granted hook to run')
  await started.promise
  broker.authorize('alpha', { ...identity, capabilities: [] })
  broker.authorize('alpha', { ...identity, capabilities: ['hooks'] })
  proceed.resolve()
  expect((await pending)()).toEqual({ promptPrefix: '', systemAppend: '' })
})

test('confines filesystem effects to the granted project and enforces limits and compare-and-swap', async () => {
  const root = temporary()
  plugin(root, 'files', { ...frame, capabilities: ['workspace-fs', 'records'] }, `
    export const commands = {
      storage(input) {
        const effect = input.hostEffects[0]
        if (typeof effect.content === 'number') {
          const maximum = '\\x01'.repeat(65536)
          effect.content = effect.content === 1 ? maximum : '漢'.repeat(21846)
        }
        return input
      },
    }`)
  const { api, grant, effects, workspace } = await open(root)
  const call = (effect: object, projectId?: string) => effects('files', [effect], projectId)
  const read = (path: string, maxBytes?: number) => ({ op: 'fs.read', path, maxBytes })
  const write = (path: string, content: string | number, expectedSha256?: string | null) =>
    ({ op: 'fs.write', path, content, expectedSha256 })

  const scope = '.bot/plugins/files/'
  const file = scope + 'memory.md'
  mkdirSync(join(workspace, scope), { recursive: true })
  const outside = join(root, 'outside.md')
  writeFileSync(outside, 'outside secret')
  symlinkSync(outside, join(workspace, scope + 'leaf'))
  symlinkSync(root, join(workspace, scope + 'folder'))
  symlinkSync(outside + '.missing', join(workspace, scope + 'dangling'))
  linkSync(outside, join(workspace, scope + 'hardlink'))
  mkdirSync(join(workspace, scope + 'directory'))
  expect((await call(read(file))).status).toBe(403)
  expect((await grant('files', ['workspace-fs', 'records'])).status).toBe(200)
  expect((await grant('files', ['workspace-fs'], 'beta')).status).toBe(200)
  expect((await call(read(file), 'beta')).status).toBe(403)
  expect((await call(read(file))).body.effects).toEqual([null])

  const saved = await call(write(file, 'first', null))
  expect(saved.status).toBe(200)
  const { sha256 } = saved.body.effects[0]
  expect((await call(read(file))).body.effects).toEqual([{ content: 'first', sha256 }])
  expect((await call(write(file, 'duplicate', null))).status).toBe(409)
  expect((await call(write(file, 'second', sha256))).status).toBe(200)
  expect((await call(write(file, 'stale', sha256))).status).toBe(409)
  expect((await call(read(file, 5))).status).toBe(429)
  expect((await effects('files', [write(file, 'mixed'), { op: 'records.put', key: 'x', version: 0, value: 1 }]))
    .status).toBe(403)
  expect(readFileSync(join(workspace, file), 'utf8')).toBe('second')

  for (const path of ['.bot/../outside.md', outside, 'outside.md', scope + 'folder/outside.md', scope + 'leaf',
    scope + 'hardlink', scope + '.git/config']) {
    expect((await call(read(path))).status, path).toBe(403)
    expect((await call(write(path, 'escaped'))).status, path).toBe(403)
  }
  expect((await call(read(scope + 'directory'))).status).toBe(403)
  expect((await call(write(scope + 'dangling', 'escaped'))).status).toBe(403)
  expect((await call(write(scope + 'folder/new.md', 'escaped'))).status).toBe(403)
  expect(readFileSync(outside, 'utf8')).toBe('outside secret')

  expect((await call(write(scope + 'max.md', 1))).status).toBe(200)
  expect((await call(read(scope + 'max.md'))).body.effects[0].content).toHaveLength(workspaceFileLimit)
  expect((await call(write(scope + 'max.md', 2))).status).toBe(429)
  expect((await grant('files', ['records'])).status).toBe(200)
  expect((await call(read(file))).status).toBe(403)
  expect((await call(write(file, 'revoked'))).status).toBe(403)
  expect((await api('/api/bots/beta/snapshot')).body.usageTelemetry).toBeUndefined()
}, 20_000)


test('refuses app-owned workspace files and sibling plugin namespaces through the broker', async () => {
  const root = temporary()
  plugin(root, 'files', { ...frame, capabilities: ['workspace-fs'] },
    'export const commands = { storage: (input) => input }')
  const { grant, effects, workspace } = await open(root)
  const files = [
    '.bot/routines.cron',
    '.bot/sub-bots/nested/settings.json',
    '.bot/plugins/files-sibling/note.md',
  ]
  mkdirSync(join(workspace, '.bot/plugins/files'), { recursive: true })
  mkdirSync(join(workspace, '.bot/plugins/files-sibling'), { recursive: true })
  mkdirSync(join(workspace, '.bot/sub-bots/nested'), { recursive: true })
  for (const path of files) writeFileSync(join(workspace, path), 'unchanged')
  expect((await grant('files', ['workspace-fs'])).status).toBe(200)

  for (const path of [...files, '.bot/plugins/files/../files-sibling/note.md']) {
    expect((await effects('files', [{ op: 'fs.read', path }])).status, path).toBe(403)
    expect((await effects('files', [{ op: 'fs.write', path, content: 'blocked' }])).status, path).toBe(403)
  }
  for (const path of files) expect(readFileSync(join(workspace, path), 'utf8')).toBe('unchanged')
  const allowed = '.bot/plugins/files/note.md'
  expect((await effects('files', [{ op: 'fs.write', path: allowed, content: 'allowed' }])).status).toBe(200)
  expect((await effects('files', [{ op: 'fs.read', path: allowed }])).body.effects[0].content).toBe('allowed')
})

test('an anchored filesystem helper refuses a replacement directory or an authorized inode moved away', () => {
  const root = temporary()
  const parent = join(root, '.bot/plugins/files')
  const moved = join(root, 'moved')
  const outside = join(root, 'outside')
  mkdirSync(parent, { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(outside, 'note.md'), 'outside')
  writeFileSync(join(parent, 'note.md'), 'original')
  const { dev, ino } = lstatSync(parent)
  const helper = fileURLToPath(new URL('../src/host/workspace-fs.ts', import.meta.url))
  renameSync(parent, moved)
  symlinkSync(outside, parent)
  for (const cwd of [parent, moved]) {
    const child = spawnSync(process.execPath, [helper], {
      cwd, encoding: 'utf8', input: JSON.stringify({
        parent, dev, ino, name: 'note.md', effect: { op: 'fs.write', content: 'forbidden' },
      }),
    })
    expect(child.status).toBe(0)
    expect(JSON.parse(child.stdout)).toEqual({ ok: false, reason: 'denied' })
  }
  expect(readFileSync(join(outside, 'note.md'), 'utf8')).toBe('outside')
  expect(readFileSync(join(moved, 'note.md'), 'utf8')).toBe('original')
})


test('refuses a pending filesystem effect when the project changes workspace', async () => {
  const root = temporary()
  const previous = join(root, 'previous')
  const current = join(root, 'current')
  for (const path of [previous, current]) mkdirSync(join(path, '.bot/plugins/files'), { recursive: true })
  const database = openDatabase(':memory:')
  cleanups.push(database.close)
  const { db } = database
  db.insert(projects).values({ id: 'alpha', name: 'Alpha', cwd: previous }).run()
  const host = new PluginHost()
  const broker = new EffectBroker(db, {
    kick() {}, cancelScoped() {}, engineFor: () => 'mock', refreshPluginAuthority() {},
  }, new Changes(), (identity) => host.current(identity))
  host.setBroker(broker)
  const started = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  host.load({ pluginId: 'files', revision: '1.0.0', ...frame, capabilities: ['workspace-fs'] },
    new Map([['storage', async () => {
      started.resolve()
      await proceed.promise
      return { hostEffects: [{ op: 'fs.write', path: '.bot/plugins/files/file.md', content: 'old invocation' }] }
    }]]))
  broker.authorize('alpha', { pluginId: 'files', revision: '1.0.0', capabilities: ['workspace-fs'], workerScopes: [] })
  const pending = host.dispatchFrame('files', '1.0.0', 'tabs', 'storage', 'storage', null, { projectId: 'alpha' })
  await started.promise
  db.update(projects).set({ cwd: current }).where(eq(projects.id, 'alpha')).run()
  proceed.resolve()
  await expect(pending).rejects.toBeInstanceOf(EffectDenied)
})
