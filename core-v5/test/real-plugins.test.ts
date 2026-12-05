import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, expect, test } from 'vitest'
import { startDaemon } from '../src/daemon.ts'

const exec = promisify(execFile)
const daemonEntry = fileURLToPath(new URL('../src/daemon.ts', import.meta.url))
const reportSource = fileURLToPath(new URL('../plugins/report', import.meta.url))
const cleanup: (() => unknown | Promise<unknown>)[] = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function temporary() {
  const path = mkdtempSync(join(tmpdir(), 'real-plugins-'))
  cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

type ActivePlugins = ReturnType<Awaited<ReturnType<typeof startDaemon>>['plugins']['list']>

async function start(dev?: string) {
  const stateDir = temporary()
  const daemon = await startDaemon({ stateDir, port: 0, pluginRoots: dev ? { dev } : undefined })
  cleanup.push(daemon.close)
  const url = 'http://127.0.0.1:' + daemon.port
  const env = { BOTLING_STATE_DIR: stateDir }
  const cli = async (...args: string[]) =>
    (await exec(process.execPath, [daemonEntry, 'plugin', ...args], { env, timeout: 5000 })).stdout
  async function api(): Promise<ActivePlugins> {
    const response = await fetch(url + '/api/plugins')
    expect(response.status).toBe(200)
    return response.json()
  }
  const project = await fetch(url + '/api/bots', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"demo","name":"Demo"}',
  })
  expect(project.status).toBe(201)
  const { connection } = daemon.coordinatorMcp('demo')
  const client = new Client({ name: 'real-plugins', version: '1' })
  cleanup.push(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(connection.url, {
    requestInit: { headers: { Authorization: 'Bearer ' + connection.token } },
  }))
  async function tool(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args })
    expect(result.isError).toBeFalsy()
    const content = result.content as { type: string; text: string }[]
    expect(content).toEqual([{ type: 'text', text: expect.any(String) }])
    return JSON.parse(content[0].text)
  }
  return { api, cli, tool, client, env }
}

const report = {
  title: '<Latency & throughput>',
  bodyHtml: '<main class="rp"><header class="rp-head"><h1>Measurements</h1></header>' +
    '<table><caption>Median latency</caption><tr><td>12 ms</td></tr></table>' +
    '<figure class="fg" data-zoom="" tabindex="0"><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg></figure>' +
    '<p id="anchor">Literal {{TITLE}} and /*KATEX_CSS*/.</p><a href="#anchor">See results</a>' +
    '<img alt="Sample" src="data:image/png;base64,' +
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1sAAAAASUVORK5CYII="></main>',
}

test('daemon serves a real package graph and standalone report via the CLI and MCP', async () => {
  const { api, cli, tool, client, env } = await start()
  expect(await api()).toEqual(expect.arrayContaining([
    expect.objectContaining({ pluginId: 'deps', ui: expect.objectContaining({
      tabs: [{ id: 'deps.graph', title: 'Dependencies' }],
    }) }),
    expect.objectContaining({ pluginId: 'report' }),
  ]))
  expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(expect.arrayContaining([
    'deps.graph', 'report.build',
  ]))

  const manifests = [
    JSON.parse('{"name":"project","version":"1.0.0","dependencies":{"@local/data":"workspace:*",' +
      '"constructor":"^1","render":"^2"},"optionalDependencies":{"render":"^3"},' +
      '"botling":{"kernel":1,"requires":{"services":["__proto__","feed","missing"]},"uses":{"services":["export","feed"]}}}'),
    { name: '@local/data', version: '2.1.0', devDependencies: { test: '^1' }, peerDependencies: { ui: '*' },
      ccb: { kernel: 1, provides: { services: ['__proto__', 'feed'] } } },
    { name: 'exporter', botling: { kernel: 1, provides: { services: ['export'] } } },
  ]
  const graph = JSON.parse(await cli('run', 'deps', 'deps.graph', JSON.stringify({ manifests })))
  expect(graph.nodes).toEqual(expect.arrayContaining([
    { id: '@local/data', version: '2.1.0', included: true },
    { id: 'constructor', version: null, included: false },
  ]))
  expect(graph.edges).toEqual(expect.arrayContaining([
    { from: 'project', to: '@local/data', kind: 'dependencies', specifier: 'workspace:*' },
    { from: 'project', to: 'render', kind: 'optionalDependencies', specifier: '^3' },
    { from: '@local/data', to: 'test', kind: 'devDependencies', specifier: '^1' },
    { from: '@local/data', to: 'ui', kind: 'peerDependencies', specifier: '*' },
    { from: 'project', to: '@local/data', kind: 'requires', service: 'feed' },
    { from: 'project', to: '@local/data', kind: 'requires', service: '__proto__' },
    { from: 'project', to: 'exporter', kind: 'uses', service: 'export' },
  ]))
  expect(graph.edges.filter(({ to }: { to: string }) => to === 'render')).toHaveLength(1)
  expect(graph.edges.filter(({ service }: { service?: string }) => service === 'feed')).toHaveLength(1)
  expect(graph.missing).toEqual([{ from: 'project', service: 'missing' }])
  expect(await tool('deps.graph', { manifests })).toEqual(graph)
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const real = await tool('deps.graph', { manifests: [pkg] })
  expect(real.edges).toContainEqual({
    from: pkg.name, to: 'esbuild', kind: 'dependencies', specifier: pkg.dependencies.esbuild,
  })
  await expect(cli('run', 'deps', 'deps.graph', '{"manifests":[{"name":"invalid","dependencies":[]}]}'))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('HTTP 422') })

  const result = await tool('report.build', report)
  expect(result).toMatchObject({ ok: true, title: report.title, warnings: [] })
  const dir = temporary()
  const bodyFile = join(dir, 'body.html')
  const outputFile = join(dir, 'report.html')
  writeFileSync(bodyFile, report.bodyHtml)
  await exec('/bin/sh', ['-c', 'exec "$1" "$2" "$3" "$4" > "$5"', 'report',
    process.execPath, join(reportSource, 'cli.mjs'), report.title, bodyFile, outputFile], { env, timeout: 5000 })
  const html = readFileSync(outputFile, 'utf8')
  expect(html).toBe(result.html)
  expect(html).toMatch(/^<!doctype html>/)
  expect(html).toContain('<title>&lt;Latency &amp; throughput&gt;</title>')
  expect(html).toContain('@media (prefers-color-scheme:dark)')
  expect(html).toContain(report.bodyHtml)
  expect(html).toContain('aria-modal')
  expect(html).toContain('id="report-controls"')
  expect(html).not.toContain('<!--LIGHTBOX_SCRIPT-->')

  expect(await tool('report.build', { title: 'Warnings', bodyHtml: '<p>Summary</p>' })).toMatchObject({
    ok: true, warnings: [expect.stringContaining('<main'), expect.stringContaining('<h1>')],
  })
  for (const bodyHtml of [
    '<script>alert(1)</script>', '<img src=https://example.test/figure.png>',
    '<img src="local.png">', '<span onclick="anything()">unsafe</span>',
    '<img/src=https://example.test/a.png>', '<a/href="https://example.test/">x</a>',
    '<p/style="color:red">x</p>', '<img srcset="sample.png 1x">', '<iframe></iframe>',
  ]) {
    const rejected = { title: 'Refused', bodyHtml }
    const rejection = await tool('report.build', rejected)
    expect(rejection, bodyHtml).toMatchObject({ ok: false, errors: [expect.any(String)] })
    expect(rejection).not.toHaveProperty('html')
    expect(JSON.parse(await cli('run', 'report', 'report.build', JSON.stringify(rejected)))).toEqual(rejection)
  }
  const longTitle = { ...report, title: 'x'.repeat(121) }
  expect(await client.callTool({ name: 'report.build', arguments: longTitle })).toMatchObject({ isError: true })
  await expect(cli('run', 'report', 'report.build', JSON.stringify(longTitle)))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('HTTP 422') })
}, 12_000)

test('dev watch activates the shell, guide and skill together and retains that revision on invalid shell', async () => {
  const dev = temporary()
  const path = join(dev, 'report')
  cpSync(reportSource, path, { recursive: true })
  const { api, cli, tool } = await start(dev)
  async function active() {
    const snapshot = (await api()).find(({ pluginId }) => pluginId === 'report')
    expect(snapshot).toBeDefined()
    return snapshot!
  }
  const before = await active()
  const initial = await tool('report.build', report)
  const guide = readFileSync(join(path, 'guide.md'), 'utf8')
  const skill = readFileSync(join(path, 'skills/report/SKILL.md'), 'utf8')
  expect(await cli('guide', 'report')).toBe(guide)
  expect(await cli('skill', 'report')).toBe(skill)
  const update = join(temporary(), 'report')
  cpSync(path, update, { recursive: true })
  const shell = join(update, 'shell.html.ts')
  writeFileSync(shell, readFileSync(shell, 'utf8').replace('<meta charset="utf-8">', '<meta charset="UTF-8">'))
  writeFileSync(join(update, 'guide.md'), guide + '\nGuide revision marker.\n')
  writeFileSync(join(update, 'skills/report/SKILL.md'), skill + '\nSkill revision marker.\n')
  renameSync(path, join(temporary(), 'previous'))
  renameSync(update, path)

  await expect.poll(async () => (await active()).revision, { timeout: 5000 }).not.toBe(before.revision)
  const updated = await active()
  expect(updated.version).toBe(before.version)
  const result = { ...initial, html: initial.html.replace('<meta charset="utf-8">', '<meta charset="UTF-8">') }
  expect(result.html).not.toBe(initial.html)

  async function expectUpdated() {
    expect(await active()).toEqual(updated)
    expect(JSON.parse(await cli('list'))).toContainEqual(updated)
    expect(await tool('report.build', report)).toEqual(result)
    expect(JSON.parse(await cli('run', 'report', 'report.build', JSON.stringify(report)))).toEqual(result)
    expect(await cli('guide', 'report')).toBe(guide + '\nGuide revision marker.\n')
    expect(await cli('skill', 'report')).toBe(skill + '\nSkill revision marker.\n')
    expect(readFileSync(updated.guides![0].file, 'utf8')).toBe(guide + '\nGuide revision marker.\n')
  }
  await expectUpdated()
  expect(readFileSync(before.guides![0].file, 'utf8')).toBe(guide)

  writeFileSync(join(path, 'guide.md'), 'This guide belongs to a rejected shell.\n')
  const activeShell = join(path, 'shell.html.ts')
  writeFileSync(activeShell, readFileSync(activeShell, 'utf8').replace('{{BODY}}', 'Missing slot'))
  await expect(cli('reload')).rejects.toMatchObject({ code: 1, stdout: '{"rejected":["report"]}\n' })
  await expectUpdated()
}, 15_000)
