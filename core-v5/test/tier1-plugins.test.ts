import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { startDaemon } from '../src/daemon.ts'

const dir = mkdtempSync(join(tmpdir(), 'tier1-plugins-'))
const dev = join(dir, 'dev')
let daemon: Awaited<ReturnType<typeof startDaemon>>
const projectId = 'alpha'
let messageId: number

const pinText = '🧪'.repeat(16)
const cardText = '<img src=x onerror=alert(1)>'
const cases = [
  { pluginId: 'botling.note', slot: 'tabs', contribution: 'botling.note.tab', command: 'note.outline',
    params: { markdown: '<!-- cell: stable -->\n# Title\n<!-- branch: Fork -->\n<!-- route: A -->\nDetails\n<!-- end branch -->' },
    expected: [expect.objectContaining({ id: 'stable', text: '# Title' }),
      expect.objectContaining({ name: 'Fork', routes: expect.arrayContaining([expect.objectContaining({ name: 'A' })]) })] },
  { pluginId: 'botling.routines', slot: 'tabs', contribution: 'botling.routines.panel', command: 'routines.list',
    params: [{ id: 'job', label: 'Job', status: 'active' }], expected: [{ id: 'job', label: 'Job', status: 'active' }] },
  { pluginId: 'botling.board', slot: 'pinItems', contribution: 'botling.board.pin', command: 'board.pin',
    data: { text: pinText }, expected: { label: '🧪'.repeat(13) + '…', text: pinText } },
  { pluginId: 'botling.cards', slot: 'chatCards', contribution: 'botling.cards.web-preview', command: 'cards.preview',
    data: { title: 'Page', text: cardText }, expected: { title: 'Page', text: cardText } },
  { pluginId: 'botling.catchup', slot: 'chatCards', contribution: 'botling.catchup.summary', command: 'catchup.summary',
    data: { bullets: ['Finished', 'Pending'] }, expected: { bullets: ['Finished', 'Pending'] } },
  { pluginId: 'report', slot: 'chatCards', contribution: 'botling.report.card', command: 'report.preview',
    data: { title: 'Report', summary: 'Measurements' }, expected: { title: 'Report', summary: 'Measurements' } },
] as const

function socket(path: string, input?: unknown) {
  return new Promise<{ status: number; body: string; type?: string }>((resolve, reject) => {
    const json = input === undefined ? undefined : JSON.stringify(input)
    const req = request({ socketPath: daemon.socketPath, path, method: json === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', ...(json === undefined ? {} : {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(json),
      }) } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve({
        status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString(),
        type: response.headers['content-type'],
      }))
    })
    req.on('error', reject)
    req.end(json)
  })
}

beforeAll(async () => {
  cpSync(new URL('../plugins/botling.cards', import.meta.url), join(dev, 'botling.cards'), { recursive: true })
  daemon = await startDaemon({ stateDir: dir, port: 0, pluginRoots: { dev } })
  for (const id of [projectId, 'beta']) {
    expect((await socket('/api/bots', { id, name: id })).status).toBe(201)
  }
  const created = await socket('/api/bots/alpha/messages', { requestId: 'seed', text: 'Saved reply' })
  expect(created.status).toBe(201)
  messageId = JSON.parse(created.body).id
})

afterAll(async () => {
  await daemon?.close()
  rmSync(dir, { recursive: true, force: true })
})

function manifest(pluginId: string) {
  const plugin = daemon.plugins.list().find((candidate) => candidate.pluginId === pluginId)
  expect(plugin).toBeDefined()
  return plugin!
}

const frameRoute = '/api/plugins/frame-call'

test.each(cases)('$pluginId serves its declared frame and dispatches only in the bound revision and scope', async (item) => {
  const plugin = manifest(item.pluginId)
  const view = plugin.ui[item.slot].find(({ id }) => id === item.contribution)
  expect(view).toMatchObject({ entry: 'frame.html', commands: [item.command] })
  expect(plugin.commands).toContainEqual(expect.objectContaining({ id: item.command }))
  const base = '/api/plugins/' + item.pluginId + '/revisions/'
  const asset = (file: string, revision = plugin.revision) => socket(base + revision + '/assets/' + file)
  const frame = await asset(view!.entry!)
  expect(frame).toMatchObject({ status: 200, type: expect.stringMatching(/^text\/html/) })
  for (const file of view!.assets ?? []) {
    expect(frame.body).toContain(file)
    expect(await asset(file)).toMatchObject({ status: 200, body: expect.stringMatching(/\S/) })
  }
  for (const file of ['manifest.json', 'index.ts', '%2e%2e/frame.html', 'missing.css']) {
    expect((await asset(file)).status).toBe(404)
  }
  expect((await asset('frame.html', plugin.version)).status).toBe(404)
  expect((await fetch('http://localhost:' + daemon.port + base + plugin.revision + '/assets/frame.html')).status)
    .toBe(404)
  const ref = { pluginId: plugin.pluginId, revision: plugin.revision, slot: item.slot, contribution: item.contribution }
  const instance = item.slot === 'tabs' ? undefined : item.contribution.split('.').at(-1)
  if ('data' in item) {
    const row = { ...ref, id: instance, data: item.data, fallback: 'Saved', ...(item.slot === 'chatCards' && { messageId }) }
    expect((await socket('/api/bots/alpha/frame-records', row)).status).toBe(201)
    if (item.slot === 'chatCards') expect((await socket('/api/bots/beta/frame-records', row)).status).toBe(404)
  }
  const call = { ...ref, projectId, instance, command: item.command, params: 'params' in item ? item.params : null }
  const output = await socket(frameRoute, call)
  expect(output.status).toBe(200)
  expect(JSON.parse(output.body)).toEqual(item.expected)
  expect((await socket(frameRoute, { ...call, revision: plugin.version })).status)
    .toBe(item.slot === 'tabs' ? 409 : 404)
  expect((await socket(frameRoute, { ...call, data: { projectId: 'beta' } })).status).toBe(400)
  expect((await socket(frameRoute, { ...call, contribution: 'constructor' })).status).toBe(404)
  expect((await socket(frameRoute, { ...call, command: '__proto__' })).status).toBe(404)
  expect((await socket(frameRoute, { ...call, projectId: 'unknown' })).status).toBe(404)
  expect((await socket(frameRoute, { ...call, instance: 'forged' })).status).toBe(404)
  expect((await socket(frameRoute, { ...call, params: { projectId: 'beta', data: item.expected } })).status).toBe(422)
  if ('data' in item) {
    expect((await socket(frameRoute, { ...call, projectId: 'beta' })).status).toBe(404)
    expect((await socket('/api/plugins/' + plugin.pluginId + '/commands/' + item.command, null)).status).toBe(422)
  }
})

test('command-only manifests expose the exact immutable rules and slash descriptor', async () => {
  for (const [pluginId, command] of [
    ['botling.orchestration', 'orchestration.rules'],
    ['botling.design', 'design'],
  ]) {
    expect(manifest(pluginId)).toMatchObject({ ui: { tabs: [], chatCards: [], pinItems: [] }, commands: [{ id: command }] })
    const route = '/api/plugins/' + pluginId + '/commands/' + command
    const valid = await socket(route, null)
    expect(valid.status).toBe(200)
    const result = JSON.parse(valid.body)
    if (command === 'design') {
      expect(result.slash).toBe('design')
      expect(manifest(pluginId).slash).toEqual([{ name: 'design', command: 'design', about: result.about }])
    }
    else expect(result).toMatchObject({ format: 1, slots: { 'followUp.4': expect.stringContaining('own words') } })
    expect((await socket(route, { rules: { 'followUp.4': 'forged' } })).status).toBe(422)
  }
})

test('Note accepts maximum escaped input and Routines refuses invalid transitions and frame escalation', async () => {
  const note = manifest('botling.note')
  const outline = { pluginId: note.pluginId, revision: note.revision, slot: 'tabs', projectId,
    command: 'note.outline', contribution: 'botling.note.tab' }
  const markdown = '漢\\"\n'.repeat(2048)
  expect(note.mcp.tools).toEqual([{ id: 'note.outline' }])
  expect((await socket(frameRoute, { ...outline, params: { markdown } })).status).toBe(200)
  expect((await socket(frameRoute, { ...outline, params: { markdown: markdown + '字' } })).status).toBe(422)

  const routines = manifest('botling.routines')
  const change = { routine: { id: 'job', label: 'Job', status: 'active' }, operation: 'pause' }
  const route = '/api/plugins/botling.routines/commands/routines.change'
  expect(JSON.parse((await socket(route, change)).body)).toMatchObject({ status: 'paused' })
  expect((await socket(route, { ...change, operation: 'execute' })).status).toBe(422)
  expect((await socket(route, { ...change, routine: { ...change.routine, id: '../job' } })).status).toBe(422)
  expect((await socket(route, { ...change, routine: { ...change.routine, status: 'cancelled' } })).status).toBe(422)
  expect((await socket(frameRoute, { ...outline, pluginId: routines.pluginId, revision: routines.revision,
    contribution: 'botling.routines.panel', command: 'routines.change', params: change })).status).toBe(404)
})

test('coordinator MCP exposes bounded Note outline and leaves unrelated project routes private', async () => {
  const { connection } = daemon.coordinatorMcp(projectId)
  const client = new Client({ name: 'tier1', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(connection.url, {
    requestInit: { headers: { Authorization: 'Bearer ' + connection.token } },
  }))
  try {
    const tools = await client.listTools()
    expect(tools.tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['note.outline', 'report.build']))
    expect(tools.tools.map(({ name }) => name)).not.toContain('board.pin')
    const note = await client.callTool({ name: 'note.outline', arguments: { markdown: '# Note' } })
    expect(note.isError).toBeFalsy()
    expect(JSON.stringify(note.content)).toContain('# Note')
    const forged = await client.callTool({ name: 'note.outline', arguments: { markdown: '# Note', projectId: 'beta' } })
    expect(forged.isError).toBe(true)
  } finally {
    await client.close()
  }
})

test('replacement of built-in card assets invalidates its existing instance while its fallback survives', async () => {
  const card = manifest('botling.cards')
  const row = { id: 'historical', pluginId: card.pluginId, revision: card.revision, slot: 'chatCards',
    contribution: 'botling.cards.web-preview', messageId, fallback: 'Original text', data: { title: 'Before', text: 'Text' } }
  expect((await socket('/api/bots/alpha/frame-records', row)).status).toBe(201)
  writeFileSync(join(dev, 'botling.cards/frame.css'), 'body { margin: 8px; }')
  const reload = await socket('/api/plugins/reload', {})
  expect(reload).toMatchObject({ status: 200, body: '{"rejected":[]}' })
  expect(manifest('botling.cards').revision).not.toBe(card.revision)
  const { id, messageId: _, fallback: __, data: ___, ...identity } = row
  expect((await socket(frameRoute, { ...identity, projectId, instance: id, command: 'cards.preview', params: null })).status)
    .toBe(409)
  const retired = '/api/plugins/botling.cards/revisions/' + card.revision + '/assets/frame.html'
  expect((await socket(retired)).status).toBe(404)
  const snapshot = await socket('/api/bots/alpha/snapshot')
  expect(snapshot.body).toContain(row.fallback)
})
