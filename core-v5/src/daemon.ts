import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from './db/init.ts'
import type { EngineAdapter } from './engines/adapter.ts'
import { MockEngineAdapter } from './engines/mock.ts'
import { createApp } from './http/app.ts'
import { Changes } from './http/events.ts'
import { checkPrivateDirectory, closeListener, listen } from './http/listen.ts'
import { accessConfig, cloudflareAccess, type AccessVerifier } from './http/remote/access.ts'
import { PluginHost } from './plugins/host.ts'
import { WorkerManager } from './workers/manager.ts'

type Options = { stateDir: string; port: number; engine?: EngineAdapter; access?: AccessVerifier }

export async function startDaemon({ stateDir, port, engine = new MockEngineAdapter(), access }: Options) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  checkPrivateDirectory(stateDir)
  const socketPath = join(stateDir, 'botling.sock')
  const database = openDatabase(join(stateDir, 'core.sqlite'))
  const changes = new Changes()
  const workers = new WorkerManager(database.db, engine, changes.publish)
  const plugins = new PluginHost()
  const app = createApp(database.db, workers, changes, access)
  const servers: Awaited<ReturnType<typeof listen>>[] = []
  let closed: Promise<void> | undefined
  function close() {
    return closed ??= (async () => {
      try {
        const results = await Promise.allSettled([...servers.map(closeListener), workers.close()])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        database.close()
      }
    })()
  }
  try {
    servers.push(await listen(app, { path: socketPath }))
    const http = await listen(app, { port })
    servers.push(http)
    workers.recover()
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Loopback listener unavailable')
    return { socketPath, port: address.port, plugins, close }
  } catch (error) {
    await close()
    throw error
  }
}

if (import.meta.main) {
  try {
    process.umask(0o077)
    const rawAccess = process.env.BOTLING_ACCESS_JSON
    const access = rawAccess === undefined ? undefined : cloudflareAccess(accessConfig.parse(JSON.parse(rawAccess)))
    const stateDir = process.env.BOTLING_STATE_DIR ?? join(homedir(), '.botling-core-v5')
    const port = Number(process.env.BOTLING_PORT ?? '4177')
    const daemon = await startDaemon({ stateDir, port, access })
    console.log(`Botling core listening on 127.0.0.1:${daemon.port}`)
    const close = () => { void daemon.close().catch(() => { process.exitCode = 1 }) }
    process.once('SIGTERM', close)
    process.once('SIGINT', close)
  } catch {
    console.error('Botling core failed to start. Check the state directory, port and Access configuration.')
    process.exitCode = 1
  }
}
