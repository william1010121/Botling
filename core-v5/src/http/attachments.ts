import { isUtf8 } from 'node:buffer'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { attachmentLimit, messageFiles, saveAttachment } from '../db/attachments.ts'
import type { Database } from '../db/init.ts'
import { attachmentDownload, downloadAttachment } from './rehearsal.ts'
import { socketOnly, type Api, type ApiContext, type ProjectLookup } from './request.ts'

const filename = z.string().min(1).max(255).regex(/^[^/\\\p{C}]+$/u)

function validMime(mimeType: string, bytes: Buffer) {
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end)
  switch (mimeType) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    case 'image/jpeg': return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
    case 'image/webp': return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'
    case 'application/pdf': return ascii(0, 5) === '%PDF-'
    default:
      return /^text\/[a-z0-9.+-]+$/.test(mimeType) && !bytes.includes(0) && isUtf8(bytes)
  }
}

async function upload(c: ApiContext) {
  const type = c.req.header('content-type')?.split(';')[0].trim().toLowerCase()
  let name: string | undefined
  let mime: string | undefined
  let bytes: Buffer
  if (type === 'multipart/form-data') {
    const parts = await c.req.formData().catch(() => undefined)
    const file = parts?.get('file')
    if (!(file instanceof File) || parts?.getAll('file').length !== 1) throw new HTTPException(400)
    name = file.name
    mime = file.type
    if (file.size > attachmentLimit) throw new HTTPException(413)
    bytes = Buffer.from(await file.arrayBuffer())
  } else if (type === 'application/octet-stream') {
    name = c.req.header('x-filename')
    mime = c.req.header('x-mime-type')
    bytes = Buffer.from(await c.req.arrayBuffer())
  } else throw new HTTPException(415)
  if (bytes.length > attachmentLimit) throw new HTTPException(413)
  if (!filename.safeParse(name).success || name === '.' || name === '..' || !bytes.length) {
    throw new HTTPException(400)
  }
  const mimeType = mime?.trim().toLowerCase() ?? ''
  if (!validMime(mimeType, bytes)) throw new HTTPException(415)
  return { name: filename.parse(name), mimeType, bytes }
}

export function mountAttachments(app: Api, db: Database, project: ProjectLookup) {
  app.post('/api/bots/:id/attachments', async (c, next) => { socketOnly(c); await next() },
    bodyLimit({ maxSize: attachmentLimit + 4096 }), async (c) => {
      const file = await upload(c)
      socketOnly(c)
      const { projectId: _projectId, ...saved } = saveAttachment(db, project(c).id, file)
      return c.json(saved, 201)
    })

  app.get('/api/bots/:id/attachments/:message/:attachment', (c) => {
    socketOnly(c)
    const message = c.req.param('message')
    const attachment = c.req.param('attachment')
    const parsed = z.tuple([z.int().positive(), z.int().nonnegative()]).safeParse([Number(message), Number(attachment)])
    if (!/^\d+$/.test(message) || !/^\d+$/.test(attachment) || !parsed.success) throw new HTTPException(400)
    const [messageId, position] = parsed.data
    const { id } = project(c)
    const own = messageFiles(db, id, messageId, position)[0]
    return own ? attachmentDownload(own.bytes) : downloadAttachment(db, id, messageId, position)
  })
}
