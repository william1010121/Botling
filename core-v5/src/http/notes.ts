import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { Tool } from '../mcp/tools.ts'
import { body, socketOnly, type Api, type ProjectLookup } from './request.ts'

export type NoteEvent = { botId: string; mtime: number | null } |
  { botId: string; file: string; reason: string }

export interface Notes {
  tools: ReadonlyMap<string, Tool>
  call(id: string, method: string, input: unknown): unknown
  asset(id: string, ref: string): Uint8Array | null
  close(): void
}

export type NotesFactory = (options: {
  stateDir: string
  bots(): { id: string; name: string; parentId?: string | null }[]
  changed(event: NoteEvent): void
  reject(message: string, current?: unknown): never
}) => Notes

const call = z.strictObject({
  method: z.enum(['read', 'write', 'outline', 'mode', 'importAsset', 'assetUrls', 'localizeImages']),
  input: z.json(),
})

export function mountNotes(app: Api, project: ProjectLookup, notes: Notes) {
  app.post('/api/bots/:id/note', (c, next) => { socketOnly(c); return next() },
    bodyLimit({ maxSize: 16 * 1024 * 1024 }), async (c) => {
      const { method, input } = await body(c, call)
      const { id } = project(c)
      try { return c.json({ result: notes.call(id, method, input) }) }
      catch { throw new HTTPException(400) }
    })
  app.get('/api/bots/:id/note-assets/:ref', (c) => {
    socketOnly(c)
    const bytes = notes.asset(project(c).id, c.req.param('ref'))
    if (!bytes) throw new HTTPException(404)
    // The desktop uses the existing sandboxed card image protocol to display the bytes.
    return c.body(new Uint8Array(bytes), 200, { 'Content-Type': 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff' })
  })
}
