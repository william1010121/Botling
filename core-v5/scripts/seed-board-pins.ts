import { constants, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'

const MAX_BYTES = 16 * 1024 * 1024
const STAGED_NAME = 'staged-board-storage.json'
// Botling 2's MAIN_BOT_ID is still used by older Board books. The import owns the actual Main identity.
const BOARD_MAIN_ALIAS = '6a0b0000-0000-4000-8000-000000000002'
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
  const historicalMain = !ids.has(BOARD_MAIN_ALIAS) && targets.has('main') ? BOARD_MAIN_ALIAS : null
  const storage = new Map<string, z.infer<typeof Pin>[]>()
  let unmapped = 0
  let superseded = 0
  const projectOf = (id: string) => ids.get(id.toLowerCase()) ?? (id.toLowerCase() === historicalMain ? 'main' : undefined)
  const books = Object.entries(source).filter(([key]) => key.startsWith('pins:') && key !== 'pins:bots')
  const direct = books.filter(([key]) => key.slice('pins:'.length).toLowerCase() !== historicalMain)
  const aliases = books.filter(([key]) => key.slice('pins:'.length).toLowerCase() === historicalMain)
  for (const [key, value] of [...direct, ...aliases]) {
    const id = key.slice('pins:'.length)
    const project = projectOf(id)
    if (!project) { unmapped += Array.isArray(value) ? value.length : 0; continue }
    const target = `pins:${project}`
    const prior = storage.get(target) ?? []
    if (storage.has(target) && id.toLowerCase() !== historicalMain) throw new Error('Multiple staged Board books map to one bot')
    const book = z.array(Pin).max(200).parse(value)
    const seen = new Set(prior.map((pin) => pin.id.toUpperCase()))
    for (const { linkAuthor, ...pin } of book) {
      const pinId = pin.id.toUpperCase()
      if (seen.has(pinId)) { superseded++; continue }
      seen.add(pinId)
      prior.push({ ...pin, ...(linkAuthor === undefined ? {} : { linkAuthor: projectOf(linkAuthor) ?? project }) })
    }
    if (prior.length > 200) throw new Error('A mapped Board book contains more than 200 pins')
    storage.set(target, prior)
  }
  const pins = [...storage.values()].flat()
  const needsApproval = pins.filter((pin) => pin.command?.trim()).length
  const result = JSON.stringify({
    ...Object.fromEntries(storage),
    'pins:bots': [...storage.keys()].map((key) => key.slice('pins:'.length)),
  })

  let dir = realDirectory(isolatedProfile)
  for (const part of ['v5-adapter', 'plugin-data', 'botling.board']) {
    const child = join(dir, part)
    try { mkdirSync(child, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (realDirectory(child) !== child) throw new Error('The isolated Board profile moved')
    dir = child
  }
  if (Buffer.byteLength(result) > MAX_BYTES) throw new Error('The new Board storage exceeds its byte cap')
  const temporary = join(dir, `.board-${randomUUID()}.tmp`)
  writeFileSync(temporary, result, { flag: 'wx', mode: 0o600, flush: true })
  try { linkSync(temporary, join(dir, 'storage.json')) }
  finally { unlinkSync(temporary) }
  return { pins: pins.length, needsApproval, unmapped, superseded }
}
