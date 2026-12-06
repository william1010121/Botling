import { build } from 'esbuild'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { EffectDenied } from '../src/host/errors.ts'
import { buildCandidate } from '../src/plugins/dev.ts'
import { PluginHost } from '../src/plugins/host.ts'

vi.mock('esbuild', { spy: true })

const buildCalls = vi.mocked(build)
const pluginId = 'fixture'
const command = 'fixture.echo'
const sourceLimit = 4 * 1024 * 1024
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  buildCalls.mockClear()
})

function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-probes-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createHost() {
  const stateDir = temporary()
  const host = new PluginHost()
  cleanups.push(() => host.close())
  return { host, stateDir }
}

function diskPlugin(root: string, name = pluginId, withEntry = false) {
  const dir = join(root, name)
  const entry = withEntry ? 'index.js' : undefined
  const manifest = JSON.stringify({ pluginId, version: '1.0.0', entry })
  mkdirSync(dir)
  writeFileSync(join(dir, 'manifest.json'), manifest)
  if (entry) writeFileSync(join(dir, entry), 'export const commands = {}')
  return { dir, manifestBytes: Buffer.byteLength(manifest) }
}

function loadEmbedded(host: PluginHost) {
  return host.load({ pluginId, revision: '2.0.0' }, new Map())
}

test('rejects a manifest-only plugin under an alias directory', async () => {
  const root = temporary()
  const alias = 'fixture-alias'
  diskPlugin(root, alias)
  const { host, stateDir } = createHost()

  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [alias] })
  expect(host.list()).toEqual([])
})

test('rejects a disk plugin with an embedded ID before building its entry', async () => {
  const root = temporary()
  diskPlugin(root, pluginId, true)
  const { host, stateDir } = createHost()
  const embedded = loadEmbedded(host)

  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [pluginId] })
  expect(host.list()).toEqual([embedded])
  expect(buildCalls).not.toHaveBeenCalled()
})

test('preserves an embedded revision registered during a disk plugin build', async () => {
  const root = temporary()
  diskPlugin(root, pluginId, true)
  const { host, stateDir } = createHost()
  const actual = await vi.importActual<typeof import('esbuild')>('esbuild')
  const building = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  buildCalls.mockImplementationOnce(async (options) => {
    building.resolve()
    await resume.promise
    return actual.build(options)
  })

  const starting = host.start({ builtin: root }, stateDir)
  try {
    await Promise.race([building.promise, starting.then(() => { throw new Error('Build was never started') })])
    const embedded = loadEmbedded(host)
    resume.resolve()
    expect(await starting).toEqual({ rejected: [pluginId] })
    expect(host.list()).toEqual([embedded])
  } finally {
    resume.resolve()
  }
})

test('rejects an embedded load with a discovered ID', async () => {
  const root = temporary()
  diskPlugin(root)
  const { host, stateDir } = createHost()

  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [] })
  const discovered = host.list()
  expect(discovered).toHaveLength(1)
  expect(() => loadEmbedded(host)).toThrow('discovery')
  expect(host.list()).toEqual(discovered)
})

test.each([
  ['directory depth', (dir: string) => {
    const deepest = join(dir, ...Array<string>(32).fill('d'))
    mkdirSync(deepest, { recursive: true })
    return () => mkdirSync(join(deepest, 'd'))
  }],
  ['entry count', (dir: string) => {
    // The manifest is one of the 1024 entries.
    for (let index = 0; index < 1023; index++) writeFileSync(join(dir, 'empty-' + index), '')
    return () => writeFileSync(join(dir, 'overflow'), '')
  }],
  ['source bytes', (dir: string, manifestBytes: number) => {
    const source = join(dir, 'data.txt')
    writeFileSync(source, Buffer.alloc(sourceLimit - manifestBytes))
    return () => appendFileSync(source, 'x')
  }],
] as const)('accepts the %s limit and rejects one unit more', async (_name, atLimit) => {
  const root = temporary()
  const { dir, manifestBytes } = diskPlugin(root)
  const exceed = atLimit(dir, manifestBytes)
  const { host, stateDir } = createHost()
  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [] })
  const accepted = host.list()
  expect(accepted).toHaveLength(1)

  exceed()
  expect(await host.reload()).toEqual({ rejected: [pluginId] })
  expect(host.list()).toEqual(accepted)
})

test('accepts 512 KiB of runner stdout and rejects one byte more', async () => {
  const root = temporary()
  const { dir } = diskPlugin(root)
  const manifest = { pluginId, version: '1.0.0', entry: 'index.js', commands: [{ id: command }] }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'index.js'), 'export const commands = { "fixture.echo": (length) => "x".repeat(length) }')
  const { host, stateDir } = createHost()
  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [] })

  const length = 512 * 1024 - Buffer.byteLength(JSON.stringify({ value: '' }))
  expect(await host.dispatch(command, length)).toBe('x'.repeat(length))
  await expect(host.dispatch(command, length + 1)).rejects.toThrow('Plugin execution rejected')
})

test('accepts a 4 MiB bundle and rejects one byte more', async () => {
  const entry = 'index.js'
  const files = (length: number) => new Map([[entry, Buffer.from('export const padding = "' + 'x'.repeat(length) + '"')]])
  await buildCandidate(entry, files(1), () => true)
  // Measure the compiler's wrapper with the same source shape, so its formatting can vary.
  const measureBundle = async () => {
    const call = buildCalls.mock.results.at(-1)
    if (call?.type !== 'return') throw new Error('Expected esbuild to return a bundle')
    const [output] = (await call.value).outputFiles ?? []
    if (!output) throw new Error('Expected esbuild output')
    return Buffer.byteLength(output.text)
  }
  const length = sourceLimit - (await measureBundle() - 1)

  await buildCandidate(entry, files(length), () => true)
  expect(await measureBundle()).toBe(sourceLimit)
  await expect(buildCandidate(entry, files(length + 1), () => true)).rejects.toThrow('Plugin bundle exceeds its size limit')
  expect(await measureBundle()).toBe(sourceLimit + 1)
})

test('refuses to run a compiled plugin descriptor after reload authority expires', async () => {
  let live = true
  const actual = await vi.importActual<typeof import('esbuild')>('esbuild')
  buildCalls.mockImplementationOnce(async (options) => {
    const output = await actual.build(options)
    live = false
    return output
  })
  const entry = 'index.js'
  const files = new Map([[entry, Buffer.from('export const commands = {}')]])
  await expect(buildCandidate(entry, files, () => live)).rejects.toBeInstanceOf(EffectDenied)
})

test('preserves the active revision of a removed plugin when reload starts without authority', async () => {
  const installed = temporary()
  const { dir } = diskPlugin(installed)
  const { host, stateDir } = createHost()
  expect(await host.start({ installed }, stateDir)).toEqual({ rejected: [] })
  const active = host.list()
  expect(active).toHaveLength(1)

  rmSync(dir, { recursive: true, force: true })
  await expect(host.reload(() => false)).rejects.toBeInstanceOf(EffectDenied)
  expect(host.list()).toEqual(active)
})

test('preserves a later candidate’s active revision when reload authority expires between candidates', async () => {
  const installed = temporary()
  const { dir } = diskPlugin(installed)
  const manifest = join(dir, 'manifest.json')
  const { host, stateDir } = createHost()
  expect(await host.start({ installed }, stateDir)).toEqual({ rejected: [] })
  writeFileSync(manifest, JSON.stringify({ pluginId, version: '1.0.1' }))
  expect(await host.reload()).toEqual({ rejected: [] })
  const [active] = host.list()
  expect(active).toMatchObject({ pluginId, version: '1.0.1' })

  writeFileSync(manifest, JSON.stringify({ pluginId, version: '1.0.0' }))
  const earlierId = 'earlier'
  const earlier = join(installed, earlierId)
  mkdirSync(earlier)
  writeFileSync(join(earlier, 'manifest.json'), JSON.stringify({ pluginId: earlierId, version: '1.0.0' }))

  // The earlier candidate commits first. The fixture would switch back to a cached revision.
  const live = () => !host.list().some((plugin) => plugin.pluginId === earlierId)
  await expect(host.reload(live)).rejects.toBeInstanceOf(EffectDenied)
  expect(host.list()).toEqual([active, expect.objectContaining({ pluginId: earlierId })])
})

test('rejects the reload and leaves the plugin inactive if authority expires after describing it', async () => {
  const installed = temporary()
  const { host, stateDir } = createHost()
  expect(await host.start({ installed }, stateDir)).toEqual({ rejected: [] })
  diskPlugin(installed, pluginId, true)

  // Allow reload entry, candidate selection and descriptor launch. Deny registration after describe returns.
  let checks = 0
  await expect(host.reload(() => ++checks <= 3)).rejects.toBeInstanceOf(EffectDenied)
  expect(host.list()).toEqual([])
})

test('rejects 1025 watch directories including the dev root', async () => {
  const root = temporary()
  for (let index = 0; index < 1024; index++) mkdirSync(join(root, 'child-' + index))
  const { host, stateDir } = createHost()

  await expect(host.start({ dev: root }, stateDir)).rejects.toThrow('Dev plugin directory tree is too large')
  expect(host.list()).toEqual([])
})

test('private offline bytes have an independent bounded budget and cannot become frame assets', async () => {
  const root = temporary()
  const { dir } = diskPlugin(root, pluginId, true)
  const assets = join(dir, 'assets')
  mkdirSync(assets)
  const blob = join(assets, 'runtime.br')
  writeFileSync(blob, Buffer.alloc(8 * 1024 * 1024))
  const { host, stateDir } = createHost()
  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [] })
  const active = host.list()[0]
  expect(host.asset(pluginId, active.revision, 'assets/runtime.br')).toBeUndefined()
  appendFileSync(blob, 'x')
  expect(await host.reload()).toEqual({ rejected: [pluginId] })
  expect(host.list()).toEqual([active])
})

test('slash declarations reject unknown command targets and duplicate names', async () => {
  const root = temporary()
  const { dir } = diskPlugin(root, pluginId, true)
  writeFileSync(join(dir, 'index.js'), 'export const commands = { "fixture.echo": (value) => value }')
  function writeSlash(command: string, names: string[]) {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
      pluginId, version: '1.0.0', entry: 'index.js', commands: [{ id: 'fixture.echo' }],
      slash: names.map((name) => ({ command, name, about: 'Echo' })),
    }))
  }
  writeSlash('fixture.echo', ['echo'])
  const { host, stateDir } = createHost()
  expect(await host.start({ builtin: root }, stateDir)).toEqual({ rejected: [] })
  const active = host.list()[0]
  expect(active.slash).toEqual([{ command: 'fixture.echo', name: 'echo', about: 'Echo' }])
  for (const [command, names] of [['fixture.missing', ['echo']], ['fixture.echo', ['echo', 'echo']]] as const) {
    writeSlash(command, [...names])
    expect(await host.reload()).toEqual({ rejected: [pluginId] })
    expect(host.list()).toEqual([active])
  }
})
