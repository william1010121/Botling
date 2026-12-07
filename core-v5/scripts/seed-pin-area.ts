import {
  constants, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

const limit = 16 * 1024 * 1024
const prefix = 'pins:'
const index = 'pins:bots'
const plugin = 'botling.pin-area'
const staged = 'staged-pin-area-storage.json'

function realDirectory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) {
    throw new Error('Expected an isolated Pin Area directory')
  }
  return path
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readStaged(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    const seen = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || stat.dev !== seen.dev || stat.ino !== seen.ino
      || realpathSync.native(path) !== path) throw new Error('Expected a regular staged Pin Area file')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    const after = fstatSync(fd)
    if (offset !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) {
      throw new Error('Staged Pin Area file changed during read')
    }
    return JSON.parse(bytes.subarray(0, offset).toString('utf8'))
  } finally { closeSync(fd) }
}

/** Seed an isolated profile from a staged copy, using the import result's legacy → project IDs. */
export function seedPinArea(staging: string, profile: string, mapping: readonly { legacyId: string; projectId: string }[]) {
  const source = readStaged(join(realDirectory(resolve(staging)), staged))
  if (!record(source)) throw new Error('Invalid staged Pin Area storage')
  const destinations = new Set<string>()
  const books = new Map<string, unknown>()
  const legacy = new Set<string>()
  for (const { legacyId, projectId } of mapping) {
    if (legacy.has(legacyId) || destinations.has(projectId) || !/^[A-Za-z0-9_-]{1,64}$/.test(projectId) || projectId === 'bots') {
      throw new Error('Invalid Pin Area import mapping')
    }
    legacy.add(legacyId)
    destinations.add(projectId)
    const key = prefix + legacyId
    if (key === index || !Object.hasOwn(source, key)) continue
    const book = source[key]
    if (!record(book) || !Array.isArray(book.pins) || (book.removed !== undefined && !Array.isArray(book.removed))) {
      throw new Error('Invalid staged Pin Area book')
    }
    books.set(projectId, book)
  }
  const skipped = Object.keys(source).filter((key) => key.startsWith(prefix) && key !== index && !legacy.has(key.slice(prefix.length))).length
  const result = JSON.stringify({
    ...Object.fromEntries([...books].map(([id, book]) => [prefix + id, book])),
    [index]: [...books.keys()],
  })
  if (Buffer.byteLength(result) > limit) throw new Error('The new Pin Area storage exceeds its byte cap')

  let dir = realDirectory(resolve(profile))
  for (const part of ['v5-adapter', 'plugin-data', plugin]) {
    const child = join(dir, part)
    try { mkdirSync(child, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    dir = realDirectory(child)
  }
  const temp = mkdtempSync(join(dir, '.seed-'))
  try {
    const file = join(temp, 'storage.json')
    writeFileSync(file, result, { flag: 'wx', mode: 0o600, flush: true })
    realDirectory(temp)
    linkSync(file, join(dir, 'storage.json'))
  } finally { rmSync(temp, { recursive: true, force: true }) }
  return { books: books.size, skipped }
}
