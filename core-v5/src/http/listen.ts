import { getRequestListener } from '@hono/node-server'
import { once } from 'node:events'
import { lstatSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import type { createApp } from './app.ts'

export function checkPrivateDirectory(path: string) {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('State directory must be private and owned by the daemon user')
  }
}

export async function listen(app: ReturnType<typeof createApp>, address: { port: number } | { path: string }) {
  const transport = 'path' in address ? 'socket' : 'loopback'
  if ('path' in address) checkPrivateDirectory(dirname(address.path))
  const server = createServer(getRequestListener(
    (request) => app.fetch(request, { transport }),
    { overrideGlobalObjects: false },
  ))
  const ready = once(server, 'listening')
  server.listen('path' in address ? address : { ...address, host: '127.0.0.1' })
  await ready
  return server
}

export function closeListener(server: Awaited<ReturnType<typeof listen>>) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}
