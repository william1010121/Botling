import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error jsdom is intentionally untyped in core-v5.
import { JSDOM } from 'jsdom'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { pluginRecords } from '../src/db/schema.ts'
import type { EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { mcpCall, socketJson } from './fixtures/socket.ts'

const memory = 'botling.memory'
const usage = 'botling.usage'
const disposals: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose()
})

async function open({ withMemoryDirectory = true } = {}) {
  const stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'b5w2-')))
  disposals.push(() => rmSync(stateDir, { recursive: true, force: true }))
  const installed = join(stateDir, 'plugins')
  for (const plugin of [memory, usage]) {
    cpSync(new URL('../plugins/' + plugin, import.meta.url), join(installed, plugin), { recursive: true })
  }
  const workspace = join(stateDir, 'workspace')
  const memoryDirectory = join(workspace, '.bot/plugins', memory)
  mkdirSync(withMemoryDirectory ? memoryDirectory : workspace, { recursive: true })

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
          } else if (prompt === 'at usage capacity' || prompt === 'after usage capacity') {
            emit({ type: 'usage', inputTokens: prompt === 'at usage capacity' ? 236 : 9999 })
          }
          return { status: 'completed', text: 'done: ' + prompt }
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
  return { api, daemon, stateDir, installed, memoryDirectory, manifest, grant, frame, send, prompts }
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

test('explains the missing workspace directory and lets the user reload after a conflicting edit', async () => {
  const env = await open({ withMemoryDirectory: false })
  await env.grant(memory)
  const target = 'workspace'
  expect(await env.frame(memory, 'memory_read', { target })).toMatchObject({ status: 403 })
  expect(await env.frame(memory, 'memory_write', { target, markdown: 'Draft', expectedSha256: null }))
    .toMatchObject({ status: 403 })
  expect(await env.frame(memory, 'memory_read', {})).toMatchObject({ status: 200 })

  const ui = openFrame(env, memory)
  await ui.ready
  const source = ui.document.querySelector('#source')
  const help = ui.document.querySelector('#workspace-help')
  const load = ui.document.querySelector('#load')
  const save = ui.document.querySelector('#save')
  const editor = ui.document.querySelector('#markdown')
  const status = ui.document.querySelector('#status')
  await vi.waitFor(() => expect(source.disabled).toBe(false))
  expect(help.hidden).toBe(true)
  source.value = target
  source.dispatchEvent(new ui.document.defaultView.Event('change'))
  expect(help.hidden).toBe(false)
  expect(help.textContent).toContain('.bot/plugins/botling.memory/')
  load.click()
  await vi.waitFor(() => expect(status.textContent).toContain('在專案內建立 .bot/plugins/botling.memory/ 後重試'))
  expect(save.disabled).toBe(true)

  mkdirSync(env.memoryDirectory, { recursive: true })
  load.click()
  await vi.waitFor(() => expect(save.disabled).toBe(false))
  expect(editor.value).toBe('')
  expect(await env.frame(memory, 'memory_write', { target, markdown: 'Concurrent edit', expectedSha256: null }))
    .toMatchObject({ status: 200 })
  editor.value = 'Draft'
  save.click()
  await vi.waitFor(() => expect(status.textContent).toContain('重新讀取記憶'))
  expect(editor.value).toBe('Draft')
  expect(editor.disabled).toBe(false)
  expect(save.disabled).toBe(true)
  load.click()
  await vi.waitFor(() => expect(editor.value).toBe('Concurrent edit'))
  expect(save.disabled).toBe(false)
}, 15_000)

test('keeps turns working and shows retained usage when the project reaches the 256-event limit', async () => {
  const env = await open()
  await env.grant(usage)
  const hook = env.daemon.plugins.hookTargets('alpha', 'onUsage')
    .find(({ manifest }) => manifest.pluginId === usage)?.handler
  if (!hook) throw new Error('Missing usage hook')
  expect(await hook({ engine: ['mock'], timestamp: 1, inputTokens: 1 })).toBeNull()

  // Seed accepted history to exercise the actual capacity boundary without bypassing the broker's hook rate limit.
  const storage = openDatabase(join(env.stateDir, 'core.sqlite'))
  try {
    storage.db.insert(pluginRecords).values(Array.from({ length: 255 }, (_, index) => ({
      projectId: 'alpha', pluginId: usage, key: '00000000001:mock:' + index.toString(36) + ':1:::::',
      version: 1, value: 'null',
    }))).run()
  } finally {
    storage.close()
  }

  expect((await env.send('at usage capacity')).status).toBe(201)
  const ui = openFrame(env, usage)
  await ui.ready
  const load = ui.document.querySelector('#load')
  const older = ui.document.querySelector('#older')
  const status = ui.document.querySelector('#status')
  const inputTotal = () => ui.document.querySelector('#rows tr td')?.textContent
  expect(ui.document.querySelector('#retention').textContent).toContain('每個專案保留前 256 筆用量事件')
  await vi.waitFor(async () => {
    const { body } = await env.frame(usage, 'usage_list', {})
    expect(body.effects[0].records[0].key.split(':')[3]).toBe((236).toString(36))
    expect(load.disabled).toBe(false)
  }, { timeout: 3000, interval: 150 })

  const failedHook = vi.spyOn(console, 'error').mockImplementation(() => {})
  disposals.push(() => failedHook.mockRestore())
  expect((await env.send('after usage capacity')).status).toBe(201)
  await vi.waitFor(async () => {
    const { body } = await env.api('/api/bots/alpha/snapshot')
    expect(body.messages).toContainEqual(expect.objectContaining({ text: 'done: after usage capacity' }))
    expect(body.usageTelemetry).toMatchObject({ mock: { inputTokens: 9999 } })
    expect(failedHook).toHaveBeenCalledWith('Plugin hook failed:', usage, 'onUsage')
  }, { timeout: 3000 })

  load.click()
  await vi.waitFor(() => expect(status.textContent).toBe('已彙總 50 筆用量事件'))
  for (const count of [100, 150, 200, 250, 256]) {
    older.click()
    await vi.waitFor(() => expect(status.textContent).toContain('已彙總 ' + count + ' 筆用量事件'))
  }
  expect(older.hidden).toBe(true)
  expect(status.textContent).toContain('已達上限，後續事件不列入統計')
  expect(inputTotal()).toBe('491')
}, 15_000)
