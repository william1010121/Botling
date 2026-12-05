import { getRequestListener } from '@hono/node-server'
import { once } from 'node:events'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'

export function checkPrivateDirectory(path: string) {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('State directory must be private and owned by the daemon user')
  }
}

export function socketInUse() {
  return Object.assign(new Error('State socket is already in use'), { code: 'EADDRINUSE' })
}

export async function prepareSocket(path: string) {
  const directory = dirname(path)
  checkPrivateDirectory(directory)
  const existing = lstatSync(path, { throwIfNoEntry: false })
  let stale: typeof existing
  if (existing) {
    if (!existing.isSocket()) throw new Error('State socket path is occupied by a non-socket file')
    if (existing.uid !== process.getuid?.() || (existing.mode & 0o077) !== 0) {
      throw new Error('State socket must be private and owned by the daemon user')
    }
    const probe = createConnection(path)
    try {
      await once(probe, 'connect')
      throw socketInUse()
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error)) throw error
      if (error.code === 'ECONNREFUSED') stale = existing
      else if (error.code !== 'ENOENT') throw error
    } finally {
      probe.destroy()
    }
  }

  return () => {
    checkPrivateDirectory(directory)
    const current = lstatSync(path, { throwIfNoEntry: false })
    if (!current) return
    if (!stale || !current.isSocket() || current.dev !== stale.dev || current.ino !== stale.ino ||
      current.ctimeMs !== stale.ctimeMs) throw socketInUse()
    unlinkSync(path)
  }
}

type RequestHandler = (request: Request, env: { transport: 'socket' | 'loopback' }) => Response | Promise<Response>

export async function listen(handle: RequestHandler, address: { port: number } | { path: string }) {
  const transport = 'path' in address ? 'socket' : 'loopback'
  const server = createServer(getRequestListener(
    (request) => handle(request, { transport }),
    { overrideGlobalObjects: false },
  ))
  const ready = once(server, 'listening')
  server.listen('path' in address ? address : { ...address, host: '127.0.0.1' })
  await ready
  if ('path' in address) {
    try { chmodSync(address.path, 0o600) }
    catch (error) { await closeListener(server); throw error }
  }
  return server
}

export function closeListener(server: Awaited<ReturnType<typeof listen>>) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}
