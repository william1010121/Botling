import { readFileSync } from 'node:fs'
import { callSocket } from '../http/socket-client.ts'
import type { PluginHost } from './host.ts'

type ActivePlugin = ReturnType<PluginHost['list']>[number]

const call = (socketPath: string, path: string, payload?: string) => callSocket(socketPath, path, payload,
  'Plugin request')

export async function pluginCli(socketPath: string, args: string[]) {
  const [action, id, name, input] = args
  const base = '/api/plugins'
  if (action === 'reload' && args.length === 1) {
    const result = await call(socketPath, base + '/reload', '{}') as { rejected: string[] }
    if (result.rejected.length) process.exitCode = 1
    return JSON.stringify(result)
  }
  if (action === 'run' && id && name && args.length <= 4) {
    const path = base + '/' + encodeURIComponent(id) + '/commands/' + encodeURIComponent(name)
    return JSON.stringify(await call(socketPath, path, input ?? 'null'))
  }
  if (action === 'list' && args.length === 1) return JSON.stringify(await call(socketPath, base))
  if ((action === 'guide' || action === 'skill') && id && args.length <= 3) {
    const active = (await call(socketPath, base) as ActivePlugin[]).find((plugin) => plugin.pluginId === id)
    const assets = action === 'guide' ? active?.guides : active?.skills
    const asset = name ? assets?.find(({ path }) => path === name) : assets?.[0]
    if (!asset) throw new Error('Plugin asset unavailable')
    return readFileSync(asset.file, 'utf8')
  }
  throw new Error('Use plugin list | reload | run <id> <command> [json] | guide|skill <id> [path]')
}
