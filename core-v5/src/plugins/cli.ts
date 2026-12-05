import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import type { PluginHost } from './host.ts'

type ActivePlugin = ReturnType<PluginHost['list']>[number]

function call(socketPath: string, path: string, payload?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, method: payload === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
    }, (response) => {
      response.setEncoding('utf8')
      let json = ''
      response.on('data', (data: string) => { json += data })
      response.on('error', reject)
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error('Plugin request failed (HTTP ' + response.statusCode + ')'))
          return
        }
        try {
          resolve(JSON.parse(json))
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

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
