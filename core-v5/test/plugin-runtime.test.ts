import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { execFile } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, expect, test } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import { PluginHost } from '../src/plugins/host.ts'

const exec = promisify(execFile)
const sample = fileURLToPath(new URL('../plugins/report-sample', import.meta.url))
const cliEntry = fileURLToPath(new URL('../src/daemon.ts', import.meta.url))
const id = 'report-sample'
const command = 'report.render'
const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function temporary() {
  const directory = mkdtempSync(join(tmpdir(), 'plugins-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function fixture(root: string, version: string, label: string) {
  const dir = join(root, id)
  cpSync(sample, dir, { recursive: true })
  const manifest = join(dir, 'manifest.json')
  const data = JSON.parse(readFileSync(manifest, 'utf8'))
  data.version = version
  data.ui.chatCards[0].title = label
  writeFileSync(manifest, JSON.stringify(data))
  writeFileSync(join(dir, 'guide.md'), label + ' guide\n')
  writeFileSync(join(dir, 'skills/report/SKILL.md'), label + ' skill\n')
  const render = join(dir, 'render.ts')
  const code = readFileSync(render, 'utf8').replace("format: 'markdown'", 'format: ' + JSON.stringify(label))
  writeFileSync(render, code)
  return dir
}

async function hostWith(builtin: string, installed?: string, dev?: string) {
  const host = new PluginHost()
  cleanups.push(() => host.close())
  expect(await host.start({ builtin, installed, dev }, temporary())).toEqual({ rejected: [] })
  return host
}

test('chooses dev, installed, then builtin and registers same-version content with a new immutable identity', async () => {
  const builtin = temporary()
  const installed = temporary()
  const dev = temporary()
  fixture(builtin, '3.0.0', 'builtin')
  fixture(installed, '2.0.0', 'installed')
  const dir = fixture(dev, '1.0.0+dev', 'dev')
  const host = await hostWith(builtin, installed, dev)
  const [first] = host.list()
  expect(first.version).toBe('1.0.0+dev')
  expect(first.revision).toMatch(/^1\.0\.0\+sha\.[a-f0-9]{64}$/)
  expect(await host.dispatch(command, { title: 'Test' })).toMatchObject({ format: 'dev' })
  expect(await host.reload()).toEqual({ rejected: [] })
  expect(host.list()[0]).toBe(first)

  writeFileSync(join(dir, 'guide.md'), 'edited without bumping version')
  await host.reload()
  expect(host.list()[0].revision).not.toBe(first.revision)
  expect(readFileSync(first.guides![0].file, 'utf8')).toBe('dev guide\n')
  expect(readFileSync(host.list()[0].guides![0].file, 'utf8')).toBe('edited without bumping version')

  rmSync(dir, { recursive: true })
  await host.reload()
  expect(await host.dispatch(command, { title: 'Test' })).toMatchObject({ format: 'installed' })
  rmSync(join(installed, id), { recursive: true })
  await host.reload()
  expect(await host.dispatch(command, { title: 'Test' })).toMatchObject({ format: 'builtin' })
  rmSync(join(builtin, id), { recursive: true })
  await host.reload()
  expect(host.list()).toEqual([])
  await expect(host.dispatch(command, { title: 'Test' })).rejects.toThrow('Unknown')
})

test('rejects symlinked roots, plugin folders and files, paths outside snapshots, and invalid manifests', async () => {
  const base = temporary()
  const builtin = temporary()
  const installed = temporary()
  const dir = fixture(builtin, '1.0.0', 'good')
  const host = await hostWith(builtin, installed)
  const [before] = host.list()
  const local = join(installed, id)
  symlinkSync(dir, local, 'dir')
  expect(await host.reload()).toEqual({ rejected: [id] })
  unlinkSync(local)
  cpSync(dir, local, { recursive: true })
  const guide = join(local, 'guide.md')
  rmSync(guide)
  symlinkSync(join(dir, 'guide.md'), guide)
  expect(await host.reload()).toEqual({ rejected: [id] })
  rmSync(guide)
  symlinkSync(join(dir, 'skills'), join(local, 'other'), 'dir')
  expect(await host.reload()).toEqual({ rejected: [id] })
  unlinkSync(join(local, 'other'))
  writeFileSync(guide, 'local')
  const manifest = join(local, 'manifest.json')
  const valid = JSON.parse(readFileSync(manifest, 'utf8'))
  for (const change of [
    { guides: ['../guide.md'] }, { entry: '/tmp/file.ts' }, { pluginId: 'somewhere-else' },
    { skills: ['missing.md'] }, { version: 'latest' }, { entry: undefined },
  ]) {
    writeFileSync(manifest, JSON.stringify({ ...valid, ...change }))
    expect(await host.reload()).toEqual({ rejected: [id] })
    expect(host.list()[0]).toBe(before)
  }
  const rootLink = join(base, 'link')
  symlinkSync(builtin, rootLink, 'dir')
  const other = new PluginHost()
  cleanups.push(() => other.close())
  await expect(other.start({ builtin: rootLink }, base)).rejects.toThrow('symlinks')
  expect(other.list()).toEqual([])
})

test('broken candidates retain active handlers, paths and metadata, and isolated execution cannot reach Node', async () => {
  const installed = temporary()
  const dir = fixture(installed, '1.0.0', 'good')
  const host = await hostWith(installed)
  const [before] = host.list()
  const index = join(dir, 'index.ts')
  const code = readFileSync(index, 'utf8')
  const path = join(installed, 'outside.ts')
  writeFileSync(path, 'export const marker = 1')
  for (const broken of [
    'export const invalid =',
    'throw new Error("candidate failed");\n' + code,
    'while (true) {}\n' + code,
    'import { marker } from "../outside.ts";\nif (marker) {}\n' + code,
    'import { readFileSync } from "node:fs";\nif (readFileSync) {}\n' + code,
    'export const commands = { "report.render": true }',
    code.replace('invoke: render', 'invoke: 1'),
    code.replace("roles: ['coordinator']", "roles: ['unknown']"),
  ]) {
    writeFileSync(index, broken)
    expect(await host.reload()).toEqual({ rejected: [id] })
    expect(host.list()[0]).toBe(before)
  }
  expect(await host.dispatch(command, { title: 'Still here' })).toMatchObject({ format: 'good' })

  writeFileSync(index, code.replace("'report.render': render", `'report.render': async (probe) => {
    if (probe === 'import') {
      const specifier = ['node', 'fs'].join(':')
      await import(specifier)
    }
    return {
      process: typeof process, fetch: typeof fetch,
      asyncResult: await Promise.resolve(true),
      evalDenied: (() => { try { Function('return 42')() } catch { return true } })(),
    }
  }`))
  const reloading = host.reload()
  const inFlight = host.dispatch(command, { title: 'Started before cutover' })
  expect(await reloading).toEqual({ rejected: [] })
  expect(await inFlight).toMatchObject({ format: 'good' })
  expect(await host.dispatch(command, null)).toEqual({
    process: 'undefined', fetch: 'undefined', asyncResult: true, evalDenied: true,
  })
  await expect(host.dispatch(command, 'import')).rejects.toThrow('Plugin execution rejected')
})

async function events(url: string, headers?: HeadersInit) {
  const response = await fetch(new URL('/api/events', url), { headers, signal: AbortSignal.timeout(10_000) })
  expect(response.status).toBe(200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  cleanups.push(() => reader.cancel().catch(() => {}))
  let buffer = ''
  return async () => {
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('SSE closed')
      buffer += chunk.value
    }
    const end = buffer.indexOf('\n\n')
    const event = buffer.slice(0, end)
    buffer = buffer.slice(end + 2)
    return event
  }
}

test('dev watch cuts over CLI, MCP, guide, skill and UI metadata together and signals local subscribers', async () => {
  const dev = temporary()
  const source = fixture(dev, '1.0.0', 'before')
  const stateDir = temporary()
  const daemon = await startDaemon({ stateDir, port: 0, pluginRoots: { dev } })
  cleanups.push(daemon.close)
  const url = 'http://127.0.0.1:' + daemon.port
  const invokeCli = async (...args: string[]) => (await exec(process.execPath, [cliEntry, 'plugin', ...args], {
    env: { BOTLING_STATE_DIR: stateDir }, timeout: 5_000,
  })).stdout
  const api = async () => (await fetch(url + '/api/plugins')).json()
  const input = { title: 'Preview' }
  const project = await fetch(url + '/api/bots', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"demo","name":"Demo"}',
  })
  expect(project.status).toBe(201)
  const { connection } = daemon.coordinatorMcp('demo')
  const client = new Client({ name: 'plugin fixture', version: '1' })
  cleanups.push(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(connection.url, {
    requestInit: { headers: { Authorization: 'Bearer ' + connection.token } },
  }))
  expect((await client.listTools()).tools.map(({ name }) => name)).toContain(command)
  expect(await client.callTool({ name: command, arguments: { unexpected: true } })).toMatchObject({ isError: true })
  const readEvent = await events(url)
  expect(await readEvent()).toContain('event: ready')
  await expect(invokeCli('run', 'deps-sample', command, '{}')).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining('HTTP 404'),
  })
  await expect(invokeCli('run', id, command, '{')).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining('HTTP 400'),
  })
  const installed = await api() as ReturnType<typeof daemon.plugins.list>
  const before = installed.find((manifest) => manifest.pluginId === id)!
  expect(installed.find((manifest) => manifest.pluginId === 'deps-sample')?.commands[0].id).toBe('deps.describe')
  expect(JSON.parse(await invokeCli('run', 'deps-sample', 'deps.describe', '"zod"'))).toEqual({
    tab: 'deps.inventory', dependencies: [{ name: 'zod', purpose: 'Manifest validation' }],
  })

  async function check(label: string) {
    const active = await api() as ReturnType<typeof daemon.plugins.list>
    const manifest = active.find((entry) => entry.pluginId === id)!
    expect(manifest.ui.chatCards[0].title).toBe(label)
    expect(JSON.parse(await invokeCli('list'))).toEqual(active)
    const result = { card: 'report.preview', title: input.title, format: label, body: '# Preview' }
    expect(JSON.parse(await invokeCli('run', id, command, JSON.stringify(input)))).toEqual(result)
    expect(await client.callTool({ name: command, arguments: input })).toMatchObject({
      content: [{ text: JSON.stringify(result) }],
    })
    expect(await invokeCli('guide', id, 'guide.md')).toBe(label + ' guide\n')
    expect(await invokeCli('skill', id)).toBe(label + ' skill\n')
    return manifest
  }

  expect((await check('before')).revision).toBe(before.revision)
  const next = fixture(temporary(), '2.0.0', 'after')
  renameSync(source, join(temporary(), 'previous'))
  renameSync(next, source)
  expect(await readEvent()).toContain('event: plugins')
  const after = await check('after')
  expect(after.revision).not.toBe(before.revision)
  expect(readFileSync(before.guides![0].file, 'utf8')).toBe('before guide\n')

  const skillReplacement = temporary()
  writeFileSync(join(skillReplacement, 'SKILL.md'), 'updated skill only\n')
  renameSync(join(source, 'skills/report'), join(temporary(), 'previous-skill'))
  renameSync(skillReplacement, join(source, 'skills/report'))
  expect(await readEvent()).toContain('event: plugins')
  expect(await invokeCli('skill', id)).toBe('updated skill only\n')
  const current = (await api() as ReturnType<typeof daemon.plugins.list>).find((plugin) => plugin.pluginId === id)!
  expect(current.version).toBe(after.version)
  expect(current.revision).not.toBe(after.revision)

  writeFileSync(join(source, 'index.ts'), 'export const invalid =')
  await expect(invokeCli('reload')).rejects.toMatchObject({ code: 1, stdout: '{"rejected":["report-sample"]}\n' })
  expect(await invokeCli('skill', id)).toBe('updated skill only\n')
  expect((await api() as ReturnType<typeof daemon.plugins.list>).find((plugin) =>
    plugin.pluginId === id)?.revision).toBe(current.revision)
}, 12_000)

test('Access users cannot list, invoke, reload, or subscribe to plugin changes', async () => {
  const stateDir = temporary()
  const daemon = await startDaemon({
    stateDir, port: 0,
    access: async (token) => token === 'reader' ? {
      kind: 'remote', actor: 'reader', expiresAt: Date.now() + 30_000,
      grant: { subject: 'reader', projectIds: ['demo'], permissions: ['reply', 'approve'] },
    } : undefined,
  })
  cleanups.push(daemon.close)
  const url = 'http://127.0.0.1:' + daemon.port
  const headers = { 'cf-access-jwt-assertion': 'reader', 'content-type': 'application/json' }
  expect((await fetch(url + '/api/plugins')).status).toBe(401)
  expect((await fetch(url + '/api/plugins', { headers })).status).toBe(403)
  for (const action of ['reload', id + '/commands/' + command]) {
    expect((await fetch(url + '/api/plugins/' + action, { method: 'POST', headers, body: '{}' })).status).toBe(403)
  }
  const readEvent = await events(url, headers)
  expect(await readEvent()).toContain('event: ready')
  const root = join(stateDir, 'plugins')
  mkdirSync(root)
  fixture(root, '2.0.0', 'changed')
  const local = async (...args: string[]) => (await exec(process.execPath, [cliEntry, 'plugin', ...args], {
    env: { BOTLING_STATE_DIR: stateDir }, timeout: 5_000,
  })).stdout
  expect(JSON.parse(await local('reload'))).toEqual({ rejected: [] })
  expect(JSON.parse(await local('run', id, command, '{"title":"Allowed"}'))).toMatchObject({ format: 'changed' })

  const { request } = await import('node:http')
  await new Promise<void>((resolve, reject) => {
    const req = request({
      socketPath: daemon.socketPath, path: '/api/bots', method: 'POST',
      headers: { host: 'localhost', 'content-type': 'application/json' },
    }, (response) => {
      response.resume()
      response.once('end', () => response.statusCode === 201 ? resolve() : reject(new Error('Project creation failed')))
    })
    req.on('error', reject)
    req.end('{"id":"demo","name":"Demo"}')
  })
  expect(await readEvent()).toContain('event: changed')
})
