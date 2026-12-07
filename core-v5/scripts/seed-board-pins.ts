import { constants, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const MAX_BYTES = 16 * 1024 * 1024
const STAGED_NAME = 'staged-board-storage.json'
// Botling 2's MAIN_BOT_ID is still used by older Board books. The import owns the actual Main identity.
const BOARD_MAIN_ALIAS = '6a0b0000-0000-4000-8000-000000000002'
const botId = /^[A-Za-z0-9_-]{1,64}$/
interface Pin extends Record<string, unknown> {
  id: string
  name: string
  command?: string
  linkAuthor?: string
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function pinBook(value: unknown): Pin[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error('Invalid staged Board book')
  return value.map((pin: unknown) => {
    if (!object(pin) || typeof pin.id !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(pin.id)
      || typeof pin.name !== 'string' || !pin.name || pin.name.length > 200
      || (pin.command !== undefined && (typeof pin.command !== 'string' || pin.command.length > 20_000))
      || (pin.linkAuthor !== undefined && typeof pin.linkAuthor !== 'string')) throw new Error('Invalid staged pin')
    return pin as Pin
  })
}

function realDirectory(path: string) {
  if (!lstatSync(path).isDirectory()) throw new Error('Expected an isolated real directory')
  return realpathSync.native(path)
}

function readStaged(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    const seen = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || stat.dev !== seen.dev || stat.ino !== seen.ino
      || realpathSync.native(path) !== path) throw new Error('Expected an unlinked regular staged file')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    const after = fstatSync(fd)
    if (offset !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) {
      throw new Error('Staged file changed during read')
    }
    return { bytes: bytes.subarray(0, offset), mode: stat.mode }
  } finally { closeSync(fd) }
}

/** Run after import, using its returned legacy → project IDs and a staged copy beside the export. */
export function seedBoardPins(staging: string, isolatedProfile: string,
  mapping: readonly { legacyId: string; projectId: string }[], mainLegacyId?: string) {
  const { bytes } = readStaged(join(realDirectory(staging), STAGED_NAME), MAX_BYTES)
  const source: unknown = JSON.parse(bytes.toString('utf8'))
  if (!object(source)) throw new Error('Invalid staged Board storage')
  const ids = new Map<string, string>()
  const targets = new Set<string>()
  for (const { legacyId, projectId } of mapping) {
    const key = legacyId.toLowerCase()
    if (!legacyId || !botId.test(projectId) || ids.has(key) || targets.has(projectId)) throw new Error('Invalid Board import mapping')
    ids.set(key, projectId)
    targets.add(projectId)
  }
  const main = mainLegacyId === undefined ? (targets.has('main') ? 'main' : undefined) : ids.get(mainLegacyId.toLowerCase())
  if (mainLegacyId !== undefined && !main) throw new Error('The selected Main bot is not in the import mapping')
  const historicalMain = !ids.has(BOARD_MAIN_ALIAS) && main ? BOARD_MAIN_ALIAS : null
  const storage = new Map<string, Pin[]>()
  let unmapped = 0
  let superseded = 0
  const projectOf = (id: string) => ids.get(id.toLowerCase()) ?? (id.toLowerCase() === historicalMain ? main : undefined)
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
    const book = pinBook(value)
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

  const dir = profileDirectory(isolatedProfile, ['v5-adapter', 'plugin-data', 'botling.board'])
  if (Buffer.byteLength(result) > MAX_BYTES) throw new Error('The new Board storage exceeds its byte cap')
  const temporary = join(dir, `.board-${randomUUID()}.tmp`)
  writeFileSync(temporary, result, { flag: 'wx', mode: 0o600, flush: true })
  try { linkSync(temporary, join(dir, 'storage.json')) }
  finally { unlinkSync(temporary) }
  return { pins: pins.length, needsApproval, unmapped, superseded }
}

function profileDirectory(profile: string, segments: readonly string[]) {
  let dir = realDirectory(profile)
  for (const part of segments) {
    const child = join(dir, part)
    try { mkdirSync(child, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (realDirectory(child) !== child) throw new Error('The isolated Board profile moved')
    dir = child
  }
  return dir
}

const COMPONENT_SOURCE = 'staged-ccb-components'
const LIBRARY_LIMIT = 128 * 1024 * 1024
const V3_LIBRARY_REFERENCE = /Botling(?:\\? )3[^\r\n]{0,120}[/]plugins[/]ccb-components/

/** Copy only the component library from staging. Executables keep their owner execute bit. */
export function seedBoardLibrary(staging: string, profile: string) {
  const base = join(realDirectory(staging), COMPONENT_SOURCE)
  if (realDirectory(base) !== base) throw new Error('Expected an isolated staged component library')
  const library = join(profileDirectory(profile, ['plugins']), 'ccb-components')
  let files = 0
  let totalBytes = 0
  const references: string[] = []
  const copy = (parts: string[]) => {
    const source = join(base, ...parts)
    const target = join(library, ...parts)
    const stat = lstatSync(source)
    if (stat.isDirectory()) {
      if (parts.length > 16 || realDirectory(source) !== source) throw new Error('Invalid staged component directory')
      mkdirSync(target, { mode: 0o700 })
      for (const child of readdirSync(source)) {
        if (!child.startsWith('.')) copy([...parts, child])
      }
      return
    }
    const { bytes, mode } = readStaged(source, Math.min(MAX_BYTES, LIBRARY_LIMIT - totalBytes))
    totalBytes += bytes.length
    if (++files > 10_000 || realDirectory(join(target, '..')) !== join(target, '..')) throw new Error('Component copy left its destination')
    if (V3_LIBRARY_REFERENCE.test(bytes.toString('utf8'))) references.push(parts.join('/'))
    writeFileSync(target, bytes, { flag: 'wx', mode: (mode & 0o100) | 0o600 })
  }

  mkdirSync(library, { mode: 0o700 })
  try {
    for (const area of ['components', 'scripts']) {
      const path = join(base, area)
      if (area === 'scripts' && !lstatSync(path, { throwIfNoEntry: false })) continue
      if (realDirectory(path) !== path) throw new Error('Invalid staged component root')
      copy([area])
    }
  } catch (error) {
    if (realDirectory(library) === library) rmSync(library, { recursive: true, force: true })
    throw error
  }
  return { files, totalBytes, references }
}
