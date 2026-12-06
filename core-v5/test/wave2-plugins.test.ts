import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error jsdom is intentionally untyped in core-v5.
import { JSDOM } from 'jsdom'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import type { EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { mcpCall, socketJson } from './fixtures/socket.ts'

const memory = 'botling.memory'
const usage = 'botling.usage'
const disposals: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose()
})

async function open() {
  const stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'b5w2-')))
  disposals.push(() => rmSync(stateDir, { recursive: true, force: true }))
  const installed = join(stateDir, 'plugins')
  for (const plugin of [memory, usage]) {
    cpSync(new URL('../plugins/' + plugin, import.meta.url), join(installed, plugin), { recursive: true })
  }
  const workspace = join(stateDir, 'workspace')
  mkdirSync(join(workspace, '.bot/plugins', memory), { recursive: true })

  const prompts = new Map<string, SessionOptions>()
  function adapter(engine: EngineAdapter['engine']): EngineAdapter {
    async function start(options: SessionOptions, id: string = randomUUID()): Promise<EngineSession> {
      return {
        id,
        async turn(prompt, _signal, emit) {
          prompts.set(prompt, options)
          if (engine === 'agy') {
            emit({ type: 'usage', contextUsed: 17, contextLimit: 200 })
          } else if (prompt === 'usage turn') {
            emit({ type: 'usage', inputTokens: 5, outputTokens: 2, cacheReadTokens: 1 })
            emit({ type: 'usage', inputTokens: 5, outputTokens: 2, cacheReadTokens: 1 })
            emit({ type: 'usage', outputTokens: 3, cacheWriteTokens: 0, contextUsed: 30, contextLimit: 100 })
          }
          return { status: 'completed', text: 'done' }
        },
        async interrupt() {},
        async stop() {},
      }
    }
    return { engine, start, resume: (id, options) => start(options, id) }
  }
  const daemon = await startDaemon({ stateDir, port: null, coordinatorEngine: 'mock',
    engines: [adapter('mock'), adapter('agy')], pluginRoots: { builtin: undefined } })
  disposals.push(daemon.close)
  const api = (path: string, input?: unknown) => socketJson(daemon.socketPath, path, input)
  for (const input of [{ id: 'alpha', name: 'Alpha', cwd: workspace }, { id: 'beta', name: 'Beta' }]) {
    expect((await api('/api/bots', input)).status).toBe(201)
  }
  const manifest = (pluginId: string) => {
    const active = daemon.plugins.list().find((plugin) => plugin.pluginId === pluginId)
    if (!active) throw new Error('Missing active plugin ' + pluginId)
    return active
  }
  async function grant(pluginId: string, projectId = 'alpha', capabilities = manifest(pluginId).capabilities) {
    expect((await api('/api/bots/' + projectId + '/plugin-grants', {
      pluginId, revision: manifest(pluginId).revision, capabilities,
    })).status).toBe(200)
  }
  const frame = (pluginId: string, command: string, params: unknown, projectId = 'alpha',
    revision = manifest(pluginId).revision) => api('/api/plugins/frame-call', {
    pluginId, contribution: pluginId + '.tab', slot: 'tabs', revision, projectId, command, params,
  })
  const send = (text: string, projectId = 'alpha') =>
    api('/api/bots/' + projectId + '/messages', { requestId: randomUUID(), text })
  return { api, daemon, installed, manifest, grant, frame, send, prompts }
}

function openFrame(env: Awaited<ReturnType<typeof open>>, pluginId: string) {
  const { revision, ui: { tabs: [tab] } } = env.manifest(pluginId)
  function asset(path: string) {
    const bytes = env.daemon.plugins.asset(pluginId, revision, path)
    if (!bytes) throw new Error('Missing frame asset ' + path)
    return bytes.toString()
  }
  if (!tab?.entry) throw new Error('Missing frame entry')
  const { window } = new JSDOM(asset(tab.entry), { runScripts: 'outside-only' })
  disposals.push(() => window.close())
  for (const script of window.document.querySelectorAll('script[src]')) {
    window.eval(asset(script.getAttribute('src')))
  }
  asset(window.document.querySelector('link[rel=stylesheet]').getAttribute('href'))
  const { port1, port2 } = new MessageChannel()
  disposals.push(() => { port1.close(); port2.close() })
  const ready = Promise.withResolvers<unknown>()
  const calls: string[] = []
  port1.onmessage = async ({ data }) => {
    if (data === 'wave2') {
      port1.postMessage({ ccb: 'event', name: 'ready', data: null })
      ready.resolve(data)
      return
    }
    calls.push(data.method)
    try {
      const reply = await env.frame(pluginId, data.method, data.params)
      port1.postMessage({ ccb: 'reply', id: data.id, ok: reply.status === 200,
        value: reply.status === 200 ? reply.body : reply.status })
    } catch (error) {
      port1.postMessage({ ccb: 'reply', id: data.id, ok: false, value: String(error) })
    }
  }
  window.dispatchEvent(new window.MessageEvent('message', {
    origin: 'botling-pilot://desktop', source: window, ports: [port2], data: { ccb: 'pilot-connect', nonce: 'wave2' },
  }))
  return { ready: ready.promise, document: window.document, calls }
}

test('reads and replaces project records with CAS and injects bounded workspace Markdown into a real turn', async () => {
  const env = await open()
  const alpha = env.daemon.coordinatorMcp('alpha').connection
  const beta = env.daemon.coordinatorMcp('beta').connection
  const read = (input: object = {}) => mcpCall(alpha, 'memory_read', input)
  const write = (input: object) => mcpCall(alpha, 'memory_write', input)
  expect(await read()).toMatchObject({ isError: true })
  await env.grant(memory)
  await env.grant(memory, 'beta', ['records'])
  expect(await read()).toEqual({ value: null, effects: [null] })
  expect(await write({ markdown: 'Missing version' })).toMatchObject({ isError: true })
  expect(await write({ markdown: '界'.repeat(2731), version: 0 })).toMatchObject({ isError: true })
  const max = '界'.repeat(2730)
  expect(await write({ markdown: max, version: 0 })).toMatchObject({ effects: [{ value: max, version: 1 }] })
  expect(await write({ markdown: 'Stale', version: 0 })).toMatchObject({ isError: true })
  expect(await read()).toMatchObject({ effects: [{ value: max, version: 1 }] })
  expect(await mcpCall(beta, 'memory_read', {})).toEqual({ value: null, effects: [null] })

  const target = 'workspace'
  expect(await read({ target })).toEqual({ value: null, effects: [null] })
  expect(await write({ target, markdown: 'Missing hash' })).toMatchObject({ isError: true })
  const markdown = ['Workspace memory', ...Array<string>(149).fill('line'), 'hidden tail'].join('\n')
  const saved = await write({ target, markdown, expectedSha256: null })
  expect(saved).toMatchObject({ effects: [{ sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] })
  expect(await write({ target, markdown: 'Stale', expectedSha256: null })).toMatchObject({ isError: true })
  expect(await read({ target })).toMatchObject({ effects: [{ content: markdown, sha256: saved.effects[0].sha256 }] })

  const ui = openFrame(env, memory)
  await ui.ready
  await vi.waitFor(() => expect(ui.document.querySelector('#load').disabled).toBe(false))
  ui.document.querySelector('#load').click()
  await vi.waitFor(() => expect(ui.document.querySelector('#markdown').value).toBe(max))
  ui.document.querySelector('#markdown').value = '<img src="//outside.test">'
  ui.document.querySelector('#save').click()
  await vi.waitFor(() => expect(ui.document.querySelector('#status').textContent).toBe('已儲存'))
  expect(ui.document.querySelector('img')).toBeNull()
  expect(await read()).toMatchObject({ effects: [{ value: '<img src="//outside.test">', version: 2 }] })

  expect((await env.send('with memory')).status).toBe(201)
  expect((await env.send('without memory', 'beta')).status).toBe(201)
  await vi.waitFor(() => {
    const addition = env.prompts.get('with memory')?.systemAppend
    expect(addition).toContain('Project memory\n\nWorkspace memory')
    expect(addition).toContain('Memory excerpt truncated')
    expect(addition).not.toContain('hidden tail')
    expect(env.prompts.get('without memory')).toBeDefined()
    expect(env.prompts.get('without memory')?.systemAppend).toBeUndefined()
  }, { timeout: 3000 })
}, 15_000)

test('stores concurrent engine readings, scopes the summary to a project and reloads both live revisions', async () => {
  const env = await open()
  await env.grant(usage)
  await env.grant(usage, 'beta', ['records'])
  await env.grant(memory, 'alpha', ['records'])
  const alpha = env.daemon.coordinatorMcp('alpha').connection
  expect(await mcpCall(alpha, 'memory_write', { markdown: 'Keep across reload', version: 0 }))
    .toMatchObject({ effects: [{ version: 1 }] })
  const old = new Map([memory, usage].map((id) => [id, env.manifest(id).revision]))
  expect((await env.send('usage turn')).status).toBe(201)
  expect((await env.api('/api/bots/alpha/workers', { requestId: 'worker', task: 'job', engine: 'agy' })).status).toBe(202)
  await vi.waitFor(async () => {
    const reply = await env.frame(usage, 'usage_list', {})
    expect(reply.status).toBe(200)
    expect(reply.body.effects[0].records).toHaveLength(4)
    expect(reply.body.effects[0].nextBefore).toBeNull()
  }, { timeout: 3000, interval: 150 })
  expect(await env.frame(usage, 'usage_list', {}, 'beta')).toEqual({
    status: 200, body: { value: null, effects: [{ records: [], nextBefore: null }] },
  })
  expect((await env.frame(usage, 'usage_list', { before: '/' })).status).toBe(422)
  const { body: { effects: [{ records }] } } = await env.frame(usage, 'usage_list', {})
  const older = await env.frame(usage, 'usage_list', { before: records[1].key })
  expect(older.body.effects[0].records).toEqual(records.slice(2))

  const ui = openFrame(env, usage)
  await ui.ready
  await vi.waitFor(() => expect(ui.document.querySelector('#load').disabled).toBe(false))
  ui.document.querySelector('#load').click()
  await vi.waitFor(() => expect(ui.document.querySelector('#status').textContent).toBe('已彙總 4 筆用量事件'))
  const values = [...ui.document.querySelectorAll('tbody tr')].map((row) =>
    [...row.cells].map((cell) => cell.getAttribute('aria-label') ?? cell.textContent))
  expect(values).toEqual([
    ['Antigravity', '—', '—', '—', '—', '17 / 200'],
    ['mock', '10', '7', '2', '0', '30 / 100'],
  ])
  expect(ui.document.querySelector('th[aria-label=Antigravity] svg')).not.toBeNull()
  expect(ui.calls).toEqual(['usage_list'])

  for (const id of [memory, usage]) {
    writeFileSync(join(env.installed, id, 'frame.css'), '.toolbar { gap: 9px; }')
  }
  const maintainer = env.daemon.coordinatorMcp('maintainer').connection
  expect(await mcpCall(maintainer, 'plugins_reload', {})).toEqual({ rejected: [] })
  for (const id of [memory, usage]) {
    expect(env.manifest(id).revision).not.toBe(old.get(id))
    expect(env.daemon.plugins.asset(id, env.manifest(id).revision, 'frame.css')?.toString()).toContain('gap: 9px')
    expect(env.daemon.plugins.asset(id, old.get(id)!, 'frame.css')).toBeUndefined()
  }
  expect((await env.frame(usage, 'usage_list', {}, 'alpha', old.get(usage))).status).toBe(409)
  expect((await env.frame(usage, 'usage_list', {})).status).toBe(403)
  await env.grant(usage)
  expect((await env.frame(usage, 'usage_list', {})).body.effects[0].records).toHaveLength(4)
  expect(await mcpCall(alpha, 'memory_read', {})).toMatchObject({ isError: true })
  await env.grant(memory, 'alpha', ['records'])
  expect(await mcpCall(alpha, 'memory_read', {})).toMatchObject({ effects: [{ value: 'Keep across reload', version: 1 }] })
}, 15_000)
