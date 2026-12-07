import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, openSync, fstatSync, readSync, closeSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { rehearsalArgs } from './rehearsal-args.ts'
import { seedBoardLibrary, seedBoardPins } from './seed-board-pins.ts'
import { seedPinArea } from './seed-pin-area.ts'
import { seedPluginData } from './seed-plugin-data.ts'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { importRoutineBackup, routineBackupSchema } from '../src/routines/backup.ts'
import { importNote } from './import-notes.ts'
import { openDatabase, type Transaction } from '../src/db/init.ts'
import {
  messages, projects, rehearsalAttachments, rehearsalBlobs, rehearsalMessages, rehearsalProjects,
} from '../src/db/schema.ts'

const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().min(1).max(200)
const text = z.string().refine((value) => !/[\u0000\uD800-\uDFFF]/u.test(value))
const profile = z.object({
  parent: id.nullish(), ephemeral: z.boolean().optional(), workflow: z.object({}).nullish(),
})
const archivedProfile = z.object({ sourceProfile: profile.nullish() })
const bundle = z.strictObject({
  format: z.literal('botling-v3-rehearsal-1'),
  projects: z.array(z.strictObject({
    id, name: text.min(1).max(128), archived: z.json(), waitingCount: z.int().nonnegative(),
    routineBackup: routineBackupSchema.optional(),
    messages: z.array(z.strictObject({
      id, text, role: z.enum(['user', 'worker']), archived: z.json(),
      attachments: z.array(z.strictObject({ name: text.min(1).max(400), sha256: sha256.nullable() })),
    })),
  })).min(1),
})
const MiB = 1024 * 1024

export function readRehearsalFile(path: string, limit: number, checkParent?: () => void) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    const named = lstatSync(path)
    if (!file.isFile() || file.size > limit || file.dev !== named.dev || file.ino !== named.ino) throw new Error('Invalid or oversized rehearsal file')
    checkParent?.()
    const bytes = Buffer.alloc(file.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset)
      if (!count) throw new Error('Rehearsal file changed during read')
      offset += count
    }
    const after = fstatSync(fd)
    if (after.size !== file.size || after.mtimeMs !== file.mtimeMs || after.ctimeMs !== file.ctimeMs) {
      throw new Error('Rehearsal file changed during read')
    }
    return bytes
  } finally { closeSync(fd) }
}

/** Resolve the v3 registry relationships after all projects (and any remapped system IDs) exist. */
function linkSubBots(tx: Transaction) {
  const rows = tx.select().from(rehearsalProjects).all()
  const ids = new Map(rows.map(row => [row.legacyId, row.projectId]))
  const children = new Map(rows.flatMap(row => {
    const archive = row.archived
    const parsed = archive && typeof archive === 'object' && 'sourceProfile' in archive
      ? archivedProfile.parse(archive).sourceProfile : undefined
    return parsed?.parent ? [[row.legacyId, { row, parent: parsed.parent,
      kind: parsed.workflow ? 'workflow' as const : parsed.ephemeral ? 'discussion' as const : 'chat' as const }]] : []
  }))
  for (const { row, parent, kind } of children.values()) {
    const parentId = ids.get(parent)
    if (!parentId || parentId === row.projectId || children.has(parent)) {
      throw new Error('Expected a selected top-level parent for sub bot ' + row.legacyId)
    }
    tx.update(projects).set({ parentId, subBotKind: kind }).where(eq(projects.id, row.projectId)).run()
  }
  return children.size
}

export function linkRehearsalSubBots(stateDir: string) {
  const path = join(stateDir, 'core.sqlite')
  if (!lstatSync(path).isFile()) throw new Error('Expected an existing rehearsal database')
  const database = openDatabase(path)
  try {
    return database.db.transaction(linkSubBots, { behavior: 'immediate' })
  } finally { database.close() }
}

export function importRehearsal(bundlePath: string, assetsDir: string, stateDir: string, { notesDir, deferSubBots = false }: { notesDir?: string; deferSubBots?: boolean } = {}) {
  const importedAt = Date.now()
  const source = bundle.parse(JSON.parse(readRehearsalFile(bundlePath, 128 * MiB).toString('utf8')))
  if (!lstatSync(assetsDir).isDirectory()) throw new Error('Rehearsal asset root must be a real directory')
  const blobs = new Map<string, Buffer>()
  let byteCount = 0
  for (const project of source.projects) for (const message of project.messages) for (const { sha256 } of message.attachments) {
    if (!sha256 || blobs.has(sha256)) continue
    const bytes = readRehearsalFile(join(assetsDir, sha256), 16 * MiB)
    byteCount += bytes.byteLength
    if (byteCount > 128 * MiB || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new Error('Rehearsal attachment budget or hash check failed')
    }
    blobs.set(sha256, bytes)
  }

  // mkdir is exclusive. The command only owns and may clean up the new directory.
  const state = resolve(stateDir)
  mkdirSync(state, { mode: 0o700 })
  try {
    const database = openDatabase(join(state, 'core.sqlite'))
    try {
      return database.db.transaction((tx) => {
        for (const [sha256, bytes] of blobs) tx.insert(rehearsalBlobs).values({ sha256, bytes }).run()
        const result = source.projects.map((project) => {
          const projectId = 'v3-' + createHash('sha256').update(project.id).digest('hex').slice(0, 48)
          tx.insert(projects).values({ id: projectId, name: project.name }).run()
          tx.insert(rehearsalProjects).values({
            projectId, legacyId: project.id, archived: project.archived, waitingCount: project.waitingCount,
          }).run()
          const ids = project.messages.map((message, sourceOrder) => {
            const { id: messageId } = tx.insert(messages).values({ projectId, role: message.role, text: message.text })
              .returning({ id: messages.id }).get()
            tx.insert(rehearsalMessages).values({
              projectId, messageId, sourceOrder, legacyId: message.id, archived: message.archived,
            }).run()
            for (const [id, attachment] of message.attachments.entries()) {
              tx.insert(rehearsalAttachments).values({ projectId, messageId, id, ...attachment }).run()
            }
            return { legacyId: message.id, messageId, sha256: message.attachments.map((asset) => asset.sha256) }
          })
          const note = notesDir === undefined ? undefined : importNote(notesDir, state, projectId, readRehearsalFile)
          const routineCount = project.routineBackup &&
            importRoutineBackup(tx, projectId, project.routineBackup, importedAt)
          return { legacyId: project.id, projectId, messageCount: ids.length, waitingCount: project.waitingCount, ids,
            ...(routineCount !== undefined && { routineCount }), ...(note !== undefined && { note }) }
        })
        if (!deferSubBots) linkSubBots(tx)
        return result
      }, { behavior: 'immediate' })
    } finally { database.close() }
  } catch (error) {
    rmSync(state, { force: true, recursive: true })
    throw error
  }
}

if (import.meta.main) {
  const args = rehearsalArgs(process.argv.slice(2))
  process.umask(0o077)
  if (args.linkOnly !== undefined) console.log(JSON.stringify({ subBots: linkRehearsalSubBots(args.linkOnly) }))
  else runImport(args)
}

function runImport(args: Extract<ReturnType<typeof rehearsalArgs>, { input: string }>) {
  const { input, assets, target, pinArea: profile, pluginData, board, boardMain, notesDir, deferSubBots, linkSubBots } = args
  const mapping = importRehearsal(input, assets, target, { notesDir, deferSubBots: deferSubBots && !linkSubBots })
  console.log(JSON.stringify(mapping, null, 2))
  const staging = dirname(resolve(input))
  if (pluginData) console.error(JSON.stringify({ pluginData: seedPluginData(staging, pluginData, mapping) }))
  if (profile) {
    const pinArea = seedPinArea(staging, profile, mapping)
    console.error(JSON.stringify({ pinArea }))
    if (pinArea.skipped) console.warn(`Pin Area skipped ${pinArea.skipped} book(s) without an imported bot.`)
  }
  if (board) {
    console.error(JSON.stringify({
      library: seedBoardLibrary(staging, board),
      board: seedBoardPins(staging, board, mapping, boardMain),
    }))
  }
}
