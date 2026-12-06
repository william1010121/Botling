import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Loader } from 'esbuild'
import { z } from 'zod'
import { EffectDenied } from '../host/errors.ts'
import type { Tool, ToolContext } from '../mcp/tools.ts'
import { hookEvent, pluginId, type HookEvent } from './manifest.ts'
import type { Snapshot } from './resolve.ts'

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url))
const loaders = new Map<string, Loader>([['.ts', 'ts'], ['.js', 'js'], ['.mjs', 'js'], ['.json', 'json']])
const descriptor = z.strictObject({
  hooks: z.array(z.tuple([hookEvent, z.literal(true)])).max(3),
  commands: z.array(z.tuple([pluginId, z.literal(true)])).max(128),
  tools: z.array(z.tuple([pluginId, z.strictObject({
    description: z.string().min(1).max(1024),
    roles: z.array(z.enum(['coordinator', 'worker'])).min(1).max(2),
    inputSchema: z.looseObject({ type: z.literal('object') }),
    callable: z.literal(true),
  })])).max(128),
})

export type FrameScope = Readonly<{
  projectId: string; requestId?: string; instance?: string; data?: unknown
}>
type Request = { kind: 'describe' } | { kind: 'command'; id: string; input: unknown; scope?: FrameScope } |
  { kind: 'tool'; id: string; input: unknown; context: ToolContext } |
  { kind: 'hook'; id: HookEvent; input: unknown; effects?: readonly unknown[] }

function run(bundle: string, request: Request): Promise<unknown> {
  const payload = JSON.stringify({ bundle, request })
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--permission', '--allow-fs-read=' + runner, runner],
      { env: {}, timeout: request.kind === 'hook' ? 1_500 : 4_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 },
      (error, stdout) => {
        try {
          if (error) throw error
          resolve(JSON.parse(stdout).value)
        } catch {
          reject(new Error('Plugin execution rejected'))
        }
      })
    child.stdin?.on('error', () => { child.kill('SIGKILL') })
    child.stdin?.end(payload)
  })
}

export async function buildCandidate(entry: string, files: Snapshot['files'], live: () => boolean) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, logLevel: 'silent', tsconfigRaw: {},
    format: 'iife', globalName: 'botlingPlugin', platform: 'neutral', target: 'es2024',
    plugins: [{
      name: 'plugin-snapshot',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, importer, kind }) => {
          if (kind === 'entry-point') return { path, namespace: 'snapshot' }
          if (!path.startsWith('./') && !path.startsWith('../')) {
            return { errors: [{ text: 'Plugin imports must use relative paths' }] }
          }
          const base = posix.join(posix.dirname(importer), path)
          const mapped = base.replace(/\.m?js$/, '.ts')
          const target = [base, mapped, base + '.ts', base + '.js', base + '/index.ts']
            .find((file) => files.has(file))
          return target ? { path: target, namespace: 'snapshot' } :
            { errors: [{ text: 'Plugin import is missing from its snapshot' }] }
        })
        builder.onLoad({ filter: /.*/, namespace: 'snapshot' }, ({ path }) => {
          const loader = loaders.get(posix.extname(path))
          const contents = files.get(path)
          return loader && contents ? { contents, loader } : { errors: [{ text: 'Unsupported plugin module' }] }
        })
      },
    }],
  })
  const bundle = result.outputFiles[0].text
  if (Buffer.byteLength(bundle) > 4 * 1024 * 1024) throw new Error('Plugin bundle exceeds its size limit')
  if (!live()) throw new EffectDenied()
  const exported = descriptor.parse(await run(bundle, { kind: 'describe' }))
  const commands = new Map(exported.commands.map(([id]) => [id, (input: unknown, scope?: FrameScope) =>
    run(bundle, { kind: 'command', id, input, scope })]))
  const tools = new Map<string, Tool>(exported.tools.map(([id, tool]) => [id, {
    ...tool, invoke: (input, context) => run(bundle, { kind: 'tool', id, input, context }),
  }]))
  const hooks = new Map(exported.hooks.map(([id]) => [id, (input: unknown, effects?: readonly unknown[]) =>
    run(bundle, { kind: 'hook', id, input, effects })]))
  return { commands, tools, hooks }
}

export function watchDev(path: string, reload: () => void, onFailure: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let watchers: FSWatcher[] = []
  let topologyChanged = false

  function change(event: string) {
    topologyChanged ||= event === 'rename'
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (topologyChanged) {
        topologyChanged = false
        try {
          refresh()
        } catch {
          onFailure()
        }
      }
      reload()
    }, 100)
  }

  function refresh() {
    // Watch each directory directly because recursive fs.watch may miss a directory replacement on Linux.
    const next: FSWatcher[] = []
    const directories = [{ path, depth: 0 }]
    try {
      for (const dir of directories) {
        if (!lstatSync(dir.path).isDirectory()) continue
        const watcher = watch(dir.path, change)
        watcher.on('error', onFailure)
        next.push(watcher)
        if (dir.depth >= 33) continue
        for (const entry of readdirSync(dir.path, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (directories.length >= 1024) throw new Error('Dev plugin directory tree is too large')
          directories.push({ path: join(dir.path, entry.name), depth: dir.depth + 1 })
        }
      }
    } catch (error) {
      for (const watcher of next) watcher.close()
      throw error
    }
    for (const watcher of watchers) watcher.close()
    watchers = next
  }

  refresh()
  return () => {
    clearTimeout(timer)
    for (const watcher of watchers) watcher.close()
  }
}
