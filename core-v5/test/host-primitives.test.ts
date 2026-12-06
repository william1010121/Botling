import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import type { EngineAdapter, EngineSession } from '../src/engines/adapter.ts'
import { connectSocket, mcpCall, socketJson } from './fixtures/socket.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const full = ['records', 'slots', 'events', 'workers']

function fixture(pluginId: string, capabilities = full) {
  const command = pluginId + '.do'
  return {
    pluginId, version: '1.0.0', entry: 'index.js', capabilities, commands: [{ id: command }],
    mcp: { tools: [{ id: pluginId + '.tool' }] },
    slash: [{ name: 'run-' + pluginId, command, about: 'Fixture' }],
    ui: {
      tabs: [{ id: pluginId + '.tab', entry: 'frame.html', commands: [command] }],
      pinItems: [{ id: pluginId + '.pin', entry: 'frame.html', commands: [command] }],
      chatCards: [{ id: pluginId + '.card', entry: 'frame.html', commands: [command] }],
    },
  }
}

function stage(dir: string, id: string, capabilities = full) {
  const folder = join(dir, id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify(fixture(id, capabilities)))
  writeFileSync(join(folder, 'frame.html'), '<p>Fixture</p>')
  writeFileSync(join(folder, 'index.js'), `
    export const commands = {
      '${id}.do': (input, scope) => scope?.requestId
        ? { value: { input, scope }, hostEffects: [{
          op: 'records.put', key: scope.requestId, version: 0, value: input,
        }] }
        : input,
    }
    export const tools = {
      '${id}.tool': {
        description: 'Fixture', roles: ['coordinator'],
        inputSchema: { type: 'object' },
        invoke: (input) => input,
      },
    }
  `)
  return folder
}

async function open(engine?: EngineAdapter,
  workerConcurrency?: Parameters<typeof startDaemon>[0]['workerConcurrency']) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bl-eff-'))
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
  const installed = join(stateDir, 'plugins')
  const a = stage(installed, 'plug')
  stage(installed, 'peer', ['records', 'workers'])
  let daemon = await startDaemon({ stateDir, port: 0, engine, workerConcurrency })
  cleanups.push(() => daemon.close())
  const api = (path: string, body?: unknown) => socketJson(daemon.socketPath, path, body)
  for (const id of ['alpha', 'beta']) expect((await api('/api/bots', { id, name: id })).status).toBe(201)
  const revision = (id: string) => daemon.plugins.list().find(({ pluginId }) => pluginId === id)!.revision
  const grant = (id: string, capabilities: string[], project = 'alpha', workerScopes?: string[]) =>
    api('/api/bots/' + project + '/plugin-grants', {
      pluginId: id, revision: revision(id), capabilities,
      workerScopes: workerScopes ?? (capabilities.includes('workers') ? ['round-a', 'round-b'] : []),
    })
  const effects = (id: string, projectId: string, hostEffects: unknown[], override = {}) =>
    api('/api/plugins/frame-call', {
      pluginId: id, revision: revision(id), slot: 'tabs', contribution: id + '.tab',
      command: id + '.do', projectId, params: { hostEffects }, ...override,
    })
  const call = (effect: unknown, id = 'plug', project = 'alpha') => effects(id, project, [effect])
  const restart = async () => {
    await daemon.close()
    daemon = await startDaemon({ stateDir, port: 0, engine, workerConcurrency })
  }
  return { api, grant, a, call, effects, revision, get daemon() { return daemon }, restart }
}

const put = (key: string, value: unknown, version = 0) => ({ op: 'records.put', key, value, version })
const get = (key: string) => ({ op: 'records.get', key })
const result = (effects: unknown[]) => ({ status: 200, body: { value: null, effects } })

test('record batches use scoped CAS, rollback, pagination, escaped UTF-8 budgets and durable namespaces', async () => {
  const ctx = await open()
  const { api, grant, call, effects } = ctx
  expect((await call(put('constructor', 'blocked'))).status).toBe(403)
  expect((await grant('peer', ['slots'])).status).toBe(403)
  expect((await grant('plug', ['records'])).status).toBe(200)
  expect((await grant('plug', ['records'], 'beta')).status).toBe(200)
  expect((await grant('peer', ['records'])).status).toBe(200)
  expect((await api('/api/bots/missing/plugin-grants', {
    pluginId: 'plug', revision: ctx.revision('plug'), capabilities: ['records'],
  })).status).toBe(404)
  expect(await call(get('constructor'))).toEqual(result([null]))
  const max = '漢'.repeat(2730)
  expect(await call(put('constructor', max))).toEqual(result([
    { key: 'constructor', version: 1, value: max, removed: false },
  ]))
  expect((await call(put('max', max + '漢'))).status).toBe(429)
  expect((await call(put('escaped', '\n'.repeat(4096)))).status).toBe(429)
  expect(await call(get('constructor'), 'plug', 'beta')).toEqual(result([null]))
  expect(await call(get('constructor'), 'peer')).toEqual(result([null]))
  expect((await call({ ...get('constructor'), projectId: 'beta' })).status).toBe(429)
  expect((await call({ ...get('constructor'), pluginId: 'peer' })).status).toBe(429)
  expect((await effects('plug', 'alpha', [put('temp', 1), put('constructor', 2)])).status).toBe(409)
  expect(await call(get('temp'))).toEqual(result([null]))
  expect(await call({ op: 'records.remove', key: 'constructor', version: 1 })).toEqual(result([
    { key: 'constructor', version: 2, value: null, removed: true },
  ]))
  expect((await call(put('constructor', 1, 1))).status).toBe(409)
  expect(await call({ op: 'records.list' })).toEqual(result([{ records: [], nextBefore: null }]))
  expect((await call(put('constructor', 'persisted', 2))).status).toBe(200)
  expect((await effects('plug', 'alpha', Array.from({ length: 9 }, () => get('constructor')))).status).toBe(429)
  expect((await effects('plug', 'alpha', Array.from({ length: 5 }, (_, i) =>
    put('chunk' + i, max)))).status).toBe(429)
  await ctx.restart()
  expect(await call(get('constructor'))).toEqual(result([
    { key: 'constructor', version: 3, value: 'persisted', removed: false },
  ]))
  writeFileSync(join(ctx.a, 'frame.html'), '<p>New revision</p>')
  const old = ctx.revision('plug')
  expect((await api('/api/plugins/reload', {})).status).toBe(200)
  expect(ctx.revision('plug')).not.toBe(old)
  expect((await effects('plug', 'alpha', [get('constructor')], { revision: old })).status).toBe(409)
  expect((await call(get('constructor'))).status).toBe(403)
  await grant('plug', ['records'])
  expect((await call(get('constructor'))).body.effects[0].value).toBe('persisted')
}, 15_000)

test('record quota, per-scope rate ceiling, and copy-safe pagination are enforced', async () => {
  const { grant, effects, call, restart } = await open()
  await grant('plug', ['records'])
  // Fill 256 keys in the 32 allowed eight-operation batches.
  for (let start = 0; start < 256; start += 8) {
    const batch = Array.from({ length: 8 }, (_, offset) => put('r' + (start + offset).toString().padStart(3, '0'), null))
    expect((await effects('plug', 'alpha', batch)).status).toBe(200)
  }
  expect((await call(get('r000'))).status).toBe(429)
  // A freshly restarted broker has a new rate window. The persistent quota is unchanged.
  await restart()
  expect((await call(put('overflow', 1))).status).toBe(429)
  const first = (await call({ op: 'records.list' })).body.effects[0]
  expect(first.records).toHaveLength(50)
  expect(first.nextBefore).toBe('r206')
  const next = (await call({ op: 'records.list', before: first.nextBefore })).body.effects[0]
  expect(next.records[0].key).toBe('r205')
  await grant('plug', ['records'], 'beta')
  expect(await call(get('r000'), 'plug', 'beta')).toEqual(result([null]))
}, 15_000)

test('revision and grant epoch are checked after a pending frame handler and MCP grant is checked at effect use', async () => {
  const ctx = await open()
  const { api, call, grant, daemon } = ctx
  let entered = Promise.withResolvers<void>()
  let complete = Promise.withResolvers<void>()
  async function delayed(params: unknown) {
    entered.resolve()
    await complete.promise
    return params
  }
  const manifest = Object.fromEntries(Object.entries(fixture('slow', ['records']))
    .filter(([key]) => key !== 'entry' && key !== 'version'))
  daemon.plugins.load({ ...manifest, revision: '1.0.0' }, new Map([['slow.do', delayed]]), new Map([['slow.tool', {
    description: 'Slow', inputSchema: { type: 'object' }, roles: ['coordinator'], invoke: delayed,
  }]]))
  await grant('slow', ['records'])
  const writing = call(put('key', 'forged'), 'slow')
  await entered.promise
  await grant('slow', [])
  await grant('slow', ['records'])
  complete.resolve()
  expect((await writing).status).toBe(403)
  expect(await call(get('key'), 'slow')).toEqual(result([null]))

  entered = Promise.withResolvers<void>()
  complete = Promise.withResolvers<void>()
  const changing = call(put('key', 'stale revision'), 'slow')
  await entered.promise
  daemon.plugins.load({ ...manifest, revision: '1.0.1' }, new Map([['slow.do', delayed]]), new Map([['slow.tool', {
    description: 'Slow', inputSchema: { type: 'object' }, roles: ['coordinator'], invoke: delayed,
  }]]))
  daemon.plugins.activate('slow', '1.0.0')
  complete.resolve()
  expect((await changing).status).toBe(403)
  // Re-activating the old revision requires a new user grant.
  expect(await call(get('key'), 'slow')).toMatchObject({ status: 403 })

  await grant('slow', ['records'])
  const { connection, revoke } = daemon.coordinatorMcp('alpha')
  entered = Promise.withResolvers<void>()
  complete = Promise.withResolvers<void>()
  const invoking = mcpCall(connection, 'slow.tool', { hostEffects: [put('key', 'expired MCP')] })
  await entered.promise
  revoke()
  complete.resolve()
  expect(await invoking).toMatchObject({ isError: true })
  expect(await call(get('key'), 'slow')).toEqual(result([null]))
  expect((await api('/api/plugins/slow/commands/slow.do', { hostEffects: [put('key', 'unscoped')] })).status).toBe(200)
  expect(await call(get('key'), 'slow')).toEqual(result([null]))
})

test('composer slash exact matches receive trusted scope and durable retry receipts', async () => {
  const ctx = await open()
  const { api, call, grant } = ctx
  await grant('plug', ['records'])
  const base = '/api/bots/alpha/messages'
  const input = { requestId: 'slash', text: '/run-plug  some objective' }
  const replies = await Promise.all([api(base, input), api(base, input)])
  expect(replies[0]).toEqual(replies[1])
  expect(replies[0]).toMatchObject({ status: 200, body: { slash: true, result: {
    value: { input: 'some objective', scope: { projectId: 'alpha', requestId: 'slash' } },
    effects: [{ version: 1 }],
  } } })
  expect(await call(get('slash'))).toMatchObject({ body: { effects: [{ version: 1, value: 'some objective' }] } })
  expect((await api(base, { ...input, text: 'ordinary now' })).status).toBe(409)
  expect((await api(base, { requestId: 'normal', text: '/run-plugger' })).status).toBe(201)
  expect((await api(base, { ...input, requestId: 'normal' })).status).toBe(409)
  expect((await api('/api/bots/beta/messages', input)).status).toBe(403)
  expect((await fetch('http://localhost:' + ctx.daemon.port + base, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  })).status).toBe(404)
  expect((await api(base, { requestId: 'real-design', text: '/design' })).body)
    .toMatchObject({ slash: true, result: { slash: 'design' } })
  expect((await api('/api/bots/alpha/snapshot')).body.messages).toMatchObject([{ text: '/run-plugger' }])
  await ctx.restart()
  expect(await api(base, input)).toEqual(replies[0])
  rmSync(ctx.a, { recursive: true })
  expect((await api('/api/plugins/reload', {})).status).toBe(200)
  expect(await api(base, input)).toEqual(replies[0])
  expect((await api(base, { ...input, requestId: 'after-disable' })).status).toBe(201)
}, 15_000)

test('project slot projections validate ownership, CAS, revision and frame byte limits', async () => {
  const ctx = await open()
  const { api, call, grant } = ctx
  await grant('plug', ['slots'])
  const base = '/api/bots/alpha'
  const foreign = (await api('/api/bots/beta/messages', { requestId: 'foreign', text: 'Foreign' })).body.id
  const local = (await api(base + '/messages', { requestId: 'local', text: 'Local' })).body.id
  const card = { op: 'slots.putFrame', slot: 'chatCards', id: 'card', contribution: 'plug.card',
    version: 0, data: {}, fallback: 'Fallback' }
  expect((await call({ ...card, messageId: foreign })).status).toBe(403)
  expect((await call({ ...card, messageId: local, contribution: 'peer.card' })).status).toBe(403)
  const data = '漢'.repeat(682)
  expect((await call({ ...card, messageId: local, data })).status).toBe(200)
  expect((await call({ ...card, messageId: local, data, version: 0 })).status).toBe(409)
  expect((await call({ ...card, messageId: local, data: data + '漢', version: 1 })).status).toBe(429)
  const rawFrame = { id: 'other', version: 0, slot: 'pinItems', contribution: 'plug.pin', data: null, fallback: 'Pin' }
  expect((await api(base + '/frame-records', {
    ...rawFrame, version: undefined, data: null, revision: ctx.revision('peer'),
    pluginId: 'peer', contribution: 'peer.pin',
  })).status).toBe(201)
  expect((await call({ ...rawFrame, op: 'slots.putFrame', version: 1 })).status).toBe(409)
  const tab = { op: 'slots.setTab', contribution: 'plug.tab', version: 0, data: { progress: 1 } }
  expect((await call(tab)).status).toBe(200)
  expect((await call({ ...tab, version: 1, data: { progress: 2 } })).status).toBe(200)
  const snapshot = (await api(base + '/snapshot')).body
  expect(snapshot.tabs).toMatchObject([{ pluginId: 'plug', version: 2, data: { progress: 2 } }])
  expect(snapshot.cards).toMatchObject([{ pluginId: 'plug', id: 'card', data, fallback: 'Fallback' }])
  expect((await api('/api/bots/beta/snapshot')).body).not.toHaveProperty('tabs')
  expect((await call({
    op: 'slots.removeFrame', id: 'card', contribution: card.contribution, slot: card.slot, version: 1,
  })).status).toBe(200)
  expect((await api(base + '/snapshot')).body).not.toHaveProperty('cards')
  expect((await call({ ...card, messageId: local, version: 0 })).status).toBe(409)
  expect((await call({
    op: 'slots.getFrame', id: 'card', contribution: card.contribution, slot: card.slot,
  })).body.effects[0]).toMatchObject({ removed: true, version: 2 })
})

test('scoped SSE invalidates after commit, filters foreign projects and plugins, and terminates on revocation', async () => {
  const ctx = await open()
  const { grant, call, daemon } = ctx
  const path = '/api/bots/alpha/plugin-events?pluginId=plug&revision=' + encodeURIComponent(ctx.revision('plug'))
  expect((await socketJson(daemon.socketPath, path)).status).toBe(403)
  expect((await socketJson(daemon.socketPath, path.split('&')[0])).status).toBe(400)
  await grant('plug', ['records', 'events'])
  await grant('plug', ['records'], 'beta')
  await grant('peer', ['records'])
  const response = await connectSocket(daemon.socketPath, path)
  cleanups.push(() => { response.destroy() })
  const lines = createInterface({ input: response })[Symbol.asyncIterator]()
  const nextEvent = async () => {
    for (;;) {
      const line = await lines.next()
      if (line.done) return
      if (line.value.startsWith('event: ')) return line.value
    }
  }
  expect(await nextEvent()).toBe('event: ready')
  const extra = await Promise.all(Array.from({ length: 31 }, () => connectSocket(daemon.socketPath, path)))
  cleanups.push(() => { for (const stream of extra) stream.destroy() })
  expect((await socketJson(daemon.socketPath, path)).status).toBe(429)
  for (const stream of extra) stream.destroy()
  expect((await call(put('event', 1))).status).toBe(200)
  expect(await nextEvent()).toBe('event: changed')
  expect(await lines.next()).toMatchObject({ value: 'data: {"projectIds":["alpha"]}' })
  expect((await call(get('event'))).body.effects[0].value).toBe(1)
  expect((await call(put('event', 2), 'plug', 'beta')).status).toBe(200)
  expect((await call(put('event', 3), 'peer')).status).toBe(200)
  await grant('plug', ['records'])
  expect(await nextEvent()).toBeUndefined()
  expect((await socketJson(daemon.socketPath, path)).status).toBe(403)
  expect((await fetch('http://localhost:' + daemon.port + path)).status).toBe(404)
})

test('worker scopes authorize handoff and queries; cancellation waits for old exit before a queued worker starts', async () => {
  const firstStarted = Promise.withResolvers<void>()
  const stopStarted = Promise.withResolvers<void>()
  const groupExited = Promise.withResolvers<void>()
  const secondStarted = Promise.withResolvers<void>()
  const never = Promise.withResolvers<never>()
  let starts = 0
  const engine: EngineAdapter = {
    engine: 'mock',
    async start(): Promise<EngineSession> {
      const first = ++starts === 1
      if (first) firstStarted.resolve()
      else secondStarted.resolve()
      return {
        id: 'session-' + starts,
        turn: async () => first ? never.promise : { status: 'completed', text: 'Second report' },
        interrupt: async () => {},
        stop: async () => {
          if (first) {
            stopStarted.resolve()
            await groupExited.promise
          }
        },
      }
    },
    resume: async () => { throw new Error('unexpected resume') },
  }
  const { grant, call, api } = await open(engine, { maxConcurrency: 1 })
  // Release the fixture before attempting daemon cleanup on failure.
  cleanups.push(() => { groupExited.resolve() })
  await grant('plug', ['workers'])
  const dispatch = { op: 'workers.handoff', requestId: 'launch', task: 'Scoped task', scope: 'round-a' }
  expect((await call({ ...dispatch, scope: 'no-grant' })).status).toBe(403)
  const first = (await call(dispatch)).body.effects[0]
  await firstStarted.promise
  expect((await call(dispatch)).body.effects[0]).toMatchObject({ id: first.id })
  expect((await call({ ...dispatch, task: 'conflict' })).status).toBe(409)
  expect((await call({ op: 'workers.get', scope: 'round-b', id: first.id })).body.effects[0]).toBeNull()
  expect((await call({ op: 'workers.get', scope: 'round-a', id: first.id }, 'plug', 'beta')).status).toBe(403)
  const query = { op: 'workers.get', scope: 'round-a', id: first.id }
  await grant('plug', ['workers'], 'beta')
  await grant('peer', ['workers'])
  expect(await call(query, 'plug', 'beta')).toEqual(result([null]))
  expect(await call(query, 'peer')).toEqual(result([null]))
  const second = (await call({ ...dispatch, scope: 'round-b' })).body.effects[0]
  expect(second.id).not.toBe(first.id)
  expect(second.status).toBe('queued')
  expect((await call({ op: 'workers.cancel', scope: 'round-b', id: first.id })).body.effects[0]).toBeNull()
  expect((await call({ op: 'workers.cancel', scope: 'round-a', id: first.id })).status).toBe(200)
  await stopStarted.promise
  expect(starts).toBe(1)
  expect((await call({ op: 'workers.list', scope: 'round-b' })).body.effects[0].workers)
    .toMatchObject([{ id: second.id, status: 'queued' }])
  expect((await api('/api/bots/alpha/snapshot')).body.workers).toEqual([])
  groupExited.resolve()
  await secondStarted.promise
  await vi.waitFor(async () => {
    const answer = await call({ op: 'workers.get', scope: 'round-b', id: second.id })
    expect(answer.body.effects[0]).toMatchObject({ status: 'completed', report: 'Second report' })
  })
  expect((await call({ op: 'workers.get', scope: 'round-a', id: first.id })).body.effects[0])
    .toMatchObject({ status: 'interrupted', report: null })
  expect((await api('/api/bots/alpha/snapshot')).body.messages).toEqual([])
})

test('queued scoped workers recheck permissions after a running worker releases the execution slot', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<{ status: 'completed'; text: string }>()
  let starts = 0
  const engine: EngineAdapter = {
    engine: 'mock',
    async start() {
      return { id: 'gate-' + ++starts, turn: async () => { entered.resolve(); return finish.promise },
        stop: async () => {}, interrupt: async () => {} }
    },
    resume: async () => { throw new Error('unexpected resume') },
  }
  const { api, grant, call } = await open(engine, { maxConcurrency: 1 })
  await grant('plug', ['workers'])
  await api('/api/bots/alpha/workers', { requestId: 'busy', task: 'Keep the slot occupied' })
  await entered.promise
  const effect = { op: 'workers.handoff', scope: 'round-a', task: 'Queued before revoke' }
  for (let i = 0; i < 8; i++) expect((await call({ ...effect, requestId: 'worker-' + i })).status).toBe(200)
  expect((await call({ ...effect, requestId: 'overflow' })).status).toBe(409)
  await grant('plug', [])
  finish.resolve({ status: 'completed', text: 'First completed' })
  await grant('plug', ['workers'])
  await vi.waitFor(async () => {
    const view = (await call({ op: 'workers.list', scope: 'round-a' })).body.effects[0]
    expect(view.workers).toHaveLength(8)
    expect(view.workers.every(({ status }: { status: string }) => status === 'interrupted')).toBe(true)
  })
  expect(starts).toBe(1)
})

test('probe H4: each effect needs its own capability in the project grant', async () => {
  const { grant, call } = await open()
  expect((await grant('plug', ['slots'])).status).toBe(200)
  expect((await call(put('k', 1))).status).toBe(403)
  expect((await call(get('k'))).status).toBe(403)
})

test('probe H12: a revoke and re-grant before the slot frees still interrupts old-epoch queued workers', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<{ status: 'completed'; text: string }>()
  let starts = 0
  const engine: EngineAdapter = {
    engine: 'mock',
    async start() {
      return {
        id: 'gate-' + ++starts,
        async turn() {
          entered.resolve()
          return finish.promise
        },
        stop: async () => {},
        interrupt: async () => {},
      }
    },
    resume: async () => { throw new Error('unexpected resume') },
  }
  const { api, grant, call } = await open(engine, { maxConcurrency: 1 })
  cleanups.push(() => finish.resolve({ status: 'completed', text: 'First completed' }))
  await grant('plug', ['workers'])
  await api('/api/bots/alpha/workers', { requestId: 'busy', task: 'Keep the slot occupied' })
  await entered.promise
  expect((await call({ op: 'workers.handoff', scope: 'round-a', task: 'Old epoch', requestId: 'old' })).status).toBe(200)
  await grant('plug', [])
  await grant('plug', ['workers'])
  finish.resolve({ status: 'completed', text: 'First completed' })
  await vi.waitFor(async () => {
    const view = (await call({ op: 'workers.list', scope: 'round-a' })).body.effects[0]
    expect(view.workers).toMatchObject([{ status: 'interrupted' }])
  })
  expect(starts).toBe(1)
})

test('probe H13: revoking the grant stops a running scoped worker', async () => {
  const entered = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const engine: EngineAdapter = {
    engine: 'mock',
    async start() {
      return {
        id: 'revoke',
        async turn(_task: string, signal: AbortSignal) {
          entered.resolve()
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
          return { status: 'completed' as const, text: 'Should not be stored' }
        },
        stop: async () => { stopped.resolve() },
        interrupt: async () => {},
      }
    },
    resume: async () => { throw new Error('unexpected resume') },
  }
  const { grant, call } = await open(engine)
  await grant('plug', ['workers'])
  const dispatched = await call({ op: 'workers.handoff', scope: 'round-a', task: 'Long', requestId: 'long' })
  expect(dispatched.status).toBe(200)
  const { id } = dispatched.body.effects[0]
  await entered.promise
  await grant('plug', [])
  await stopped.promise
  await grant('plug', ['workers'])
  await vi.waitFor(async () => {
    const view = (await call({ op: 'workers.get', scope: 'round-a', id })).body.effects[0]
    expect(view).toMatchObject({ status: 'interrupted', report: null })
  })
}, 15_000)

test('probe H18: plugin grants are refused over the loopback TCP listener', async () => {
  const ctx = await open()
  const response = await fetch('http://127.0.0.1:' + ctx.daemon.port + '/api/bots/alpha/plugin-grants', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pluginId: 'plug', revision: ctx.revision('plug'), capabilities: ['records'] }),
  })
  expect(response.status).toBe(404)
  expect((await ctx.call(get('k'))).status).toBe(403)
})

async function gated() {
  const ctx = await open()
  const gate = { entered: Promise.withResolvers<void>(), complete: Promise.withResolvers<void>() }
  cleanups.push(() => gate.complete.resolve())
  const { entry: _entry, version: _version, ...manifest } = fixture('slow', ['records', 'slots'])
  const load = (revision: string, handler: (params: unknown) => Promise<unknown>) =>
    ctx.daemon.plugins.load({ ...manifest, revision }, new Map([['slow.do', handler]]), new Map([['slow.tool', {
      description: 'Slow', inputSchema: { type: 'object' }, roles: ['coordinator'], invoke: handler,
    }]]))
  load('1.0.0', async (params) => {
    const { wait, out } = params as { wait?: boolean; out: unknown }
    if (wait) {
      gate.entered.resolve()
      await gate.complete.promise
    }
    return out
  })
  expect((await ctx.grant('slow', ['records', 'slots'])).status).toBe(200)
  const frame = (params: unknown, extra = {}) => ctx.api('/api/plugins/frame-call', {
    pluginId: 'slow', revision: '1.0.0', slot: 'tabs', contribution: 'slow.tab', command: 'slow.do',
    projectId: 'alpha', params, ...extra,
  })
  return { api: ctx.api, daemon: ctx.daemon, gate, load, frame }
}

test('probe H25: a frame instance removed during its handler refuses the handler effects', async () => {
  const { api, gate, frame } = await gated()
  expect((await api('/api/bots/alpha/frame-records', {
    pluginId: 'slow', revision: '1.0.0', contribution: 'slow.pin',
    id: 'pin1', slot: 'pinItems', data: null, fallback: 'Pin',
  })).status).toBe(201)
  const pinned = frame({ wait: true, out: { hostEffects: [put('key', 'stale')] } },
    { slot: 'pinItems', contribution: 'slow.pin', instance: 'pin1' })
  await gate.entered.promise
  const remove = { op: 'slots.removeFrame', slot: 'pinItems', id: 'pin1', contribution: 'slow.pin', version: 1 }
  expect((await frame({ out: { hostEffects: [remove] } })).status).toBe(200)
  gate.complete.resolve()
  expect((await pinned).status).toBe(403)
  expect((await frame({ out: { hostEffects: [get('key')] } })).body.effects[0]).toBeNull()
})

test('probe H26: an A to B to A revision swap during a handler refuses its result', async () => {
  const { gate, frame, load, daemon } = await gated()
  const pending = frame({ wait: true, out: { plain: true } })
  await gate.entered.promise
  load('1.0.1', async () => null)
  daemon.plugins.activate('slow', '1.0.0')
  gate.complete.resolve()
  expect((await pending).status).toBe(403)
})
