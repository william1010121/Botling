// @ts-expect-error jsdom is used only to run the browser script against a DOM.
import { JSDOM } from 'jsdom'
import { realpathSync } from 'node:fs'
import { afterEach, expect, test, vi } from 'vitest'
import { openDatabase } from '../src/db/init.ts'
import { approvals, messages, projects, rehearsalProjects, workers as workerRows } from '../src/db/schema.ts'
import { seedSystemBots } from '../src/db/store.ts'
import { engineRegistry } from '../src/engines/registry.ts'
import { createApp } from '../src/http/app.ts'
import { Changes } from '../src/http/events.ts'
import type { AccessVerifier } from '../src/http/remote/access.ts'
import { WorkerManager } from '../src/workers/manager.ts'

const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function fixture() {
  const database = openDatabase(':memory:')
  cleanups.push(database.close)
  const { db } = database
  const changes = new Changes()
  const workers = new WorkerManager(db, engineRegistry(), changes.publish, {})
  cleanups.push(() => workers.close())
  const permissions = new Map<string, ('reply' | 'approve')[]>([
    ['reader', []], ['phone', ['reply', 'approve']], ['other', ['reply', 'approve']],
    ['empty', ['reply', 'approve']], ['reserved', ['reply', 'approve']], ['reply-only', ['reply']], ['approve-only', ['approve']],
  ])
  let authenticated = true
  const access: AccessVerifier = async (token) => {
    const granted = permissions.get(token)
    if (!authenticated || !granted) return
    const subject = token
    return { kind: 'remote', actor: 'access:' + subject, expiresAt: Date.now() + 60_000, grant: {
      subject,
      projectIds: subject === 'reserved' ? ['main', 'maintainer'] : subject === 'other' ? ['other'] :
        subject === 'empty' ? ['missing'] : ['demo', 'extra'],
      permissions: granted,
    } }
  }
  const app = createApp(db, workers, changes, access)
  const request = (path: string, token?: string, init?: RequestInit, transport: 'socket' | 'loopback' = 'loopback') => {
    const headers = new Headers(init?.headers)
    headers.set('host', 'localhost')
    if (token) headers.set('cf-access-jwt-assertion', token)
    return app.fetch(new Request('http://localhost' + path, { ...init, headers }), { transport })
  }
  db.insert(projects).values([
    { id: 'demo', name: 'Demo' }, { id: 'extra', name: 'Extra' }, { id: 'other', name: 'Private' },
  ]).run()
  return { db, request, expire: () => { authenticated = false } }
}

test('only the local socket may resolve a project execution folder, including one imported from v3', async () => {
  const { db, request } = fixture()
  const folder = realpathSync.native(new URL('.', import.meta.url))
  db.insert(rehearsalProjects).values({
    projectId: 'demo', legacyId: 'old-demo', archived: { sourceProfile: { folder } }, waitingCount: 0,
  }).run()
  const url = '/api/bots/demo/execution-folder'
  expect((await request(url, 'reader')).status).toBe(403)
  expect(await (await request(url, undefined, undefined, 'socket')).json()).toEqual({ folder })
  expect((await request('/api/bots/missing/execution-folder', undefined, undefined, 'socket')).status).toBe(404)
})

test('bot list returns only granted projects and computes their own summaries and counts', async () => {
  const { db, request } = fixture()
  db.insert(messages).values([
    { projectId: 'demo', text: 'older', role: 'user' },
    { projectId: 'demo', text: '字'.repeat(170), role: 'worker' },
    { projectId: 'other', text: 'private message', role: 'user' },
  ]).run()
  db.insert(workerRows).values([
    { projectId: 'demo', id: 'running', requestId: 'running', status: 'running', task: 'Running task' },
    { projectId: 'demo', id: 'queued', requestId: 'queued', status: 'queued', task: 'Queued task' },
    { projectId: 'demo', id: 'done', requestId: 'done', status: 'completed', task: 'Finished task' },
    { projectId: 'other', id: 'private', requestId: 'private', status: 'running', task: 'Private task' },
  ]).run()
  db.insert(approvals).values([
    { projectId: 'demo', id: 'pending', kind: 'reply', prompt: 'Pending', version: 1 },
    { projectId: 'demo', id: 'done', kind: 'approve', prompt: 'Resolved', version: 2, response: 'allow' },
    { projectId: 'other', id: 'private', kind: 'approve', prompt: 'Private card', version: 1 },
  ]).run()
  const list = (token?: string) => request('/api/bots', token)
  expect((await list()).status).toBe(401)
  expect((await list('invalid')).status).toBe(401)
  const reader = await list('reader')
  expect(reader.headers.get('cache-control')).toBe('no-store')
  const demo = {
    id: 'demo', name: 'Demo', role: 'project', latestMessage: '字'.repeat(160), activeWorkers: 2, pendingApprovals: 1,
    latestAt: expect.any(Number),
  }
  const extra = { id: 'extra', name: 'Extra', role: 'project', latestMessage: null, activeWorkers: 0, pendingApprovals: 0,
    latestAt: null }
  const other = {
    id: 'other', name: 'Private', role: 'project', latestMessage: 'private message', activeWorkers: 1, pendingApprovals: 1,
    latestAt: expect.any(Number),
  }
  expect(await reader.json()).toEqual([demo, extra])
  expect(await (await list('other')).json()).toEqual([other])
  expect(await (await list('empty')).json()).toEqual([])
  expect(await (await request('/api/bots', undefined, undefined, 'socket')).json()).toEqual([demo, extra, other])
})

test('remote project grants cannot expose or send messages to system bots', async () => {
  const { db, request } = fixture()
  seedSystemBots(db)
  expect(await (await request('/api/bots', 'reserved')).json()).toEqual([])
  for (const id of ['main', 'maintainer']) {
    const snapshot = '/api/bots/' + id + '/snapshot'
    expect((await request(snapshot, undefined, undefined, 'socket')).status).toBe(200)
    expect((await request(snapshot, 'reserved')).status).toBe(404)
    const message = await request('/api/bots/' + id + '/messages', 'reserved', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'remote', text: 'Send' }),
    })
    expect(message.status).toBe(404)
  }
})

test('snapshot paginates the authorized project by an exclusive message id', async () => {
  const { db, request } = fixture()
  db.insert(messages).values(Array.from({ length: 101 }, (_, index) => ({
    projectId: 'demo', role: 'user' as const, text: String(index + 1),
  }))).run()
  const path = '/api/bots/demo/snapshot'
  const first = await (await request(path, 'reader')).json()
  expect(first.messages).toHaveLength(100)
  expect(first.messages[0].text).toBe('2')
  expect(first.messages.at(-1).text).toBe('101')
  expect(first.nextBefore).toBe(first.messages[0].id)
  expect(first.permissions).toEqual({ reply: false, approve: false })
  const older = path + '?before=' + first.nextBefore
  expect(await (await request(older, 'reader')).json()).toMatchObject({
    messages: [{ text: '1' }], nextBefore: null,
  })
  for (const cursor of ['', '-1', '1e0', '9007199254740993']) {
    expect((await request(path + '?before=' + cursor, 'reader')).status).toBe(400)
  }
  expect((await request(older, 'other')).status).toBe(404)
})

test('serves an install manifest and fixed same-origin PWA assets under restrictive CSP', async () => {
  const { request } = fixture()
  const types = new Map([
    ['/remote', 'text/html'], ['/remote/app.js', 'text/javascript'], ['/remote/app.css', 'text/css'],
    ['/remote/manifest.webmanifest', 'application/manifest+json'],
  ])
  for (const [path, type] of types) {
    const response = await request(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain(type)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-security-policy')?.split('; ')).toEqual([
      "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
      "manifest-src 'self'", "img-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    ])
    const body = await response.text()
    if (type === 'text/html') {
      expect(body).toContain('src="/remote/app.js"')
      expect(body).toContain('name="viewport"')
    } else if (type === 'text/css') {
      expect(body).toContain('prefers-color-scheme: light')
    } else if (type === 'application/manifest+json') {
      const manifest = JSON.parse(body)
      expect(manifest).toMatchObject({ start_url: '/remote', display: 'standalone' })
      expect(manifest.icons.map(({ sizes }: { sizes: string }) => sizes)).toEqual(['192x192', '512x512'])
      for (const { src, sizes } of manifest.icons) {
        const icon = await request(src)
        expect(icon.headers.get('content-type')).toBe('image/png')
        const png = Buffer.from(await icon.arrayBuffer())
        expect(png.toString('hex', 0, 8)).toBe('89504e470d0a1a0a')
        expect(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20)).toBe(sizes)
      }
    }
  }
  expect((await request('/remote/access.ts')).status).toBe(404)
})

class PhoneEvents extends EventTarget {
  static OPEN = 1
  static CLOSED = 2
  static instances: PhoneEvents[] = []
  readyState = PhoneEvents.OPEN
  readonly path: string
  constructor(path: string) {
    super()
    this.path = path
    PhoneEvents.instances.push(this)
  }
  close() { this.readyState = PhoneEvents.CLOSED }
  emit(type: string) { this.dispatchEvent(new Event(type)) }
}

async function phonePage(request: ReturnType<typeof fixture>['request']) {
  const html = await (await request('/remote')).text()
  const script = await (await request('/remote/app.js')).text()
  const dom = new JSDOM(html, { url: 'http://localhost/remote', runScripts: 'outside-only' })
  const window = dom.window as Window & typeof globalThis
  cleanups.push(() => window.close())
  PhoneEvents.instances = []
  Object.assign(window, { EventSource: PhoneEvents, AbortSignal })
  const pick = <T extends HTMLElement>(selector: string) => window.document.querySelector<T>(selector)!
  return { window, script, pick }
}

test.each([
  { token: 'reply-only', reply: true, approve: false },
  { token: 'approve-only', reply: false, approve: true },
])('snapshot and phone controls honor the $token grant', async ({ token, reply, approve }) => {
  const { db, request } = fixture()
  db.insert(approvals).values([
    { projectId: 'demo', id: 'reply-card', prompt: 'Reply here', kind: 'reply', version: 1 },
    { projectId: 'demo', id: 'approve-card', prompt: 'Run?', kind: 'approve', version: 1 },
  ]).run()
  const snapshot = await request('/api/bots/demo/snapshot', token)
  expect(snapshot.status).toBe(200)
  expect((await snapshot.json()).permissions).toEqual({ reply, approve })

  const { window, script, pick } = await phonePage(request)
  Object.assign(window, { fetch: (path: string, init?: RequestInit) => request(path, token, init) })
  window.eval(script)
  await vi.waitFor(() => {
    expect(pick('#work').textContent).toContain('Reply here')
    expect(pick('#work').textContent).toContain('Run?')
  })
  expect(pick('#composer').hidden).toBe(!reply)
  const work = pick('#work')
  expect(Boolean(work.querySelector('textarea'))).toBe(reply)
  expect(Boolean(work.querySelector('button[value="reply"]'))).toBe(reply)
  expect(Boolean(work.querySelector('button[value="allow"]'))).toBe(approve)
  expect(Boolean(work.querySelector('button[value="deny"]'))).toBe(approve)
})

test.each([
  ['opaque redirect', () => Object.defineProperty(Response.error(), 'type', { value: 'opaqueredirect' })],
  ['200 text/html', () => new Response('<h1>Sign in</h1>', {
    status: 200, headers: { 'content-type': 'text/html' },
  })],
  ['403 text/html', () => new Response('<h1>Sign in</h1>', {
    status: 403, headers: { 'content-type': 'text/html' },
  })],
] as const)('phone clears the loaded workspace when fetch returns %s', async (_label, accessResponse) => {
  const { db, request } = fixture()
  db.insert(messages).values({ projectId: 'demo', text: 'Loaded message', role: 'worker' }).run()
  db.insert(approvals).values({
    projectId: 'demo', id: 'pending', prompt: 'Loaded card', kind: 'approve', version: 1,
  }).run()
  const { window, script, pick } = await phonePage(request)
  let expired = false
  Object.assign(window, {
    fetch: (path: string, init?: RequestInit) => expired ? accessResponse() : request(path, 'phone', init),
  })
  window.eval(script)
  const login = pick('#login')
  const bots = pick<HTMLSelectElement>('#bots')
  const chat = pick('#messages')
  const work = pick('#work')
  const draft = pick<HTMLTextAreaElement>('#draft')
  await vi.waitFor(() => {
    expect(chat.textContent).toContain('Loaded message')
    expect(work.textContent).toContain('Loaded card')
  })
  expect(login.hidden).toBe(true)
  expect(bots.options).toHaveLength(2)
  draft.value = 'Unsent message'

  expired = true
  PhoneEvents.instances[0].emit('changed')
  await vi.waitFor(() => expect(login.hidden).toBe(false))
  expect(bots.options).toHaveLength(0)
  expect(chat.childNodes).toHaveLength(0)
  expect(work.childNodes).toHaveLength(0)
  expect(draft.value).toBe('')
})

test('phone reconciles fresh snapshots, safely retries writes and asks for login after SSE loses authorization', async () => {
  const { db, request, expire } = fixture()
  const { window, script, pick } = await phonePage(request)
  const { document } = window
  const chat = pick('#messages')
  const work = pick('#work')
  const notice = pick('#notice')
  const send = pick<HTMLButtonElement>('#send')
  const draft = pick<HTMLTextAreaElement>('#draft')
  const bots = pick<HTMLSelectElement>('#bots')
  const attacks = '<img src=x onerror=alert(1)>'
  db.insert(messages).values({ projectId: 'demo', text: attacks, role: 'worker' }).run()
  db.insert(workerRows).values({
    projectId: 'demo', id: 'alive', requestId: 'alive', task: 'Working', status: 'running',
  }).run()
  db.insert(approvals).values([
    { projectId: 'demo', id: 'reply-card', prompt: 'Reply here', kind: 'reply', version: 3 },
    { projectId: 'demo', id: 'approve-card', prompt: 'Run?', kind: 'approve', version: 2 },
  ]).run()
  const writes: { path: string; body: Record<string, unknown> }[] = []
  const getPaths: string[] = []
  let dropReceipt = true
  const fetch = async (path: string, init?: RequestInit) => {
    if (typeof init?.body === 'string') writes.push({ path, body: JSON.parse(init.body) })
    else getPaths.push(path)
    const response = await request(path, 'phone', init)
    if (path.endsWith('/messages') && dropReceipt) {
      dropReceipt = false
      expect(response.status).toBe(201)
      throw new TypeError('lost receipt')
    }
    return response
  }
  const reconnects: (() => void)[] = []
  Object.assign(window, { fetch,
    setTimeout: (callback: () => void) => reconnects.push(callback),
  })
  window.eval(script)
  await vi.waitFor(() => expect(chat.textContent).toContain(attacks))
  expect(chat.querySelector('img')).toBeNull()
  expect(work.textContent).toContain('Working')
  const [events] = PhoneEvents.instances
  expect(events.path).toBe('/api/events')

  draft.value = 'Sent once'
  send.click()
  send.click()
  await vi.waitFor(() => expect(notice.textContent).toContain('請重試'))
  expect(writes).toHaveLength(1)
  expect(writes[0].body.requestId).toMatch(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  expect(draft.readOnly).toBe(true)
  send.click()
  await vi.waitFor(() => expect(chat.textContent).toContain('Sent once'))
  expect(writes[1]).toEqual(writes[0])
  expect(db.select().from(messages).all().filter(({ text }) => text === 'Sent once')).toHaveLength(1)

  db.insert(messages).values({ projectId: 'demo', text: 'SSE change', role: 'worker' }).run()
  events.emit('changed')
  await vi.waitFor(() => expect(chat.textContent).toContain('SSE change'))
  db.insert(messages).values({ projectId: 'demo', text: 'Reconnected', role: 'worker' }).run()
  events.emit('ready')
  await vi.waitFor(() => expect(chat.textContent).toContain('Reconnected'))
  expect(PhoneEvents.instances).toHaveLength(1)

  events.close()
  events.emit('error')
  await vi.waitFor(() => expect(reconnects).toHaveLength(1))
  reconnects.shift()!()
  expect(PhoneEvents.instances).toHaveLength(2)
  const reconnected = PhoneEvents.instances[1]
  expect(reconnected.path).toBe('/api/events')

  const answer = pick<HTMLTextAreaElement>('#work textarea')
  answer.value = 'Continue'
  db.insert(messages).values({ projectId: 'demo', text: 'Foreground', role: 'worker' }).run()
  Object.defineProperty(document, 'visibilityState', { value: 'visible' })
  document.dispatchEvent(new window.Event('visibilitychange'))
  await vi.waitFor(() => expect(chat.textContent).toContain('Foreground'))
  expect(pick('#work textarea')).toBe(answer)
  expect(answer.value).toBe('Continue')
  pick<HTMLButtonElement>('#work button[value="reply"]').click()
  await vi.waitFor(() => expect(work.textContent).not.toContain('Reply here'))
  pick<HTMLButtonElement>('#work button[value="allow"]').click()
  await vi.waitFor(() => expect(work.textContent).not.toContain('Run?'))
  expect(writes.slice(2)).toEqual([
    { path: '/api/approvals/reply-card', body: { kind: 'reply', version: 3, text: 'Continue' } },
    { path: '/api/approvals/approve-card', body: { kind: 'approve', version: 2, decision: 'allow' } },
  ])
  bots.value = 'extra'
  bots.dispatchEvent(new window.Event('change'))
  await vi.waitFor(() => expect(getPaths).toContain('/api/bots/extra/snapshot'))
  expect(work.textContent).not.toContain('Working')
  db.insert(messages).values(Array.from({ length: 101 }, (_, index) => ({
    projectId: 'extra', role: 'user' as const, text: 'Extra message ' + (index + 1),
  }))).run()
  reconnected.emit('changed')
  await vi.waitFor(() => expect(chat.textContent).toContain('Extra message 101'))
  pick<HTMLButtonElement>('#older').click()
  await vi.waitFor(() => expect(chat.querySelectorAll('article')).toHaveLength(1))
  expect(chat.textContent).toContain('Extra message 1')
  expect(chat.textContent).not.toContain('Extra message 101')
  pick<HTMLButtonElement>('#latest').click()
  await vi.waitFor(() => expect(chat.textContent).toContain('Extra message 101'))

  draft.value = 'Unsent message'
  expect(reconnected.readyState).toBe(PhoneEvents.OPEN)
  expire()
  reconnected.emit('error')
  await vi.waitFor(() => expect(pick('#login').hidden).toBe(false))
  expect(pick('#connection').textContent).toContain('重新登入')
  expect(reconnected.readyState).toBe(PhoneEvents.CLOSED)
  expect(bots.options.length).toBe(0)
  expect(draft.value).toBe('')
  expect(reconnects).toHaveLength(0)
  expect(pick('#project').hidden).toBe(true)
  expect(pick('#composer').hidden).toBe(true)
  expect(chat.textContent).toBe('')
})
