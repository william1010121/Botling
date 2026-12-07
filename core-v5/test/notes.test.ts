import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import type { NotesFactory } from '../src/http/notes.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean() })

async function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'vn-'))
  cleanups.push(() => rmSync(stateDir, { force: true, recursive: true }))
  let publish!: Parameters<NotesFactory>[0]['changed']
  const daemon = await startDaemon({
    stateDir, port: 0, coordinatorEngine: 'mock',
    notes: ({ changed, reject }) => {
      publish = changed
      return {
        tools: new Map([
          ['app_note_edit', {
            description: 'Edit a Note', inputSchema: {}, roles: ['coordinator'],
            invoke: () => reject('Cell is at rev 4', { id: 'cell1', text: 'Current', rev: 4 }),
          }],
          ['app_note_read', {
            description: 'Read a Note', inputSchema: {}, roles: ['coordinator'],
            invoke: () => { throw new Error('Private fixture failure') },
          }],
        ]),
        call: () => ({ text: 'Fixture', mtime: 1 }),
        asset: () => new Uint8Array([1, 2, 3]),
        close() {},
      }
    },
  })
  cleanups.push(daemon.close)
  const loop = `http://127.0.0.1:${daemon.port}`
  function socket(path: string, input?: unknown) {
    return new Promise<{ status: number | undefined; body: Buffer }>((resolve, reject) => {
      const bytes = input === undefined ? undefined : JSON.stringify(input)
      const req = request({ socketPath: daemon.socketPath, path, method: bytes ? 'POST' : 'GET',
        headers: { host: 'localhost', ...bytes && {
          'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes),
        } } }, async (res) => {
        try {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) })
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.end(bytes)
    })
  }
  expect((await socket('/api/bots', { id: 'one', name: 'One' })).status).toBe(201)
  return { daemon, loop, socket, publish }
}

test('Note requests and pictures are available on the local socket only', async () => {
  const { loop, socket } = await fixture()
  const route = '/api/bots/one/note'
  const write = { method: 'write', input: { text: 'hello' } }
  expect((await fetch(loop + route, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(write) })).status).toBe(404)
  expect((await socket(route, write)).status).toBe(200)
  const ref = '/api/bots/one/note-assets/fig.v2.png'
  expect(await socket(ref)).toEqual({ status: 200, body: Buffer.from([1, 2, 3]) })
  expect((await fetch(loop + ref)).status).toBe(404)
})

test('the Note socket accepts a full-size multibyte Note and enforces its byte budget', async () => {
  const { socket } = await fixture()
  const route = '/api/bots/one/note'
  const write = (text: string) => socket(route, { method: 'write', input: { text } })
  expect((await write('界'.repeat(2_000_000))).status).toBe(200)
  expect((await write('\u0001'.repeat(3_000_000))).status).toBe(413)
})

test('only the socket live stream receives Note invalidations', async () => {
  const { daemon, loop, socket, publish } = await fixture()
  expect((await fetch(loop + '/api/events?live=1')).status).toBe(404)
  const stream = (local: boolean) => {
    let text = ''
    const ready = Promise.withResolvers<void>()
    const delivered = Promise.withResolvers<string>()
    const req = request(local
      ? { socketPath: daemon.socketPath, path: '/api/events?live=1', headers: { host: 'localhost' } }
      : loop + '/api/events', (res) => {
      res.setEncoding('utf8').on('data', (chunk) => {
        text += chunk
        if (text.includes('event: ready')) ready.resolve()
        // A subsequent bot creation confirms delivery from the same publisher.
        if (text.includes('"marker"')) delivered.resolve(text)
      })
    })
    req.end()
    cleanups.push(() => req.destroy())
    return { ready: ready.promise, delivered: delivered.promise }
  }
  const local = stream(true)
  const remote = stream(false)
  await Promise.all([local.ready, remote.ready])
  publish({ botId: 'one', mtime: 123 })
  await socket('/api/bots', { id: 'marker', name: 'Marker' })
  expect(await local.delivered).toContain('event: note')
  expect(await remote.delivered).not.toContain('event: note')
})

test('MCP sends explicit Note rejections and hides ordinary errors', async () => {
  const { daemon } = await fixture()
  const grant = daemon.coordinatorMcp('one')
  async function call(name: string, args: object) {
    const response = await fetch(grant.connection.url, {
      method: 'POST', headers: { authorization: `Bearer ${grant.connection.token}`,
        'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    return (await response.json()).result
  }
  const result = await call('app_note_edit', { id: 'cell1', rev: 1 })
  expect(result.isError).toBe(true)
  expect(JSON.parse(result.content[0].text)).toEqual({
    message: 'Cell is at rev 4', current: { id: 'cell1', text: 'Current', rev: 4 },
  })
  expect(await call('app_note_read', {})).toEqual({
    isError: true, content: [{ type: 'text', text: 'Tool call rejected' }],
  })
})

test('large margin questions take the normal socket message path', async () => {
  const { loop, socket } = await fixture()
  const text = '〔Note 旁註 c-0001〕\n' + '界'.repeat(8_400)
  const message = { text, requestId: 'one-request', engine: 'mock' }
  expect((await socket('/api/bots/one/messages', message)).status).toBe(201)
  expect((await socket('/api/bots/one/messages', { ...message, text: 'x'.repeat(8_500) })).status).toBe(400)
  expect((await fetch(loop + '/api/bots/one/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...message, engine: undefined }),
  })).status).toBe(404)
})
