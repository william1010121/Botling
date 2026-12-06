import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { and, eq } from 'drizzle-orm'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { pluginGrants } from '../src/db/schema.ts'
import type { EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { defineTool } from '../src/mcp/tools.ts'
import { threadInput } from '../src/surfaces/input.ts'
import { connectSocket, mcpCall, socketJson } from './fixtures/socket.ts'

const root = '/api/bots/alpha'
const base = root + '/surfaces'
const center = root + '/event-center'
const research = 'research-os'
const duel = 'design-duel-pilot'
const note = 'botling.note'
const run = promisify(execFile)
const dirs: string[] = []
const daemons: Awaited<ReturnType<typeof startDaemon>>[] = []
const temp = () => {
  const path = mkdtempSync(join(tmpdir(), 'surf-'))
  dirs.push(path)
  return path
}

afterEach(async () => {
  vi.useRealTimers()
  for (const daemon of daemons.splice(0)) await daemon.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Connection = NonNullable<SessionOptions['mcp']>
type Turn = { options: SessionOptions; prompt: string; signal: AbortSignal }
function adapter(execute: (input: Turn) => Promise<string>, stop = async () => {}) {
  const start = vi.fn(async (options: SessionOptions): Promise<EngineSession> => ({
    id: randomUUID(), interrupt: async () => {}, stop,
    async turn(prompt, signal) { return { status: 'completed', text: await execute({ options, prompt, signal }) } },
  }))
  const resume = vi.fn(async (): Promise<EngineSession> => { throw new Error('Surface sessions cannot resume') })
  return { engine: 'codex', start, resume } satisfies EngineAdapter
}

async function fixture(engine?: EngineAdapter, builtin?: string, maxConcurrency?: number) {
  const stateDir = temp()
  const cwd = temp()
  const workspace = temp()
  const options = { stateDir, port: 0, cwd, engine, pluginRoots: builtin ? { builtin } : undefined,
    workerConcurrency: { maxConcurrency },
    surfacePilot: engine ? { verifiedAdapter: engine, workspaces: new Map([['alpha', workspace]]) } : true as const }
  async function launch(overrides: Partial<Parameters<typeof startDaemon>[0]> = {}) {
    const daemon = await startDaemon({ ...options, ...overrides })
    daemons.push(daemon)
    return { daemon, api: (path: string, input?: unknown) => socketJson(daemon.socketPath, path, input) }
  }
  const first = await launch()
  await first.api('/api/bots', { id: 'alpha', name: 'Alpha' })
  await first.api('/api/bots', { id: 'beta', name: 'Beta' })
  return { ...first, launch, workspace, stateDir }
}

type Api = Awaited<ReturnType<typeof fixture>>['api']
async function grant(api: Api, surfaceId: string, project = root, revoke = false) {
  const { body } = await api('/api/plugins')
  const { revision } = body.find(({ pluginId }: { pluginId: string }) => pluginId === surfaceId)
  expect((await api(project + '/plugin-grants', { pluginId: surfaceId, revision,
    capabilities: revoke ? [] : ['surfaces'] })).status).toBe(200)
}

function workstream(input: object = {}) {
  return { title: '12/7 charts', outcome: 'Finish charts', deliverableIds: ['figures'], dependsOn: [],
    status: 'running', owner: 'Alpha', priority: 'required', source: 'fixture',
    observedAt: Date.now() - 3_600_000, resources: [], ...input }
}
async function create(api: Api, surfaceId = research, requestId = 'create-one',
  refs: object[] = [], project = root) {
  const input = { requestId, kind: 'create', target: { surfaceId }, refs,
    input: surfaceId === research ? workstream() : { title: 'Tabs', brief: 'Separate views from conversations' } }
  const result = await api(project + '/surfaces/emit', input)
  expect(result.status).toBe(200)
  return { ...result.body, input }
}

async function listTools(connection: Connection) {
  const response = await fetch(connection.url, { method: 'POST', headers: {
    authorization: 'Bearer ' + connection.token, 'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
  expect(response.status).toBe(200)
  return (await response.json()).result.tools.map(({ name }: { name: string }) => name).sort()
}

test('registers Chat and an optional Note frame, keeps Phase A entry points, and gates the pilot to the local socket',
  async () => {
    const { api, daemon, launch } = await fixture()
    expect((await api('/api/capabilities')).body).toMatchObject({ surfaces: true, surfaceDesktop: true })
    expect((await api(base)).body).toEqual(expect.arrayContaining([
      expect.objectContaining({ surfaceId: 'chat', granted: true, view: { kind: 'chat' } }),
      expect.objectContaining({ surfaceId: note, granted: false, view: expect.objectContaining({ kind: 'frame' }) }),
    ]))
    expect((await api(base + '/open', { target: { surfaceId: note } })).status).toBe(403)
    await grant(api, note)
    expect(await api(base + '/open', { target: { surfaceId: note } })).toEqual({
      status: 200, body: { projectId: 'alpha', surfaceId: note },
    })
    expect((await api('/api/plugins/' + note + '/commands/note.outline', { markdown: 'first cell' })).status).toBe(200)
    expect((await api(base + '/chat/messages', { requestId: 'chat-send', text: 'Chat only' })).status).toBe(201)
    expect((await api(base + '/chat/thread')).body.messages).toMatchObject([{ text: 'Chat only' }])
    expect((await api(base + '/' + note + '/thread')).body).toMatchObject({
      route: { projectId: 'alpha', surfaceId: note }, messages: [], execution: 'verified-engine-required',
    })
    expect(await api(base + '/' + note + '/messages', { requestId: 'note-send', text: 'Note only' })).toEqual({
      status: 409, body: { error: 409, reason: 'verified-engine-required' },
    })
    expect((await fetch('http://127.0.0.1:' + daemon.port + base)).status).toBe(404)
    expect((await fetch('http://127.0.0.1:' + daemon.port + '/api/events?surfaces=1')).status).toBe(404)
    const ssh = await launch({ stateDir: temp(), port: null, sshUnix: true })
    const sshCapabilities = await ssh.api('/api/capabilities')
    expect(sshCapabilities.status).toBe(200)
    expect(sshCapabilities.body).not.toHaveProperty('surfaces')
    const sshReply = await connectSocket(ssh.daemon.socketPath, base)
    expect(sshReply.statusCode).toBe(404)
    sshReply.resume()
    await daemon.close()
    const disabled = await launch({ surfacePilot: undefined })
    const disabledReply = await connectSocket(disabled.daemon.socketPath, base)
    expect(disabledReply.statusCode).toBe(404)
    disabledReply.resume()
    expect((await disabled.api(root + '/snapshot')).body.messages).toMatchObject([{ text: 'Chat only' }])
  })

test('binds fresh jobs, thread history and MCP to the selected Surface and entity', async () => {
  const next = [
    Promise.withResolvers<Turn>(), Promise.withResolvers<Turn>(),
    Promise.withResolvers<Turn>(), Promise.withResolvers<Turn>(),
  ]
  const holds = next.map(() => Promise.withResolvers<string>())
  let i = 0
  const engine = adapter(async (turn) => {
    const index = i++
    next[index].resolve(turn)
    return holds[index].promise
  })
  const { api, daemon, workspace } = await fixture(engine)
  for (const id of [note, research, duel]) await grant(api, id)
  const chatGrant = daemon.coordinatorMcp('alpha')
  expect(await listTools(chatGrant.connection)).not.toContain('research.observe')
  expect(await mcpCall(chatGrant.connection, 'surface_open', { projectId: 'beta', target: { surfaceId: note } }))
    .toMatchObject({ isError: true })
  expect(await mcpCall(chatGrant.connection, 'surface_open', { target: { surfaceId: note } }))
    .toEqual({ projectId: 'alpha', surfaceId: note })
  await api(root + '/messages', { requestId: 'chat', text: 'CHAT-SECRET' })
  const evidence = { surfaceId: 'chat', entityId: '1' }
  const instance = await create(api, research, 'create-research', [evidence])
  const otherInstance = await create(api, research, 'create-other')
  const send = { requestId: 'same-id', text: 'RESEARCH-ONE', entityId: instance.target.entityId }
  const one = await api(base + '/' + research + '/messages', send)
  expect(one.status).toBe(200)
  expect(await api(base + '/' + research + '/messages', send)).toEqual(one)
  expect((await api(base + '/' + research + '/messages', { ...send, text: 'changed' })).status).toBe(409)
  const first = await next[0].promise
  expect(first.options.cwd).toBe(realpathSync.native(workspace))
  expect(first.prompt).not.toContain('CHAT-SECRET')
  const conn = first.options.mcp!
  expect(await listTools(conn)).toEqual(['html_preview', 'html_render', 'research.observe', 'surface_emit', 'surface_open'])
  expect(await mcpCall(conn, 'app_task_checkpoint', {})).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'note.outline', { markdown: 'hello' })).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'surface_open', { target: { surfaceId: research } })).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'surface_open', { target: { surfaceId: duel } })).toMatchObject({ isError: true })
  const emit = { requestId: 'handoff', kind: 'link', target: { surfaceId: 'chat' }, refs: [instance.target] }
  expect(await mcpCall(conn, 'surface_emit', { ...emit, refs: [evidence] })).toMatchObject({ isError: true })
  const withinSurface = { ...emit, requestId: 'same-surface-link' }
  expect(await mcpCall(conn, 'surface_emit', { ...withinSurface, target: otherInstance.target }))
    .toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'surface_emit', { ...withinSurface, target: instance.target }))
    .toMatchObject({ status: 'linked' })
  expect(await mcpCall(conn, 'surface_emit', { ...emit, refs: [otherInstance.target] }))
    .toMatchObject({ isError: true })
  const link = await mcpCall(conn, 'surface_emit', emit)
  expect(link).toMatchObject({ status: 'linked' })
  expect(await mcpCall(conn, 'surface_emit', emit)).toEqual(link)
  const observation = { requestId: 'observe-1', expectedVersion: 1, input: {
    runId: 'run', cohort: 'all', metric: 'runs', sourceSeq: 1, observedAt: Date.now(), done: 1, total: 4, evidence,
  } }
  expect(await mcpCall(conn, 'research.observe', { ...observation, input: { ...observation.input, done: 5 } }))
    .toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'research.observe', { ...observation, target: { surfaceId: duel } }))
    .toMatchObject({ isError: true })
  const unrelated = await api(root + '/messages', { requestId: 'unattached', text: 'Unattached evidence' })
  expect(unrelated.status).toBe(201)
  expect(await mcpCall(conn, 'research.observe', { ...observation, input: {
    ...observation.input, evidence: { surfaceId: 'chat', entityId: String(unrelated.body.id) },
  } })).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'research.observe', observation)).toMatchObject({ entityVersion: 2 })
  expect(await mcpCall(conn, 'research.observe', observation)).toMatchObject({ entityVersion: 2 })
  expect((await api(base + '/chat/view')).body.links).toHaveLength(1)
  const visual = await mcpCall(conn, 'html_render', { requestId: 'visual', title: 'Research plot',
    html: '<svg viewBox="0 0 100 50"><text y="20">Research plot</text></svg>' })
  expect(visual).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), title: 'Research plot' })
  holds[0].resolve('RESEARCH-REPLY')

  expect((await api(base + '/' + note + '/messages', { requestId: 'same-id', text: 'NOTE-ONE' })).status).toBe(200)
  const second = await next[1].promise
  expect(second.prompt).not.toMatch(/RESEARCH|CHAT-SECRET/)
  expect(await listTools(second.options.mcp!)).toEqual(['html_preview', 'html_render', 'note.outline', 'surface_emit', 'surface_open'])
  expect(await mcpCall(second.options.mcp!, 'note.outline', { markdown: '<!-- cell: a -->\nhello' }))
    .toEqual([expect.objectContaining({ kind: 'text', id: 'a', text: 'hello' })])
  holds[1].resolve('NOTE-REPLY')

  expect((await api(base + '/' + research + '/messages', { ...send, requestId: 'follow-up' })).status).toBe(200)
  const third = await next[2].promise
  expect(third.prompt).not.toMatch(/NOTE|CHAT-SECRET/)
  expect(JSON.parse(third.prompt).history).toEqual([{ text: 'RESEARCH-ONE', reply: 'RESEARCH-REPLY' }])
  holds[2].resolve('RESEARCH-FOLLOW-UP')
  expect((await api(base + '/' + duel + '/messages', { requestId: 'same-id', text: 'DUEL' })).status).toBe(200)
  const fourth = await next[3].promise
  expect(fourth.prompt).not.toMatch(/NOTE|RESEARCH|CHAT-SECRET/)
  holds[3].resolve('DUEL-REPLY')
  expect(engine.resume).not.toHaveBeenCalled()

  expect((await api(base + '/' + research + '/thread')).body.messages).toEqual([
    expect.objectContaining({ text: 'RESEARCH-ONE', reply: 'RESEARCH-REPLY', htmlRenders: [visual] }),
    expect.objectContaining({ text: 'RESEARCH-ONE' }),
  ])
  expect((await api(base + '/' + note + '/thread')).body.messages)
    .toEqual([expect.objectContaining({ text: 'NOTE-ONE', reply: 'NOTE-REPLY' })])
  expect((await api(root + '/snapshot')).body.messages)
    .toMatchObject([{ text: 'CHAT-SECRET' }, { text: 'Unattached evidence' }])
})

test('rejects spoofed project and reference, revokes in-flight tool writes and waits for confirmed exit',
  async () => {
    const entered = Promise.withResolvers<Connection>()
    const replacement = Promise.withResolvers<Connection>()
    const executing = Promise.withResolvers()
    const effect = Promise.withResolvers<unknown>()
    const finishedTurn = Promise.withResolvers<string>()
    const stopping = Promise.withResolvers()
    const stopped = Promise.withResolvers()
    let runs = 0
    const engine = adapter(async ({ options }) => {
      if (++runs === 1) {
        entered.resolve(options.mcp!)
        return finishedTurn.promise
      }
      replacement.resolve(options.mcp!)
      return 'done'
    }, async () => {
      if (runs === 1) {
        stopping.resolve()
        await stopped.promise
      }
    })
    const { api, daemon } = await fixture(engine, temp())
    daemon.plugins.load({
      pluginId: research, revision: '2.0.0', capabilities: ['surfaces'], mcp: { tools: [{ id: 'research.observe' }] },
      surface: { schemaVersion: 1, executionScopes: ['thread'], allowedToolsByRole: { worker: ['research.observe'] },
        acceptedCommands: ['open', 'create', 'observe'], acceptsFrom: ['chat'] },
    }, new Map(), new Map([['research.observe', defineTool('Delayed observation', ['worker'], z.strictObject({}),
      () => { executing.resolve(); return effect.promise })]]))
    await grant(api, research)
    await grant(api, research, '/api/bots/beta')
    daemon.plugins.load({ pluginId: duel, revision: '1.0.0', capabilities: ['surfaces'],
      surface: { schemaVersion: 1, executionScopes: ['thread'], allowedToolsByRole: { worker: [] },
        acceptedCommands: ['open'], acceptsFrom: ['chat'] },
    }, new Map())
    await grant(api, duel)
    const alpha = await create(api)
    const beta = await create(api, research, 'create-one', [], '/api/bots/beta')
    expect((await api(base + '/open', { target: beta.target })).status).toBe(409)
    expect((await api(base + '/open', { projectId: 'beta', target: beta.target })).status).toBe(400)
    expect((await api(base + '/emit', { ...alpha.input, requestId: 'forged-ref', refs: [beta.target] })).status).toBe(409)
    expect((await api(base + '/emit', { ...alpha.input, requestId: 'spoofing', source: research })).status).toBe(400)
    const sent = await api(base + '/' + research + '/messages', {
      requestId: 'async-tool', text: 'hold here', entityId: alpha.target.entityId,
    })
    expect(sent.status).toBe(200)
    const old = await entered.promise
    const call = mcpCall(old, 'research.observe', {})
    await executing.promise
    const queued = await api(base + '/' + duel + '/messages', { requestId: 'queued', text: 'second' })
    try {
      await grant(api, research, root, true)
      await stopping.promise
      expect(engine.start).toHaveBeenCalledTimes(1)
      expect((await api(base + '/' + duel + '/jobs/' + queued.body.id)).body.status).toBe('queued')
      await grant(api, research)
      effect.resolve({ hostEffects: [{ requestId: 'denied', expectedVersion: 1, input: {
        runId: 'run', cohort: 'a', metric: 'steps', sourceSeq: 1, observedAt: Date.now(), done: 1, total: 2,
        evidence: alpha.target,
      } }] })
      expect(await call).toMatchObject({ isError: true })
      expect((await api(base + '/' + research + '/view')).body.state[0].version).toBe(1)
    } finally {
      effect.resolve(null)
      finishedTurn.resolve('stale')
      stopped.resolve()
    }
    await replacement.promise
    expect((await api(base + '/' + research + '/jobs/' + sent.body.id)).body)
      .toMatchObject({ status: 'interrupted', report: null, exitPending: false })
  })

test('replays the audit fixture through the socket and tracks workstream dependencies and freshness', async () => {
  const { api, daemon } = await fixture()
  await grant(api, research)
  const script = fileURLToPath(new URL('../scripts/seed-surface-pilot.ts', import.meta.url))
  const seed = async () => JSON.parse((await run(process.execPath, [script, daemon.socketPath, 'alpha'])).stdout)
  const ids = await seed()
  expect(await seed()).toEqual(ids)
  const { body } = await api(base + '/' + research + '/view')
  expect(body.state).toHaveLength(5)
  const byId = new Map(body.state.map((row: { id: string }) => [row.id, row]))
  expect(byId.get(ids['dec-7'])).toMatchObject({
    stale: true, data: { dependsOn: [ids.evaluation], deliverableIds: ['dec-7-charts'] },
  })
  expect(byId.get(ids.evaluation)).toMatchObject({ data: { dependsOn: [ids['mf-3mean'], ids['wave-1']] } })
  expect(byId.get(ids['mf-3mean'])).toMatchObject({ data: { resources: [{ host: '4090-3', kind: 'GPU' }] } })
  expect(byId.get(ids.cpu)).toMatchObject({ data: { resources: [{ host: '4090-3', kind: 'CPU' }] } })
  expect((await api(center)).body).toMatchObject({ entries: [], pending: [] })
})

test('atomically confirms a Duel job once, and rediscovers its report after restart', async () => {
  const accepted = Promise.withResolvers<Turn>()
  const hold = Promise.withResolvers<string>()
  const engine = adapter(async (turn) => {
    accepted.resolve(turn)
    return hold.promise
  })
  const { api, daemon, launch } = await fixture(engine)
  await grant(api, duel)
  const outline = await api(root + '/messages', { requestId: 'brief', text: 'Selected brief' })
  const ref = { surfaceId: 'chat', entityId: String(outline.body.id) }
  const entry = await create(api, duel, 'duel-start', [ref])
  const confirm = { requestId: 'confirm-1', kind: 'confirm', target: entry.target, expectedVersion: 1 }
  const [first, second] = await Promise.all([api(base + '/emit', confirm), api(base + '/emit', confirm)])
  expect(first.status).toBe(200)
  expect(first).toEqual(second)
  expect(first.body).toMatchObject({ status: 'queued', entityVersion: 2 })
  expect((await api(base + '/emit', { ...confirm, requestId: 'confirm-2' })).body)
    .toEqual({ error: 409, currentVersion: 2 })
  expect((await api(base + '/emit', { ...confirm, requestId: 'confirm-2', expectedVersion: 2 })).status).toBe(409)
  const turn = await accepted.promise
  expect(JSON.parse(turn.prompt)).toMatchObject({ entity: entry.target.entityId, refs: [ref] })
  expect(await listTools(turn.options.mcp!)).toEqual(['surface_emit', 'surface_open'])
  const job = base + '/' + duel + '/jobs/' + first.body.worker.id
  hold.resolve('Duel output')
  await vi.waitFor(async () => expect((await api(job)).body).toMatchObject({
    status: 'completed', report: 'Duel output', exitPending: false,
  }))
  await daemon.close()
  const recovered = await launch()
  expect(await recovered.api(base + '/emit', confirm)).toEqual(first)
  expect((await recovered.api(job)).body.report).toBe('Duel output')
  expect((await recovered.api(base + '/' + duel + '/view?entity=' + entry.target.entityId)).body.state[0])
    .toMatchObject({ version: 2, data: { status: 'confirmed' },
      command: { workerId: first.body.worker.id, status: 'completed', report: 'Duel output' } })
  expect(engine.start).toHaveBeenCalledTimes(1)
})

test('leaves recovered queue intent frozen when the pilot is off', async () => {
  const entered = Promise.withResolvers<Turn>()
  const recovered = Promise.withResolvers<Turn>()
  const done = Promise.withResolvers<string>()
  let attempts = 0
  const engine = adapter(async (turn) => {
    if (++attempts === 1) {
      entered.resolve(turn)
      return done.promise
    }
    recovered.resolve(turn)
    return 'Recovered reply'
  })
  const { api, daemon, launch } = await fixture(engine)
  await grant(api, research)
  const path = base + '/' + research + '/messages'
  const first = await api(path, { requestId: 'first', text: 'Started' })
  await entered.promise
  const second = await api(path, { requestId: 'second', text: 'Durable intent' })
  expect(second.body.status).toBe('queued')
  const close = daemon.close()
  done.resolve('Closing')
  await close
  const disabled = await launch({ surfacePilot: undefined })
  expect(engine.start).toHaveBeenCalledTimes(1)
  await disabled.daemon.close()
  const enabled = await launch()
  expect((await recovered.promise).prompt).toContain('Durable intent')
  await vi.waitFor(async () => {
    const rows = (await enabled.api(base + '/' + research + '/thread')).body.messages
    expect(rows).toMatchObject([
      { workerId: first.body.id, status: 'interrupted', reply: null },
      { workerId: second.body.id, status: 'completed', reply: 'Recovered reply' },
    ])
  })
})

test('routes 139 routine updates away from Chat and recovers an idempotent decision with its evidence', async () => {
  const { api, daemon, launch } = await fixture()
  await grant(api, research)
  const entry = await create(api)
  const target = entry.target
  const source = { surfaceId: 'chat', entityId: String((await api(root + '/messages',
    { requestId: 'evidence', text: 'Last-epoch evidence' })).body.id) }
  const post = (sourceEventId: string, event: object, historical = false) =>
    api(center + '/events', { sourceEventId, target, event, historical })
  const surfaceChanges = await connectSocket(daemon.socketPath, base + '/changes')
  const chatChanges = await connectSocket(daemon.socketPath, '/api/events')
  const desktopChanges = await connectSocket(daemon.socketPath, '/api/events?surfaces=1')
  const desktopStream = desktopChanges[Symbol.asyncIterator]()
  const surfaceStream = surfaceChanges[Symbol.asyncIterator]()
  const chatStream = chatChanges[Symbol.asyncIterator]()
  try {
    expect(String((await surfaceStream.next()).value)).toContain('event: ready')
    expect(String((await chatStream.next()).value)).toContain('event: ready')
    expect(String((await desktopStream.next()).value)).toContain('event: ready')
    const firstSilent = await post('progress', { kind: 'progress', summary: 'First update' })
    expect(firstSilent.body.priority).toBe(3)
    expect(String((await surfaceStream.next()).value)).toContain('event: changed')
    expect(String((await desktopStream.next()).value)).toContain('["alpha"]')
    // A later Chat write is the first cause visible on the Chat SSE stream.
    const beta = await api('/api/bots/beta/messages', { requestId: 'next', text: 'Only Chat invalidation' })
    expect(beta.status).toBe(201)
    expect(String((await chatStream.next()).value)).toContain('["beta"]')
  } finally {
    surfaceChanges.destroy()
    chatChanges.destroy()
    desktopChanges.destroy()
  }
  for (let i = 0; i < 139; i++) {
    const event = i % 2 ? { kind: 'heartbeat' } : { kind: 'progress', summary: 'Routine ' + i }
    expect((await post('routine-' + i, event)).body.priority).toBe(i % 2 ? 4 : 3)
  }
  const options = [
    { id: 'substitute', label: 'Replace qualified cells', result: 'approved' },
    { id: 'keep', label: 'Keep original outputs', result: 'rejected' },
  ]
  const decision = { kind: 'decision', gate: 'last-epoch', evidence: [source], options }
  expect((await post('historical', decision, true)).body.decisionId).toBeUndefined()
  expect((await api(center)).body).toMatchObject({ entries: [], pending: [] })
  const first = await post('ask', decision)
  expect(first.body.priority).toBe(1)
  expect(await post('ask', decision)).toEqual(first)
  expect((await post('ask', { ...decision, options: options.slice().reverse() })).status).toBe(409)
  expect((await post('ask-other-source-id', decision)).body.decisionId).toBe(first.body.decisionId)
  const before = (await api(center)).body
  expect(before.projectId).toBe('alpha')
  expect(before.entries).toMatchObject([{ priority: 1, count: 2 }])
  expect(before.pending).toMatchObject([{ id: first.body.decisionId, evidence: [{ ...source, available: true }] }])
  await daemon.close()
  const { api: reopened } = await launch()
  const path = center + '/decisions/' + first.body.decisionId
  const answer = { requestId: 'resolve', expectedVersion: 1, optionId: 'substitute' }
  expect((await reopened(center)).body).toEqual(before)
  expect((await reopened(path, { ...answer, expectedVersion: 2 })).status).toBe(409)
  expect((await reopened(path, { ...answer, optionId: 'missing' })).status).toBe(409)
  expect((await reopened(path.replace(root, '/api/bots/beta'), answer)).status).toBe(403)
  const resolved = await reopened(path + '/resolve', answer)
  expect(resolved.body).toMatchObject({ status: 'approved', actor: 'local', version: 2,
    outcome: { optionId: 'substitute', receipt: { entityVersion: 2, ...target } } })
  expect(await reopened(path, answer)).toEqual(resolved)
  expect((await reopened(path, { ...answer, optionId: 'keep' })).status).toBe(409)
  expect((await reopened(path, { ...answer, requestId: 'resolve-again', expectedVersion: 2 })).status).toBe(409)
  expect((await reopened(center + '?after=' + before.cursor)).body).toMatchObject({
    pending: [], entries: [{ kind: 'decision-resolved', payload: { status: 'approved' } }],
  })
  expect((await reopened(base + '/' + research + '/view')).body.state[0]).toMatchObject({
    version: 2, data: { chartRule: 'substitute' }, progress: { priority: 3 }, lastSeen: expect.any(Number),
  })
  expect((await reopened(root + '/snapshot')).body.messages).toHaveLength(1)
})

test('ignores out-of-order progress, enforces the cohort denominator and refuses stale evidence', async () => {
  const { api } = await fixture()
  await grant(api, research)
  const entry = await create(api)
  const target = entry.target
  const input = { runId: 'run', cohort: 'cohort1', metric: 'runs', sourceSeq: 2,
    observedAt: Date.now(), done: 1, total: 4, evidence: target }
  const submit = (requestId: string, version: number, change: object = {}) => api(base + '/emit', {
    requestId, kind: 'observe', target, expectedVersion: version, input: { ...input, ...change },
  })
  expect((await submit('future', 1, { observedAt: Date.now() + 60_000 })).status).toBe(409)
  expect((await submit('latest', 1)).body.entityVersion).toBe(2)
  expect((await submit('obsolete-version', 1)).body).toEqual({ error: 409, currentVersion: 2 })
  expect((await submit('older-seq', 2, { sourceSeq: 1 })).status).toBe(409)
  expect((await submit('larger-total', 2, { sourceSeq: 3, total: 5 })).status).toBe(409)
  expect((await submit('new-cohort', 2, { cohort: 'cohort2', sourceSeq: 1, total: 5 })).status).toBe(200)
  expect((await submit('stale-evidence', 3, { cohort: 'cohort3', evidence: { ...target, version: 2 } })).status)
    .toBe(409)
  expect((await api(base + '/' + research + '/view')).body.state[0]).toMatchObject({
    version: 3, observations: expect.arrayContaining([expect.objectContaining({ key: expect.stringContaining('cohort2'),
      producer: 'socket:local', payload: expect.objectContaining({ total: 5 }), conflict: false, stale: false })]),
  })
})

test('rejects undeclared View and tool roles and verifies the isolated pilot workspace', async () => {
  const { api, daemon, launch } = await fixture(undefined, temp())
  const declaration = { schemaVersion: 1, executionScopes: ['thread'], allowedToolsByRole: { worker: [] },
    acceptedCommands: ['open'], acceptsFrom: ['chat'] }
  const manifest = { pluginId: 'probe', revision: '1.0.0', capabilities: ['surfaces'], surface: declaration }
  expect(() => daemon.plugins.load({ ...manifest, pluginId: 'chat' }, new Map()))
    .toThrow('Invalid Surface declaration')
  expect(() => daemon.plugins.load({ ...manifest, surface: { ...declaration, viewContribution: 'missing' } },
    new Map())).toThrow('Invalid Surface declaration')
  expect(() => daemon.plugins.load({ ...manifest, mcp: { tools: [{ id: 'wrong-role' }] },
    surface: { ...declaration, allowedToolsByRole: { worker: ['wrong-role'] } } }, new Map(),
  new Map([['wrong-role', defineTool('wrong role', ['coordinator'], z.strictObject({}), () => 'no')]])))
    .toThrow('Invalid Surface declaration')
  expect((await api(base)).body).toMatchObject([{ surfaceId: 'chat' }])

  daemon.plugins.load({ ...manifest, surface: { ...declaration, executionScopes: [] } }, new Map())
  await grant(api, 'probe')
  const message = await api(root + '/messages', { requestId: 'chat', text: 'Valid evidence' })
  expect(message.status).toBe(201)
  expect((await api(base + '/emit', {
    requestId: 'link', kind: 'link', target: { surfaceId: 'probe' },
    refs: [{ surfaceId: 'chat', entityId: String(message.body.id) }],
  })).status).toBe(403)
  expect((await api(base + '/probe/messages', { requestId: 'no-thread', text: 'Message' })).status).toBe(403)

  const stateDir = temp()
  const checked = adapter(async () => 'never starts')
  await expect(launch({ stateDir, surfacePilot: { verifiedAdapter: checked,
    workspaces: new Map([['alpha', stateDir]]) } })).rejects.toThrow('Surface workspace must be separate')
  expect(checked.start).not.toHaveBeenCalled()
})

test('rejects incompatible, revoked and cross-project references at the command boundary', async () => {
  const { api } = await fixture()
  for (const surfaceId of [research, duel]) await grant(api, surfaceId)
  const study = await create(api)
  const design = await create(api, duel, 'create-duel')
  const emit = (command: object, requestId: string, refs: object[]) =>
    api(base + '/emit', { ...command, requestId, refs })

  expect((await emit(design.input, 'wrong-ref-kind', [study.target])).status).toBe(403)
  expect((await emit(study.input, 'valid-ref', [design.target])).status).toBe(200)
  await grant(api, duel, root, true)
  expect((await emit(study.input, 'revoked-ref', [design.target])).status).toBe(403)

  const beta = await api('/api/bots/beta/messages', { requestId: 'private', text: 'Beta only' })
  expect(beta.status).toBe(201)
  expect((await emit(study.input, 'foreign-chat-ref', [
    { surfaceId: 'chat', entityId: String(beta.body.id) },
  ])).status).toBe(409)
})

test.each(['revoked', 'stale'] as const)('refuses to confirm a Duel with %s stored evidence', async (change) => {
  const engine = adapter(async () => 'done')
  const { api, daemon } = await fixture(engine, temp())
  const declaration = { schemaVersion: 1, allowedToolsByRole: { worker: [] }, acceptsFrom: ['chat'] }
  daemon.plugins.load({ pluginId: research, revision: '1.0.0', capabilities: ['surfaces'],
    surface: { ...declaration, acceptedCommands: ['open', 'create', 'observe'], executionScopes: [] },
  }, new Map())
  daemon.plugins.load({ pluginId: duel, revision: '1.0.0', capabilities: ['surfaces'],
    surface: { ...declaration, acceptedCommands: ['open', 'create', 'confirm'], executionScopes: ['command'],
      acceptsFrom: ['chat', research] },
  }, new Map())
  for (const surfaceId of [research, duel]) await grant(api, surfaceId)
  const study = await create(api)
  const entry = await create(api, duel, 'new-duel', [{ ...study.target, version: 1 }])
  if (change === 'revoked') await grant(api, research, root, true)
  else expect((await api(base + '/emit', {
    requestId: 'new-version', kind: 'observe', target: study.target, expectedVersion: 1,
    input: { runId: 'run', cohort: 'all', metric: 'runs', sourceSeq: 1, observedAt: Date.now(),
      done: 1, total: 2, evidence: study.target },
  })).body.entityVersion).toBe(2)

  expect((await api(base + '/emit', {
    requestId: 'confirm-stored', kind: 'confirm', target: entry.target, expectedVersion: 1,
  })).status).toBe(change === 'revoked' ? 403 : 409)
  expect((await api(base + '/' + duel + '/view?entity=' + entry.target.entityId)).body.state[0])
    .toMatchObject({ version: 1 })
  expect(engine.start).not.toHaveBeenCalled()
})

test('rejects unknown thread entities and bounds schema-valid messages by JSON bytes', async () => {
  const engine = adapter(async () => 'done')
  const { api } = await fixture(engine)
  await grant(api, research)
  const { target } = await create(api)
  const other = await create(api, research, 'other-entity')
  const thread = base + '/' + research + '/thread'
  const messages = base + '/' + research + '/messages'
  const input = { requestId: 'byte-cap', text: '圖'.repeat(8192), entityId: target.entityId }
  expect(threadInput.safeParse(input).success).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(16 * 1024)
  expect((await api(messages, input)).status).toBe(429)
  expect((await api(messages, { ...input, text: 'valid', entityId: 'missing' })).status).toBe(409)
  expect((await api(thread)).body.messages).toEqual([])
  expect(engine.start).not.toHaveBeenCalled()

  const room = 16 * 1024 - Buffer.byteLength(JSON.stringify({ ...input, text: '' }))
  const text = '圖'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3)
  const selected = await api(thread, { ...input, text })
  expect(await api(messages, { ...input, text })).toEqual(selected)
  expect(selected.status).toBe(200)
  const different = await api(messages, { requestId: 'other', text: 'Other entity', entityId: other.target.entityId })
  expect(different.status).toBe(200)
  const unbound = await api(messages, { requestId: 'unbound', text: 'Surface-wide message' })
  expect(unbound.status).toBe(200)
  expect((await api(thread)).body.messages).toMatchObject([
    { workerId: selected.body.id }, { workerId: different.body.id }, { workerId: unbound.body.id },
  ])
  expect((await api(thread + '?entity=' + target.entityId)).body).toMatchObject({
    route: { projectId: 'alpha', ...target },
    messages: [{ workerId: selected.body.id, entityId: target.entityId }],
  })
})

test('caps each project and Surface at 512 entities', async () => {
  const { api } = await fixture()
  await grant(api, research)
  const first = await create(api)
  for (let i = 1; i < 512; i++) await create(api, research, 'entity-' + i)
  expect((await api(base + '/emit', { ...first.input, requestId: 'entity-512' })).status).toBe(429)
  expect((await api(base + '/emit', first.input)).body.target).toEqual(first.target)
  await grant(api, duel)
  await create(api, duel, 'create-duel')
  const beta = '/api/bots/beta'
  await grant(api, research, beta)
  await create(api, research, 'create-one', [], beta)
})

test.each(['grant epoch', 'plugin revision'] as const)('never starts a queued job after its %s changes', async (change) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers<string>()
  const engine = adapter(async ({ options }) => {
    if (options.projectId === 'beta') {
      entered.resolve()
      return release.promise
    }
    return 'started'
  })
  const { api, daemon, stateDir } = await fixture(engine, temp(), 1)
  const manifest = { pluginId: note, revision: '1.0.0', capabilities: ['surfaces'],
    surface: { schemaVersion: 1, executionScopes: ['thread'], allowedToolsByRole: { worker: [] },
      acceptedCommands: ['open'], acceptsFrom: ['chat'] } }
  daemon.plugins.load(manifest, new Map())
  await grant(api, note)
  expect((await api('/api/bots/beta/workers', { requestId: 'hold', task: 'Hold worker slot' })).status).toBe(202)
  await entered.promise
  try {
    const path = base + '/' + note
    const queued = await api(path + '/messages', { requestId: 'old-intent', text: 'Old intent' })
    expect(queued.body.status).toBe('queued')
    if (change === 'grant epoch') {
      await grant(api, note, root, true)
      await grant(api, note)
    } else {
      // A new grant normally rotates the epoch too. Preserve it here to exercise the revision guard alone.
      const storage = openDatabase(join(stateDir, 'core.sqlite'))
      const scope = and(eq(pluginGrants.projectId, 'alpha'), eq(pluginGrants.pluginId, note))
      try {
        const { epoch } = storage.db.select({ epoch: pluginGrants.epoch }).from(pluginGrants).where(scope).get()!
        daemon.plugins.load({ ...manifest, revision: '2.0.0' }, new Map())
        await grant(api, note)
        expect(storage.db.update(pluginGrants).set({ epoch }).where(scope).run().changes).toBe(1)
      } finally {
        storage.close()
      }
    }
    const current = await api(path + '/messages', { requestId: 'new-intent', text: 'New intent' })
    expect(current.body.status).toBe('queued')
    release.resolve('slot freed')
    await vi.waitFor(async () => expect((await api(path + '/jobs/' + current.body.id)).body)
      .toMatchObject({ status: 'completed', report: 'started' }))
    expect((await api(path + '/jobs/' + queued.body.id)).body).toMatchObject({ status: 'interrupted', report: null })
    expect(engine.start).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve('cleanup')
  }
})

test('keeps Surface-only tools out of the global registry and ordinary worker MCP scope', async () => {
  const entered = Promise.withResolvers<Connection>()
  const finish = Promise.withResolvers<string>()
  const engine = adapter(async ({ options }) => {
    entered.resolve(options.mcp!)
    return finish.promise
  })
  const { api, daemon } = await fixture(engine)
  await grant(api, research)
  expect(daemon.plugins.surfaceTool(research, 'research.observe')).toBeDefined()
  expect(daemon.plugins.tools().has('research.observe')).toBe(false)
  try {
    expect((await api(root + '/workers', { requestId: 'ordinary', task: 'Inspect tools' })).status).toBe(202)
    const connection = await entered.promise
    const names = await listTools(connection)
    expect(names).toContain('app_task_checkpoint')
    expect(names).not.toContain('research.observe')
  } finally {
    finish.resolve('done')
  }
})

test('denies Surface worker approvals without creating a Chat prompt or pushing job changes to Chat SSE', async () => {
  const accepted = Promise.withResolvers<Turn>()
  const finish = Promise.withResolvers<string>()
  const engine = adapter(async (turn) => {
    accepted.resolve(turn)
    return finish.promise
  })
  const { api, daemon } = await fixture(engine)
  await grant(api, research)
  const chat = await connectSocket(daemon.socketPath, '/api/events')
  const stream = chat[Symbol.asyncIterator]()
  try {
    expect(String((await stream.next()).value)).toContain('event: ready')
    const path = base + '/' + research
    const sent = await api(path + '/messages', { requestId: 'surface-turn', text: 'Surface task' })
    expect(sent.status).toBe(200)
    const { options, signal } = await accepted.promise
    const job = path + '/jobs/' + sent.body.id
    expect((await api(job)).body.status).toBe('running')
    const answer = options.approve!({ id: 'native-tool', prompt: 'Allow Surface action?', signal })
    expect((await api(root + '/snapshot')).body.approvals).toEqual([])
    expect(await answer).toBe('deny')
    finish.resolve('Surface output')
    await vi.waitFor(async () => expect((await api(job)).body)
      .toMatchObject({ status: 'completed', report: 'Surface output', exitPending: false }))
    expect((await api('/api/bots/beta/messages', { requestId: 'sentinel', text: 'Chat update' })).status).toBe(201)
    // The Chat write marks the end of the observation window even when SSE changes coalesce.
    const chunk = String((await stream.next()).value)
    expect(chunk.match(/^data: .*$/gm)).toEqual(['data: {"projectIds":["beta"]}'])
  } finally {
    chat.destroy()
    finish.resolve('cleanup')
  }
})

test('rejects schema-valid scoped tool input and output above 8 KiB of JSON', async () => {
  const entered = Promise.withResolvers<Connection>()
  const finish = Promise.withResolvers<string>()
  const engine = adapter(async ({ options }) => {
    entered.resolve(options.mcp!)
    return finish.promise
  })
  const { api, daemon } = await fixture(engine, temp())
  const schema = z.strictObject({ text: z.string().max(8192) })
  const large = { text: '圖'.repeat(8192) }
  const room = 8192 - Buffer.byteLength(JSON.stringify({ text: '' }))
  const exact = { text: '圖'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3) }
  const invoke = vi.fn(({ text }: z.infer<typeof schema>) => text === 'large-output' ? large : { text })
  const toolId = 'probe.echo'
  daemon.plugins.load({ pluginId: 'probe', revision: '1.0.0', capabilities: ['surfaces'],
    mcp: { tools: [{ id: toolId }] },
    surface: { schemaVersion: 1, executionScopes: ['thread'], allowedToolsByRole: { worker: [toolId] },
      acceptedCommands: ['open'], acceptsFrom: ['chat'] },
  }, new Map(), new Map([[toolId, defineTool('Echo fixture text', ['worker'], schema, invoke)]]))
  await grant(api, 'probe')
  try {
    expect((await api(base + '/probe/messages', { requestId: 'probe', text: 'Run tool' })).status).toBe(200)
    const connection = await entered.promise
    expect(schema.safeParse(large).success).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(8192)
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8192)
    expect(await mcpCall(connection, toolId, large)).toMatchObject({ isError: true })
    expect(invoke).not.toHaveBeenCalled()
    expect(await mcpCall(connection, toolId, exact)).toEqual(exact)
    expect(await mcpCall(connection, toolId, { text: 'large-output' })).toMatchObject({ isError: true })
    expect(invoke.mock.calls.map(([input]) => input)).toEqual([exact, { text: 'large-output' }])
  } finally {
    finish.resolve('done')
  }
})

test.each(['cwd', 'stateDir'] as const)('refuses workspaces nested inside or containing the daemon %s', async (path) => {
  const checked = adapter(async () => 'never starts')
  const { launch } = await fixture()
  const parent = temp()
  const child = join(parent, 'nested')
  mkdirSync(child, { mode: 0o700 })
  for (const [privatePath, workspace] of [[parent, child], [child, parent]]) {
    await expect(launch({ stateDir: temp(), cwd: temp(), port: null, [path]: privatePath,
      surfacePilot: { verifiedAdapter: checked, workspaces: new Map([['alpha', workspace]]) },
    })).rejects.toThrow('Surface workspace must be separate')
  }
  expect(checked.start).not.toHaveBeenCalled()
})

test('refuses to start a worker after the isolated workspace inode is replaced', async () => {
  const checked = adapter(async () => 'never starts')
  const { api, workspace } = await fixture(checked)
  await grant(api, research)
  const path = base + '/' + research
  expect((await api(path + '/thread')).body.execution).toBe('available')
  const moved = join(temp(), 'previous-workspace')
  renameSync(workspace, moved)
  mkdirSync(workspace)
  expect(await api(path + '/messages', { requestId: 'replacement', text: 'Should not run' })).toEqual({
    status: 409, body: { error: 409, reason: 'verified-engine-required' },
  })
  expect(checked.start).not.toHaveBeenCalled()
})

test.each(['mock', 'constructor'] as const)('refuses the %s adapter for Surface execution', async (engine) => {
  const { launch } = await fixture()
  const checked = { ...adapter(async () => 'never starts'), engine: engine as EngineAdapter['engine'] }
  await expect(launch({ stateDir: temp(),
    surfacePilot: { verifiedAdapter: checked, workspaces: new Map([['alpha', temp()]]) },
  })).rejects.toThrow('Surface engine requires a verified MCP transport')
  expect(checked.start).not.toHaveBeenCalled()
})

test('validates Event Center targets and evidence at submission, resolution and read time', async () => {
  const { api } = await fixture()
  await grant(api, research)
  const { target } = await create(api)
  const evidence = { ...target, version: 1 }
  const decision = { kind: 'decision', gate: 'last-epoch', evidence: [evidence],
    options: [{ id: 'yes', label: 'Approve', result: 'approved' }, { id: 'no', label: 'Reject', result: 'rejected' }] }
  const post = (sourceEventId: string, event: object, subject = target) =>
    api(center + '/events', { sourceEventId, target: subject, event })
  expect((await post('bad-ref', { ...decision, evidence: [{ ...evidence, entityId: 'missing' }] })).status).toBe(409)
  const milestone = { kind: 'milestone', state: 'ready', summary: 'Ready' }
  expect((await post('bad-target', milestone, { ...target, entityId: 'missing' })).status).toBe(409)
  const requested = await post('valid', decision)
  expect(requested.status).toBe(200)
  const id = requested.body.decisionId
  const path = center + '/decisions/' + id
  expect((await api(path)).body).toMatchObject({ id, status: 'pending' })
  expect((await api(center)).body).toMatchObject({ entries: [{ surfaceId: research }], pending: [{ id }] })

  expect((await api(base + '/emit', {
    requestId: 'update', kind: 'observe', target, expectedVersion: 1,
    input: { runId: 'run', cohort: 'all', metric: 'runs', sourceSeq: 1, observedAt: Date.now(),
      done: 1, total: 2, evidence },
  })).body.entityVersion).toBe(2)
  expect((await api(path, { requestId: 'approve-stale', expectedVersion: 1, optionId: 'yes' })).status).toBe(409)
  expect((await api(path)).body).toMatchObject({ id, status: 'pending', version: 1, evidence: [{ available: false }] })

  await grant(api, research, root, true)
  expect((await post('after-revoke', milestone)).status).toBe(403)
  expect((await api(center)).body).toMatchObject({ entries: [], pending: [] })
  expect((await api(path)).status).toBe(404)
})

test('toggles only the installed project Surface at the requested revision', async () => {
  const builtin = temp()
  const source = fileURLToPath(new URL('../plugins/botling.note/', import.meta.url))
  cpSync(source, join(builtin, note), { recursive: true })
  const manifestPath = join(builtin, note, 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.capabilities.push('slots', 'workers')
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const { api, daemon, stateDir } = await fixture(undefined, builtin)
  const { body: catalog } = await api(base)
  const { revision } = catalog.find(({ surfaceId }: { surfaceId: string }) => surfaceId === note)
  const toggle = { pluginId: note, revision, surfaceGranted: true }
  const database = openDatabase(join(stateDir, 'core.sqlite'))
  try {
    const find = () => database.db.select().from(pluginGrants).where(and(
      eq(pluginGrants.projectId, 'alpha'), eq(pluginGrants.pluginId, note))).get()
    expect((await api(root + '/plugin-grants', {
      pluginId: note, revision, capabilities: ['slots', 'workers'], workerScopes: ['scope-a'],
    })).status).toBe(200)
    expect((await api(root + '/plugin-grants', { ...toggle, revision: 'wrong' })).status).toBe(403)
    expect((await api(root + '/plugin-grants', { ...toggle, capabilities: ['workers'] })).status).toBe(400)
    const loopback = await fetch('http://127.0.0.1:' + daemon.port + root + '/plugin-grants', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(toggle),
    })
    expect(loopback.status).toBe(404)
    expect((await api(root + '/plugin-grants', toggle)).status).toBe(200)
    expect(find()).toMatchObject({ capabilities: ['slots', 'workers', 'surfaces'], workerScopes: ['scope-a'] })
    const epoch = find()?.epoch
    expect((await api(root + '/plugin-grants', toggle)).status).toBe(200)
    expect(find()?.epoch).toBe(epoch)
    expect((await api(base)).body).toContainEqual(expect.objectContaining({ surfaceId: note, granted: true }))
    expect((await api('/api/bots/beta/surfaces')).body)
      .toContainEqual(expect.objectContaining({ surfaceId: note, granted: false }))
    expect((await api(root + '/plugin-grants', { ...toggle, surfaceGranted: false })).status).toBe(200)
    expect(find()).toMatchObject({ capabilities: ['slots', 'workers'], workerScopes: ['scope-a'] })
    expect((await api(base + '/open', { target: { surfaceId: note } })).status).toBe(403)
  } finally {
    database.close()
  }
})
