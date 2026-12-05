import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { startDaemon } from '../src/daemon.ts'
import type { EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { defineTool } from '../src/mcp/tools.ts'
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

async function fixture(engine?: EngineAdapter, builtin?: string) {
  const stateDir = temp()
  const cwd = temp()
  const workspace = temp()
  const options = { stateDir, port: 0, cwd, pluginRoots: builtin ? { builtin } : undefined,
    surfacePilot: engine ? { verifiedAdapter: engine, workspaces: new Map([['alpha', workspace]]) } : true as const }
  async function launch(overrides: Partial<Parameters<typeof startDaemon>[0]> = {}) {
    const daemon = await startDaemon({ ...options, ...overrides })
    daemons.push(daemon)
    return { daemon, api: (path: string, input?: unknown) => socketJson(daemon.socketPath, path, input) }
  }
  const first = await launch()
  await first.api('/api/bots', { id: 'alpha', name: 'Alpha' })
  await first.api('/api/bots', { id: 'beta', name: 'Beta' })
  return { ...first, launch, workspace }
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
      messages: [], execution: 'verified-engine-required',
    })
    expect(await api(base + '/' + note + '/messages', { requestId: 'note-send', text: 'Note only' })).toEqual({
      status: 409, body: { error: 409, reason: 'verified-engine-required' },
    })
    expect((await fetch('http://127.0.0.1:' + daemon.port + base)).status).toBe(404)
    const ssh = await launch({ stateDir: temp(), port: null, sshUnix: true })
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
  const send = { requestId: 'same-id', text: 'RESEARCH-ONE', entityId: instance.target.entityId }
  const one = await api(base + '/' + research + '/messages', send)
  expect(one.status).toBe(200)
  expect(await api(base + '/' + research + '/messages', send)).toEqual(one)
  expect((await api(base + '/' + research + '/messages', { ...send, text: 'changed' })).status).toBe(409)
  const first = await next[0].promise
  expect(first.options.cwd).toBe(realpathSync.native(workspace))
  expect(first.prompt).not.toContain('CHAT-SECRET')
  const conn = first.options.mcp!
  expect(await listTools(conn)).toEqual(['research.observe', 'surface_emit', 'surface_open'])
  expect(await mcpCall(conn, 'app_task_checkpoint', {})).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'note.outline', { markdown: 'hello' })).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'surface_open', { target: { surfaceId: research } })).toMatchObject({ isError: true })
  expect(await mcpCall(conn, 'surface_open', { target: { surfaceId: duel } })).toMatchObject({ isError: true })
  const emit = { requestId: 'handoff', kind: 'link', target: { surfaceId: 'chat' }, refs: [instance.target] }
  expect(await mcpCall(conn, 'surface_emit', { ...emit, refs: [evidence] })).toMatchObject({ isError: true })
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
  expect(await mcpCall(conn, 'research.observe', observation)).toMatchObject({ entityVersion: 2 })
  expect(await mcpCall(conn, 'research.observe', observation)).toMatchObject({ entityVersion: 2 })
  expect((await api(base + '/chat/view')).body.links).toHaveLength(1)
  holds[0].resolve('RESEARCH-REPLY')

  expect((await api(base + '/' + note + '/messages', { requestId: 'same-id', text: 'NOTE-ONE' })).status).toBe(200)
  const second = await next[1].promise
  expect(second.prompt).not.toMatch(/RESEARCH|CHAT-SECRET/)
  expect(await listTools(second.options.mcp!)).toEqual(['note.outline', 'surface_emit', 'surface_open'])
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
    expect.objectContaining({ text: 'RESEARCH-ONE', reply: 'RESEARCH-REPLY' }),
    expect.objectContaining({ text: 'RESEARCH-ONE' }),
  ])
  expect((await api(base + '/' + note + '/thread')).body.messages)
    .toEqual([expect.objectContaining({ text: 'NOTE-ONE', reply: 'NOTE-REPLY' })])
  expect((await api(root + '/snapshot')).body.messages).toMatchObject([{ text: 'CHAT-SECRET' }])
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
    .toMatchObject({ version: 2, data: { status: 'confirmed' } })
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
  const surfaceStream = surfaceChanges[Symbol.asyncIterator]()
  const chatStream = chatChanges[Symbol.asyncIterator]()
  try {
    expect(String((await surfaceStream.next()).value)).toContain('event: ready')
    expect(String((await chatStream.next()).value)).toContain('event: ready')
    const firstSilent = await post('progress', { kind: 'progress', summary: 'First update' })
    expect(firstSilent.body.priority).toBe(3)
    expect(String((await surfaceStream.next()).value)).toContain('event: changed')
    // A later Chat write is the first cause visible on the Chat SSE stream.
    const beta = await api('/api/bots/beta/messages', { requestId: 'next', text: 'Only Chat invalidation' })
    expect(beta.status).toBe(201)
    expect(String((await chatStream.next()).value)).toContain('["beta"]')
  } finally {
    surfaceChanges.destroy()
    chatChanges.destroy()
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
  const resolved = await reopened(path, answer)
  expect(resolved.body).toMatchObject({ status: 'approved', actor: 'local', version: 2,
    outcome: { optionId: 'substitute', receipt: { entityVersion: 2, ...target } } })
  expect(await reopened(path, answer)).toEqual(resolved)
  expect((await reopened(path, { ...answer, optionId: 'keep' })).status).toBe(409)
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
  expect(() => daemon.plugins.load({ ...manifest, surface: { ...declaration, viewContribution: 'missing' } },
    new Map())).toThrow('Invalid Surface declaration')
  expect(() => daemon.plugins.load({ ...manifest, mcp: { tools: [{ id: 'wrong-role' }] },
    surface: { ...declaration, allowedToolsByRole: { worker: ['wrong-role'] } } }, new Map(),
  new Map([['wrong-role', defineTool('wrong role', ['coordinator'], z.strictObject({}), () => 'no')]])))
    .toThrow('Invalid Surface declaration')
  expect((await api(base)).body).toMatchObject([{ surfaceId: 'chat' }])

  const stateDir = temp()
  const checked = adapter(async () => 'never starts')
  await expect(launch({ stateDir, surfacePilot: { verifiedAdapter: checked,
    workspaces: new Map([['alpha', stateDir]]) } })).rejects.toThrow('Surface workspace must be separate')
  expect(checked.start).not.toHaveBeenCalled()
})
