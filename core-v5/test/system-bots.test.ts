import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { eq } from 'drizzle-orm'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { approvals, projects } from '../src/db/schema.ts'
import { createProject, seedSystemBots } from '../src/db/store.ts'
import { surfaceDeliveries } from '../src/db/surface-schema.ts'
import { defineTool } from '../src/mcp/tools.ts'
import { append, resolveDecision } from '../src/surfaces/events.ts'
import type { Notice } from '../src/surfaces/input.ts'
import { mcpCall, socketJson } from './fixtures/socket.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

function state() {
  const dir = mkdtempSync(join(tmpdir(), 'core-system-bots-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function start(stateDir = state()) {
  const daemon = await startDaemon({ stateDir, port: null, pluginRoots: { builtin: undefined }, surfacePilot: true })
  cleanups.push(daemon.close)
  return daemon
}

function database(path: string) {
  const storage = openDatabase(path)
  cleanups.push(storage.close)
  return storage.db
}

test('reserves IDs before seeding and rolls back a seed that would promote a pre-existing project', () => {
  const db = database(':memory:')
  expect(createProject(db, { id: 'main', name: 'Duplicate' })).toEqual({ status: 'reserved' })
  expect(createProject(db, { id: 'maintainer', name: 'Duplicate' })).toEqual({ status: 'reserved' })
  db.insert(projects).values({ id: 'maintainer', name: 'Existing private project' }).run()
  expect(() => seedSystemBots(db)).toThrow('Existing project uses reserved bot ID: maintainer')
  expect(db.select().from(projects).all()).toEqual([
    { id: 'maintainer', name: 'Existing private project', role: 'project', cwd: null, permissionMode: 'workspace-write',
      defaultWorkerEngine: null, defaultWorkerModel: null, defaultWorkerEffort: null,
      coordinatorEngine: null, parentId: null, subBotKind: null, subBotRequest: null, closed: false },
  ])
})

test('seeds default bots on daemon start and keeps a single copy and chat history on restart', async () => {
  const directory = state()
  const first = await start(directory)
  const defaults = [
    { id: 'main', name: 'Main bot', role: 'main' },
    { id: 'maintainer', name: 'Maintainer', role: 'maintainer' },
  ]
  expect(await socketJson(first.socketPath, '/api/bots')).toMatchObject({ status: 200, body: defaults })
  for (const { id } of defaults) {
    expect(await socketJson(first.socketPath, '/api/bots', { id, name: 'Duplicate' }))
      .toEqual({ status: 409, body: { error: 'reserved_bot_id' } })
  }
  expect(await socketJson(first.socketPath, '/api/bots', { id: 'forged', name: 'Forger', role: 'maintainer' }))
    .toMatchObject({ status: 400 })
  expect(await socketJson(first.socketPath, '/api/bots', { id: 'project', name: 'Project' })).toMatchObject({ status: 201 })
  const message = await socketJson(first.socketPath, '/api/bots/main/messages', { requestId: 'one', text: 'Keep this' })
  expect(message.status).toBe(201)
  await first.close()

  const reopened = await start(directory)
  expect(await socketJson(reopened.socketPath, '/api/bots')).toMatchObject({
    status: 200, body: [...defaults, { id: 'project', name: 'Project', role: 'project' }],
  })
  expect(await socketJson(reopened.socketPath, '/api/bots/main/snapshot')).toMatchObject({
    status: 200, body: { messages: [message.body] },
  })
})

test('keeps system capabilities disjoint from project tools and shares pending status without chat text', async () => {
  const directory = state()
  const daemon = await start(directory)
  const create = (id: string) => socketJson(daemon.socketPath, '/api/bots', { id, name: id })
  expect(await create('alpha')).toMatchObject({ status: 201 })
  expect(await create('beta')).toMatchObject({ status: 201 })
  expect(await socketJson(daemon.socketPath, '/api/bots/beta/messages', { requestId: 'private', text: 'Private conversation' }))
    .toMatchObject({ status: 201 })
  const db = database(join(directory, 'core.sqlite'))
  db.insert(approvals).values([
    { id: 'pending', projectId: 'alpha', kind: 'approve', prompt: 'Pending prompt', version: 1 },
    { id: 'resolved', projectId: 'beta', kind: 'approve', prompt: 'Resolved prompt', version: 2, response: 'allow' },
  ]).run()
  const evidence = [{ surfaceId: 'chat', entityId: '1' }]
  const options = [{ id: 'yes', label: 'Yes', result: 'approved' }, { id: 'no', label: 'No', result: 'rejected' }] as const
  let source = 0
  const record = (projectId: string, notice: Notice, entityId = 'charts') => db.transaction((tx) => append(tx,
    { projectId, surfaceId: 'research-os', entityId },
    { producer: 'test', sourceId: String(++source) }, notice, source))
  record('alpha', { kind: 'incident', incidentId: 'fault', severity: 'critical', summary: 'Fault', evidence })
  record('alpha', { kind: 'decision', gate: 'open-gate', evidence, options: [...options] })
  const resolved = record('beta', { kind: 'decision', gate: 'closed-gate', evidence, options: [...options] })
  db.transaction((tx) => resolveDecision(tx, 'beta', resolved.decisionId!, 'local', 10,
    { requestId: 'resolve', expectedVersion: 1, optionId: 'no' }, () => {}, () => null))
  record('alpha', { kind: 'blocker', summary: 'Open blocker', state: 'blocked' })
  record('beta', { kind: 'blocker', summary: 'Cleared blocker', state: 'cleared' }, 'cleared')
  record('beta', { kind: 'milestone', summary: 'Ready', state: 'ready' })
  const { seq } = record('beta', { kind: 'progress', summary: 'Private progress' })
  db.insert(surfaceDeliveries).values({
    projectId: 'beta', key: 'unexpected-delivery', seq, deliveryId: 'progress', deliveredAt: 10, count: 1, rank: 0,
  }).run()

  const scopedRead = defineTool('Read project history', ['coordinator'], z.strictObject({}),
    (_input, context) => context.projectId)
  daemon.plugins.load({ pluginId: 'fixture', revision: '1.0.0', mcp: { tools: [{ id: 'read_thread' }] } },
    new Map(), new Map([['read_thread', scopedRead]]))
  for (const id of ['plugins_status', 'plugins_reload']) {
    expect(() => daemon.plugins.load({ pluginId: 'forged', revision: '1.0.0', mcp: { tools: [{ id }] } },
      new Map(), new Map([[id, scopedRead]]))).toThrow('Invalid plugin tool registration')
  }
  const main = daemon.coordinatorMcp('main').connection
  const maintainer = daemon.coordinatorMcp('maintainer').connection
  const project = daemon.coordinatorMcp('alpha').connection
  const toolNames = async (connection: typeof main) => {
    const client = new Client({ name: 'role-test', version: '1' })
    cleanups.push(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(connection.url, {
      requestInit: { headers: { Authorization: 'Bearer ' + connection.token } },
    }))
    return (await client.listTools()).tools.map(({ name }) => name)
  }
  expect(await toolNames(main)).toEqual(['app_projects_overview', 'app_pending_overview', 'app_create_project'])
  expect(await toolNames(maintainer)).toEqual(['plugins_status', 'plugins_reload'])
  expect(await toolNames(project)).toEqual([
    'app_handoff', 'app_send_message', 'app_cancel_task', 'app_workers_list',
    'html_preview', 'html_render', 'surface_open', 'surface_emit', 'app_routines', 'read_thread',
  ])
  for (const [connection, names] of [
    [project, ['plugins_status', 'plugins_reload', 'app_projects_overview', 'app_pending_overview', 'app_create_project']],
    [maintainer, ['app_projects_overview', 'app_pending_overview', 'app_create_project', 'read_thread', 'surface_open']],
    [main, ['plugins_status', 'plugins_reload', 'read_thread', 'surface_open']],
  ] as const) {
    for (const name of names) {
      expect(await mcpCall(connection, name, { projectId: 'beta' })).toMatchObject({
        isError: true, content: [{ text: 'Tool unavailable for this scope' }],
      })
    }
  }
  expect(await mcpCall(project, 'read_thread', {})).toBe('alpha')
  expect(await mcpCall(project, 'read_thread', { projectId: 'beta' })).toMatchObject({ isError: true })
  expect(await mcpCall(main, 'app_projects_overview', {})).toEqual({
    projects: [
      { id: 'alpha', name: 'alpha', activeWorkers: 0, pendingApprovals: 1 },
      { id: 'beta', name: 'beta', activeWorkers: 0, pendingApprovals: 0 },
    ], nextAfter: null,
  })
  expect(await mcpCall(main, 'app_pending_overview', {})).toMatchObject({
    events: [
      { projectId: 'alpha', priority: 0, kind: 'incident' },
      { projectId: 'alpha', priority: 1, kind: 'decision' },
      { projectId: 'beta', priority: 2, kind: 'milestone' },
      { projectId: 'alpha', priority: 2, kind: 'blocker' },
    ],
    decisions: [{ projectId: 'alpha', gate: 'open-gate' }],
    approvals: [{ id: 'pending', projectId: 'alpha', kind: 'approve', version: 1 }],
  })
  expect(await mcpCall(main, 'app_pending_overview', { projectId: 'beta' })).toMatchObject({
    events: [{ projectId: 'beta', kind: 'milestone' }], decisions: [], approvals: [],
  })
  const input = { id: 'gamma', name: 'New project' }
  expect(await mcpCall(main, 'app_create_project', input)).toEqual({ status: 'created', project: input })
  expect(await mcpCall(main, 'app_create_project', input)).toEqual({ status: 'conflict' })
  expect(await mcpCall(main, 'app_create_project', { ...input, id: 'maintainer' })).toEqual({ status: 'reserved' })
  expect(await socketJson(daemon.socketPath, '/api/bots/gamma/snapshot')).toMatchObject({
    status: 200, body: { project: { ...input, role: 'project' } },
  })

  db.update(projects).set({ role: 'maintainer' }).where(eq(projects.id, 'alpha')).run()
  expect(() => daemon.coordinatorMcp('alpha')).toThrow('MCP scope unavailable')
  const stale = await fetch(project.url, { method: 'POST', headers: { Authorization: 'Bearer ' + project.token } })
  expect(stale.status).toBe(401)
})

test('omits system bot approvals from the Main pending overview', async () => {
  const directory = state()
  const daemon = await start(directory)
  const db = database(join(directory, 'core.sqlite'))
  db.insert(approvals).values({
    id: 'system', projectId: 'maintainer', kind: 'approve', prompt: 'Maintenance approval', version: 1,
  }).run()

  const { connection } = daemon.coordinatorMcp('main')
  expect(await mcpCall(connection, 'app_pending_overview', {})).toMatchObject({ approvals: [] })
})

test('only an active Maintainer grant can reload a revision after entering the reload queue', async () => {
  const directory = state()
  const daemon = await start(directory)
  const dir = join(directory, 'plugins', 'fixture')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ pluginId: 'fixture', version: '1.0.0' }))
  const grant = daemon.coordinatorMcp('maintainer')
  const reload = daemon.plugins.reload.bind(daemon.plugins)
  const spy = vi.spyOn(daemon.plugins, 'reload').mockImplementationOnce((live) => {
    const queued = reload(live)
    grant.revoke()
    return queued
  })
  expect(await mcpCall(grant.connection, 'plugins_reload', {})).toMatchObject({ isError: true })
  expect(spy).toHaveBeenCalledOnce()
  const { connection } = daemon.coordinatorMcp('maintainer')
  expect(await mcpCall(connection, 'plugins_status', {})).toEqual([])
  expect(await mcpCall(connection, 'plugins_reload', {})).toEqual({ rejected: [] })
  expect(await mcpCall(connection, 'plugins_status', {})).toMatchObject([{ pluginId: 'fixture', version: '1.0.0' }])
})
