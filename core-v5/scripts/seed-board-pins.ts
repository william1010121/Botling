import { constants, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'

const MAX_BYTES = 16 * 1024 * 1024
const STAGED_NAME = 'staged-board-storage.json'
const botId = /^[A-Za-z0-9_-]{1,64}$/
const Pin = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,100}$/), name: z.string().min(1).max(200),
  command: z.string().max(20_000).optional(), linkAuthor: z.string().optional(),
})

function realDirectory(path: string) {
  if (!lstatSync(path).isDirectory()) throw new Error('Expected an isolated real directory')
  return realpathSync.native(path)
}

function stagedStorage(staging: string) {
  const root = realDirectory(staging)
  const path = join(root, STAGED_NAME)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    const seen = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES || stat.dev !== seen.dev || stat.ino !== seen.ino
      || realpathSync.native(path) !== path) throw new Error('Expected a regular staged copy of Board storage')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    const after = fstatSync(fd)
    if (offset !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) {
      throw new Error('Staged Board storage changed during read')
    }
    return z.record(z.string(), z.unknown()).parse(JSON.parse(bytes.toString('utf8', 0, offset)))
  } finally { closeSync(fd) }
}

/** Run after import, using its returned legacy → project IDs and a staged copy beside the export. */
export function seedBoardPins(staging: string, isolatedProfile: string, mapping: readonly { legacyId: string; projectId: string }[]) {
  const source = stagedStorage(staging)
  const ids = new Map<string, string>()
  const targets = new Set<string>()
  for (const { legacyId, projectId } of mapping) {
    const key = legacyId.toLowerCase()
    if (!legacyId || !botId.test(projectId) || ids.has(key) || targets.has(projectId)) throw new Error('Invalid Board import mapping')
    ids.set(key, projectId)
    targets.add(projectId)
  }
  const storage = new Map<string, unknown>()
  let pins = 0
  let needsApproval = 0
  let unmapped = 0
  for (const [key, value] of Object.entries(source)) {
    if (!key.startsWith('pins:') || key === 'pins:bots') continue
    const project = ids.get(key.slice('pins:'.length).toLowerCase())
    if (!project) { unmapped += Array.isArray(value) ? value.length : 0; continue }
    const target = `pins:${project}`
    if (storage.has(target)) throw new Error('Multiple staged Board books map to one bot')
    const book = z.array(Pin).max(200).parse(value)
    storage.set(target, book.map(({ linkAuthor, ...pin }) => ({
      ...pin, ...(linkAuthor === undefined ? {} : { linkAuthor: ids.get(linkAuthor.toLowerCase()) ?? project }),
    })))
    pins += book.length
    needsApproval += book.filter((pin) => pin.command?.trim()).length
  }
  storage.set('pins:bots', [...storage.keys()].map((key) => key.slice('pins:'.length)))

  let dir = realDirectory(isolatedProfile)
  for (const part of ['v5-adapter', 'plugin-data', 'botling.board']) {
    const child = join(dir, part)
    try { mkdirSync(child, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (realDirectory(child) !== child) throw new Error('The isolated Board profile moved')
    dir = child
  }
  const result = JSON.stringify(Object.fromEntries(storage))
  if (Buffer.byteLength(result) > MAX_BYTES) throw new Error('The new Board storage exceeds its byte cap')
  const temporary = join(dir, `.board-${randomUUID()}.tmp`)
  writeFileSync(temporary, result, { flag: 'wx', mode: 0o600, flush: true })
  try { linkSync(temporary, join(dir, 'storage.json')) }
  finally { unlinkSync(temporary) }
  return { pins, needsApproval, unmapped }
}
