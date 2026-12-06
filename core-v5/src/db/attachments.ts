import { createHash, randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import type { Attachment } from '../engines/adapter.ts'
import type { Database, Transaction } from './init.ts'
import { attachments, blobs, messageAttachments } from './schema.ts'

export const attachmentLimit = 16 * 1024 * 1024

export function saveAttachment(db: Database, projectId: string, { name, mimeType, bytes }: Attachment) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return db.transaction((tx) => {
    tx.insert(blobs).values({ sha256, bytes }).onConflictDoNothing().run()
    return tx.insert(attachments).values({ id: randomUUID(), projectId, sha256, name, mimeType,
      size: bytes.length }).returning().get()
  }, { behavior: 'immediate' })
}

export function canAttach(tx: Transaction, projectId: string, ids: string[]) {
  const rows = tx.select({ size: attachments.size }).from(attachments)
    .where(and(eq(attachments.projectId, projectId), inArray(attachments.id, ids))).all()
  return rows.length === ids.length && rows.reduce((sum, row) => sum + row.size, 0) <= attachmentLimit
}

export function attachmentRows(db: Database | Transaction, projectId: string, messageIds: number[]) {
  return db.select({
    id: messageAttachments.position, messageId: messageAttachments.messageId, name: attachments.name,
    sha256: attachments.sha256, mimeType: attachments.mimeType, size: attachments.size,
  }).from(messageAttachments).innerJoin(attachments, eq(attachments.id, messageAttachments.attachmentId))
    .where(and(eq(attachments.projectId, projectId), inArray(messageAttachments.messageId, messageIds)))
}

export function messageFiles(db: Database, projectId: string, messageId: number, position?: number): Attachment[] {
  return db.select({ name: attachments.name, mimeType: attachments.mimeType, bytes: blobs.bytes })
    .from(messageAttachments).innerJoin(attachments, eq(attachments.id, messageAttachments.attachmentId))
    .innerJoin(blobs, eq(blobs.sha256, attachments.sha256))
    .where(and(eq(attachments.projectId, projectId), eq(messageAttachments.messageId, messageId),
      position === undefined ? undefined : eq(messageAttachments.position, position)))
    .orderBy(messageAttachments.position).all()
}
