import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import type { NotesFactory } from '../src/http/notes.ts'

const extension = new URL('../../desktop/out/notes/launch.mjs', import.meta.url)
const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean() })

// Core-only checkouts need no Desktop build. The adapter validation builds and exercises this extension.
test.skipIf(!existsSync(extension))('the shipped Note extension hands stale revisions and file mode to MCP', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'core-note-extension-'))
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
  const { desktopNotes }: { desktopNotes: NotesFactory } = await import(/* @vite-ignore */ extension.href)
  const daemon = await startDaemon({ stateDir, port: 0, coordinatorEngine: 'mock', notes: desktopNotes })
  cleanups.push(daemon.close)

  function post(path: string, input: object) {
    return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request({ socketPath: daemon.socketPath, path, method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
      }, async (res) => {
        try {
          const chunks: Buffer[] = []
          for await (const chunk of res) chunks.push(chunk)
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.end(JSON.stringify(input))
    })
  }
  const note = (method: string, input: object) => post('/api/bots/one/note', { method, input })
  expect((await post('/api/bots', { id: 'one', name: 'One' })).status).toBe(201)
  expect((await note('write', { text: 'Current text' })).status).toBe(200)
  const outline = await note('outline', {})
  expect(outline.status).toBe(200)
  const [{ id, rev }] = JSON.parse(outline.body).result.cells as { id: string; rev: number }[]
  const grant = daemon.coordinatorMcp('one')

  async function tool(name: string, args: object) {
    const response = await fetch(grant.connection.url, { method: 'POST',
      headers: { authorization: `Bearer ${grant.connection.token}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    expect(response.status).toBe(200)
    const { result } = await response.json()
    expect(result.isError).toBe(true)
    return result.content[0].text as string
  }

  const stale = await tool('app_note_edit', { id, rev: rev + 1, text: 'Replacement' })
  expect(JSON.parse(stale)).toMatchObject({
    message: expect.stringContaining(`at rev ${rev}`), current: { id, rev, text: 'Current text' },
  })
  expect((await note('mode', { mode: 'file' })).status).toBe(200)
  const file = await tool('app_note_read', { ids: [id] })
  expect(file).toContain('plain file')
  expect(file).toContain(join(stateDir, 'notes', 'one', 'note.md'))
})
