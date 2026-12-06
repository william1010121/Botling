import { mkdtempSync, rmSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { messages, projects } from '../src/db/schema.ts'
import { snapshot } from '../src/db/store.ts'
import type { EngineEvent, EngineSession } from '../src/engines/adapter.ts'
import { MockEngineAdapter } from '../src/engines/mock.ts'
import { Changes } from '../src/http/events.ts'

type Daemon = Awaited<ReturnType<typeof startDaemon>>
type Reply = { status: number | undefined; body: any }
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function stateDir() {
  const path = mkdtempSync(join(tmpdir(), 'core-v5-chat-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

async function start(options: Partial<Parameters<typeof startDaemon>[0]> = {}) {
  const daemon = await startDaemon({ stateDir: stateDir(), port: 0, ...options })
  cleanups.push(daemon.close)
  return daemon
}

function open(daemon: Daemon, path: string, input?: unknown) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const payload = input === undefined ? undefined : JSON.stringify(input)
    const req = request({ socketPath: daemon.socketPath, path, method: payload === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', ...payload !== undefined && { 'content-type': 'application/json' } } }, resolve)
    req.on('error', reject)
    req.end(payload)
  })
}

async function socket(daemon: Daemon, path: string, input?: unknown): Promise<Reply> {
  const response = await open(daemon, path, input)
  let text = ''
  for await (const chunk of response.setEncoding('utf8')) text += chunk
  return { status: response.statusCode, body: JSON.parse(text) }
}

async function loopback(daemon: Daemon, path: string, input?: unknown): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method: input === undefined ? 'GET' : 'POST', body: input === undefined ? undefined : JSON.stringify(input),
    headers: input === undefined ? {} : { 'content-type': 'application/json' },
  })
  return { status: response.status, body: await response.json() }
}

async function events(daemon: Daemon, path: string) {
  const response = await open(daemon, path)
  expect(response.statusCode).toBe(200)
  cleanups.push(() => response.destroy())
  return sse(response.setEncoding('utf8')[Symbol.asyncIterator]())
}

function sse(chunks: AsyncIterator<string>) {
  let buffer = ''
  return async function next(): Promise<{ event?: string; data: any }> {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await chunks.next()
      if (done) throw new Error('SSE closed')
      buffer += value
    }
    const frame = buffer.slice(0, buffer.indexOf('\n\n'))
    buffer = buffer.slice(frame.length + 2)
    return { event: frame.match(/^event: (.+)$/m)?.[1], data: JSON.parse(frame.match(/^data: (.+)$/m)?.[1] ?? 'null') }
  }
}

test('messages carry their creation time and read incrementally after an id', async () => {
  const daemon = await start()
  expect((await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })).status).toBe(201)
  const before = Date.now()
  const ids: number[] = []
  for (const text of ['one', 'two', 'three']) {
    ids.push((await socket(daemon, '/api/bots/demo/messages', { requestId: text, text })).body.id)
  }
  const page = (await socket(daemon, '/api/bots/demo/snapshot')).body
  for (const message of page.messages) {
    expect(message.createdAt).toBeGreaterThanOrEqual(before)
    expect(message.createdAt).toBeLessThanOrEqual(Date.now())
  }
  expect((await loopback(daemon, '/api/bots/demo/snapshot')).body.messages[0].createdAt).toBe(page.messages[0].createdAt)
  expect((await socket(daemon, '/api/bots/demo/messages', { requestId: 'one', text: 'one' })).body)
    .toMatchObject({ id: ids[0], createdAt: page.messages[0].createdAt })
  const after = (await socket(daemon, `/api/bots/demo/snapshot?after=${ids[0]}`)).body
  expect(after.messages.map(({ text }: { text: string }) => text)).toEqual(['two', 'three'])
  expect(after).toMatchObject({ nextAfter: null, nextBefore: null })
  expect((await socket(daemon, '/api/bots/demo/snapshot?after=0')).body.messages).toHaveLength(3)
  for (const query of [`before=${ids[2]}&after=${ids[0]}`, 'after=-1', 'after=01', 'after=1.5']) {
    expect((await socket(daemon, '/api/bots/demo/snapshot?' + query)).status).toBe(400)
  }
  const bots = (await socket(daemon, '/api/bots')).body
  expect(bots.find(({ id }: { id: string }) => id === 'demo').latestAt).toBe(page.messages[2].createdAt)
})

test('rows from before the time column read as null and the after cursor pages forward', () => {
  const path = stateDir()
  const { db, close } = openDatabase(join(path, 'state.sqlite'))
  cleanups.push(close)
  const project = db.insert(projects).values({ id: 'demo', name: 'Demo' }).returning().get()
  db.run(sql`INSERT INTO messages (project_id, role, text) VALUES ('demo', 'user', 'legacy')`)
  for (let index = 0; index < 100; index++) db.insert(messages).values({ projectId: 'demo', role: 'user', text: 'm' }).run()
  const first = snapshot(db, project, undefined, false, 0)
  expect(first.messages[0]).toMatchObject({ text: 'legacy', createdAt: null })
  expect(first.messages).toHaveLength(100)
  expect(first.nextAfter).toBe(first.messages[99].id)
  const rest = snapshot(db, project, undefined, false, first.nextAfter!)
  expect(rest.messages).toHaveLength(1)
  expect(rest.nextAfter).toBeNull()
})

test('a live coordinator turn streams structured steps and text deltas, then keeps its steps', async () => {
  const gate = Promise.withResolvers<void>()
  const prompts: string[] = []
  const adapter = new MockEngineAdapter()
  const session = async (): Promise<EngineSession> => ({
    id: 'session',
    async turn(prompt, _signal, emit: (event: EngineEvent) => void) {
      prompts.push(prompt)
      if (prompt.endsWith('fail')) {
        emit({ type: 'toolCall', id: 'cut', name: 'Edit', phase: 'started', detail: 'a.ts' })
        return { status: 'failed' }
      }
      emit({ type: 'textDelta', text: 'Hel' })
      emit({ type: 'toolCall', id: 'read', name: 'Read', phase: 'started', detail: '/repo/a.ts' })
      emit({ type: 'toolCall', id: 'run', name: 'Bash', phase: 'started', detail: 'npm\n  test' })
      await gate.promise
      emit({ type: 'toolCall', id: 'read', name: 'Read', phase: 'finished', failed: false })
      emit({ type: 'toolCall', id: 'run', name: 'Bash', phase: 'finished', failed: true })
      emit({ type: 'textDelta', text: 'lo' })
      return { status: 'completed', text: 'Hello' }
    },
    async interrupt() {},
    async stop() {},
  })
  vi.spyOn(adapter, 'start').mockImplementation(session)
  vi.spyOn(adapter, 'resume').mockImplementation(session)
  const daemon = await start({ coordinatorEngine: 'mock', engine: adapter })
  cleanups.push(() => gate.resolve())
  expect((await socket(daemon, '/api/capabilities')).body).toMatchObject({ liveSteps: true, messageMeta: true })
  expect((await loopback(daemon, '/api/events?live=1')).status).toBe(404)
  await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  const next = await events(daemon, '/api/events?live=1')
  expect((await next()).event).toBe('ready')
  const { id } = (await socket(daemon, '/api/bots/demo/messages', { requestId: 'one', text: 'go' })).body
  const live = async () => {
    for (;;) {
      const frame = await next()
      if (frame.event === 'live') return frame.data
    }
  }
  const read = { id: 'read', name: 'Read', detail: '/repo/a.ts' }
  const run = { id: 'run', name: 'Bash', detail: 'npm test' }
  expect(await live()).toEqual({ projectId: 'demo', lane: 'coordinator', id, seq: 1, textDelta: 'Hel',
    steps: [{ ...read, status: 'running' }, { ...run, status: 'running' }] })
  expect((await socket(daemon, '/api/bots/demo/snapshot')).body.coordinator.live).toMatchObject({
    messageId: id, text: 'Hel', seq: 1, steps: [{ ...read, status: 'running' }, { ...run, status: 'running' }],
  })
  expect((await loopback(daemon, '/api/bots/demo/snapshot')).body.coordinator.live).toEqual({
    messageId: id, text: 'Hel', tool: 'Bash', cancelling: false,
  })
  gate.resolve()
  expect(await live()).toEqual({ projectId: 'demo', lane: 'coordinator', id, seq: 2, textDelta: 'lo',
    steps: [{ ...read, status: 'done' }, { ...run, status: 'failed' }] })
  const settled = async () => {
    for (;;) {
      const view = (await socket(daemon, '/api/bots/demo/snapshot')).body
      if (!view.coordinator.live) return view
      await next()
    }
  }
  const reply = (await settled()).messages.at(-1)
  expect(reply).toMatchObject({ role: 'coordinator', text: 'Hello',
    steps: [{ ...read, status: 'done' }, { ...run, status: 'failed' }] })
  expect(reply.createdAt).toEqual(expect.any(Number))
  expect((await loopback(daemon, '/api/bots/demo/snapshot')).body.messages.at(-1).steps).toBeUndefined()

  const failed = (await socket(daemon, '/api/bots/demo/messages', { requestId: 'two', text: 'fail' })).body
  // The POST schedules the turn before it answers, so the first snapshot without a live turn shows its end.
  const view = await settled()
  expect(view.coordinator.recent[0]).toEqual({ messageId: failed.id, status: 'failed' })
  expect(view.messages.at(-1)).toMatchObject({ id: failed.id, role: 'user',
    steps: [{ id: 'cut', name: 'Edit', detail: 'a.ts', status: 'failed' }] })
  expect(prompts).toEqual(['go', 'fail'])
  expect(view.messages.at(-3)).toMatchObject({ id, text: 'go' })
  expect(view.messages.at(-3).steps).toBeUndefined()
})

test('message metadata is compare-and-set, project scoped and replays once', async () => {
  const daemon = await start()
  for (const id of ['demo', 'other']) await socket(daemon, '/api/bots', { id, name: id })
  const send = async (bot: string, text: string) =>
    (await socket(daemon, `/api/bots/${bot}/messages`, { requestId: text, text })).body.id as number
  const [first, second, foreign] = [await send('demo', 'first'), await send('demo', 'second'), await send('other', 'x')]
  const meta = (message: number, input: unknown) => socket(daemon, `/api/bots/demo/messages/${message}/meta`, input)
  const reply = { key: 'replyTo', version: 0, value: first }
  expect(await meta(second, reply)).toEqual({ status: 200, body: { version: 1 } })
  expect(await meta(second, reply)).toEqual({ status: 200, body: { version: 1 } })
  expect((await meta(second, { key: 'replyTo', version: 0, value: null })).status).toBe(409)
  expect(await meta(second, { key: 'replyTo', version: 1, value: null })).toEqual({ status: 200, body: { version: 2 } })
  expect((await meta(second, { key: 'replyTo', version: 2, value: foreign })).status).toBe(400)
  expect((await meta(second, { key: 'replyTo', version: 2, value: second })).status).toBe(400)
  expect((await meta(foreign, reply)).status).toBe(404)
  expect((await meta(999, reply)).status).toBe(404)
  for (const key of ['constructor', '__proto__', 'toString']) {
    expect((await meta(second, { key, version: 0, value: 1 })).status).toBe(400)
  }
  const choices = { options: [{ label: 'Yes' }, { label: 'No', detail: 'Stop here' }], chosen: 1 }
  expect((await meta(first, { key: 'choices', version: 0, value: { ...choices, chosen: 2 } })).status).toBe(400)
  expect((await meta(first, { key: 'choices', version: 0, value: choices })).status).toBe(200)
  // CS-10: the largest legal value (16 KiB stored, mostly 6-byte escapes) passes the schema and the body limit.
  const sized = (bytes: number) => {
    const base = Buffer.byteLength(JSON.stringify({ options: [{ label: 'a' }], answer: '' }))
    const escapes = Math.floor((bytes - base) / 6)
    return { options: [{ label: 'a' }], answer: '\u0001'.repeat(escapes) + 'a'.repeat(bytes - base - escapes * 6) }
  }
  expect(Buffer.byteLength(JSON.stringify(sized(16_384)))).toBe(16_384)
  expect((await meta(second, { key: 'choices', version: 0, value: sized(16_385) })).status).toBe(400)
  expect(await meta(second, { key: 'choices', version: 0, value: sized(16_384) }))
    .toEqual({ status: 200, body: { version: 1 } })
  const reactions = [{ emoji: '👍', actor: 'user' }]
  expect((await meta(second, { key: 'reactions', version: 0, value: reactions })).status).toBe(200)
  expect((await loopback(daemon, `/api/bots/demo/messages/${second}/meta`,
    { key: 'reactions', version: 1, value: [] })).status).toBe(404)
  const rows = (await socket(daemon, '/api/bots/demo/snapshot')).body.messages
  expect(rows[0].meta).toEqual({ choices: { value: choices, version: 1 } })
  expect(rows[1].meta).toEqual({ replyTo: { value: null, version: 2 }, reactions: { value: reactions, version: 1 },
    choices: { value: sized(16_384), version: 1 } })
  expect((await loopback(daemon, '/api/bots/demo/snapshot')).body.messages[1].meta).toBeUndefined()
})

test('a refresh drops the live frames queued before it', async () => {
  const changes = new Changes()
  const app = new Hono().get('/events', (c) => changes.stream(c, { kind: 'local', actor: 'local' }, undefined, false, true))
  const reader = (await app.request('/events')).body!.pipeThrough(new TextDecoderStream()).getReader()
  cleanups.push(() => reader.cancel())
  const next = sse({ next: async () => {
    const { done, value } = await reader.read()
    return done ? { done, value: undefined } : { done, value }
  } })
  expect((await next()).event).toBe('ready')
  const frame = (seq: number) => ({ projectId: 'demo', lane: 'coordinator' as const, id: 1, seq, textDelta: String(seq) })
  for (let seq = 1; seq <= 3; seq++) changes.publishLive(frame(seq))
  for (let index = 0; index <= 128; index++) changes.publish('project-' + index)
  expect((await next()).event).toBe('refresh')
  changes.publishLive(frame(4))
  expect(await next()).toEqual({ event: 'live', data: frame(4) })
})

test('long step ids stay distinct and evicted steps are announced and stay gone', async () => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const encode = (id: string) => '#' + createHash('sha256').update(id).digest('hex') + ':' + id.slice(0, 134)
  const long = ['x'.repeat(250) + 'a', 'x'.repeat(250) + 'b']
  // A raw id spelled like an encoded one is encoded itself, so it cannot take over that step.
  const raw = [...long, encode(long[0])]
  const ids = raw.map(encode)
  const adapter = new MockEngineAdapter()
  const session = async (): Promise<EngineSession> => ({
    id: 'session',
    async turn(_prompt, _signal, emit: (event: EngineEvent) => void) {
      for (const id of raw) emit({ type: 'toolCall', id, name: 'Read', phase: 'started' })
      await gates[0].promise
      for (let index = 0; index <= 100; index++) emit({ type: 'toolCall', id: 's' + index, name: 'Run', phase: 'started' })
      emit({ type: 'toolCall', id: long[0], name: 'Read', phase: 'finished' })
      await gates[1].promise
      return { status: 'completed', text: 'done' }
    },
    async interrupt() {},
    async stop() {},
  })
  vi.spyOn(adapter, 'start').mockImplementation(session)
  const daemon = await start({ coordinatorEngine: 'mock', engine: adapter })
  cleanups.push(() => gates.forEach((gate) => gate.resolve()))
  await socket(daemon, '/api/bots', { id: 'demo', name: 'Demo' })
  const next = await events(daemon, '/api/events?live=1')
  await socket(daemon, '/api/bots/demo/messages', { requestId: 'one', text: 'go' })
  const live = async () => {
    for (;;) {
      const frame = await next()
      if (frame.event === 'live') return frame.data
    }
  }
  expect((await live()).steps.map(({ id }: { id: string }) => id)).toEqual(ids)
  expect(new Set(ids).size).toBe(3)
  expect(ids.map(({ length }) => length)).toEqual([200, 200, 200])
  gates[0].resolve()
  // s0 is added and evicted before any frame carries it, so only the three sent steps are announced.
  const second = await live()
  expect(second.removed).toEqual(ids)
  expect(second.steps.map(({ id }: { id: string }) => id))
    .toEqual(Array.from({ length: 100 }, (_, index) => 's' + (index + 1)))
  const view = (await socket(daemon, '/api/bots/demo/snapshot')).body.coordinator.live
  expect(view.steps).toHaveLength(100)
  expect(view.steps[0]).toEqual({ id: 's1', name: 'Run', status: 'running' })
  gates[1].resolve()
  for (;;) {
    const reply = (await socket(daemon, '/api/bots/demo/snapshot')).body.messages.at(-1)
    if (reply.role === 'coordinator') {
      expect(reply.steps.map(({ id }: { id: string }) => id)).toEqual(view.steps.map(({ id }: { id: string }) => id))
      break
    }
    await next()
  }
})
