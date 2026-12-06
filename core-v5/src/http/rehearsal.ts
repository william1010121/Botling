import { and, eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import type { Database } from '../db/init.ts'
import { rehearsalAttachments, rehearsalBlobs } from '../db/schema.ts'

export function downloadAttachment(db: Database, projectId: string, messageId: number, id: number) {
  const row = db.select({ bytes: rehearsalBlobs.bytes }).from(rehearsalAttachments)
    .innerJoin(rehearsalBlobs, eq(rehearsalBlobs.sha256, rehearsalAttachments.sha256))
    .where(and(eq(rehearsalAttachments.projectId, projectId),
      eq(rehearsalAttachments.messageId, messageId), eq(rehearsalAttachments.id, id))).get()
  if (!row) throw new HTTPException(404)
  return attachmentDownload(row.bytes)
}

export function attachmentDownload(bytes: Buffer) {
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    },
  })
}
