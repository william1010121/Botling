import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

// Only keys and fields that the installed plugins use as bot references are rewritten.
const keyed = new Map([
  ['design-duel', new Set(['current'])],
  ['reading-coach', new Set(['current', 'coach', 'coachName'])],
])
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function remapPluginStorage(plugin: string, source: unknown, mapping: ReadonlyMap<string, string>) {
  if (!record(source)) throw new Error('Plugin storage must be a JSON object')
  let skipped = 0
  const output = new Map<string, unknown>()
  for (const [key, raw] of Object.entries(source)) {
    const [kind, id, ...rest] = key.split(':')
    let nextKey = key
    let value = raw
    if (id !== undefined && keyed.get(plugin)?.has(kind!)) {
      const mapped = mapping.get(id)
      if (!mapped) { skipped++; continue }
      nextKey = [kind, mapped, ...rest].join(':')
    }
    if (plugin === 'progress-tab' && (key === 'marked' || key === 'marked.newmodel') && typeof raw === 'string') {
      value = mapping.get(raw)
      if (!value) { skipped++; continue }
    }
    const field = plugin === 'design-duel' && (kind === 'card' || kind === 'task') ? 'botId'
      : plugin === 'reading-coach' && kind === 'coach' ? 'project' : null
    if (field && record(raw) && Object.hasOwn(raw, field)) {
      const id = raw[field]
      const mapped = typeof id === 'string' ? mapping.get(id) : undefined
      if (!mapped) { skipped++; continue }
      value = { ...raw, [field]: mapped }
    }
    if (output.has(nextKey)) throw new Error('Plugin storage keys collide after import')
    output.set(nextKey, value)
  }
  return { storage: Object.fromEntries(output), skipped }
}

const capacity = 128 * 1024 * 1024
const pluginName = /^[a-z0-9][a-z0-9_.-]{0,213}$/
const botId = /^[A-Za-z0-9_-]{1,64}$/
const inside = (root: string, target: string) => target === root || target.startsWith(root + '/')

function realDirectory(path: string): string {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw new Error('Expected a real plugin data directory')
  return path
}

function checkIsolated(path: string): void {
  for (const name of ['Botling 3', 'Botling Core Pilot']) {
    const live = join(homedir(), 'Library', 'Application Support', name)
    const canonical = lstatSync(live, { throwIfNoEntry: false }) ? realpathSync.native(live) : live
    if (inside(canonical, path)) throw new Error('Plugin data seeding requires staged copies and an isolated profile')
  }
}

function ensureDirectory(parent: string, part: string): string {
  realDirectory(parent)
  const child = join(parent, part)
  if (!lstatSync(child, { throwIfNoEntry: false })) mkdirSync(child, { mode: 0o700 })
  return realDirectory(child)
}

function read(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    const seen = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max || stat.dev !== seen.dev || stat.ino !== seen.ino
      || realpathSync.native(path) !== path) throw new Error('Expected a regular staged plugin data file within the size limit')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    const after = fstatSync(fd)
    if (offset !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) throw new Error('Staged plugin data changed during read')
    return bytes.subarray(0, offset)
  } finally { closeSync(fd) }
}

function mapIds(mapping: readonly { legacyId: string; projectId: string }[]): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  const destinations = new Set<string>()
  for (const { legacyId, projectId } of mapping) {
    if (!legacyId || !botId.test(projectId) || result.has(legacyId) || destinations.has(projectId)) throw new Error('Invalid plugin data import mapping')
    result.set(legacyId, projectId)
    destinations.add(projectId)
  }
  return result
}

/** Import a staged v3 plugin-data directory. Built-ins with their own formats use their dedicated seeders. */
export function seedPluginData(staging: string, profile: string, mapping: readonly { legacyId: string; projectId: string }[]) {
  const source = realDirectory(join(realDirectory(resolve(staging)), 'staged-plugin-data'))
  const target = realDirectory(resolve(profile))
  checkIsolated(source)
  checkIsolated(target)
  if (inside(source, target) || inside(target, source)) {
    // A profile may sit beside the staged folder, never contain it or be contained by it.
    throw new Error('Staged plugin data and target profile must be separate')
  }
  const ids = mapIds(mapping)
  const files = new Map<string, Buffer>()
  const dirs: string[][] = []
  let size = 0
  let outputSize = 0
  let skipped = 0
  let skippedPlugins = 0
  const collect = (parts: string[]) => {
    const path = join(source, ...parts)
    const stat = lstatSync(path)
    if (parts.length > 32 || dirs.length + files.size >= 20_000) throw new Error('Staged plugin data has too many entries')
    if (stat.isDirectory()) {
      dirs.push(parts)
      for (const name of readdirSync(realDirectory(path)).sort()) collect([...parts, name])
      return
    }
    let bytes = read(path, capacity - size)
    size += bytes.length
    if (parts.length === 2 && parts[1] === 'storage.json') {
      const remapped = remapPluginStorage(parts[0]!, JSON.parse(bytes.toString('utf8')), ids)
      skipped += remapped.skipped
      bytes = Buffer.from(JSON.stringify(remapped.storage))
    }
    outputSize += bytes.length
    if (outputSize > capacity) throw new Error('Remapped plugin data exceeds the rehearsal size limit')
    files.set(parts.join('/'), bytes)
  }
  for (const name of readdirSync(source).sort()) {
    const plugin = lstatSync(join(source, name))
    if (plugin.isSymbolicLink()) throw new Error('Staged plugin data contains a symlink')
    if (!pluginName.test(name) || name.startsWith('botling.') || !plugin.isDirectory()) { skippedPlugins++; continue }
    collect([name])
  }
  const adapter = ensureDirectory(target, 'v5-adapter')
  const data = ensureDirectory(adapter, 'plugin-data')
  for (const parts of dirs) {
    const existing = lstatSync(join(data, ...parts), { throwIfNoEntry: false })
    if (existing && !existing.isDirectory()) throw new Error('Plugin data destination is not a real directory')
  }
  for (const path of files.keys()) {
    if (lstatSync(join(data, path), { throwIfNoEntry: false })) throw new Error('Plugin data destination already exists')
  }
  for (const parts of dirs) ensureDirectory(join(data, ...parts.slice(0, -1)), parts.at(-1)!)
  for (const [path, bytes] of files) {
    const to = join(data, path)
    const parent = realDirectory(dirname(to))
    const stage = mkdtempSync(join(parent, '.plugin-seed-'))
    try {
      const file = join(stage, 'data')
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true })
      realDirectory(stage)
      linkSync(file, to)
    } finally { rmSync(stage, { recursive: true, force: true }) }
  }
  return { plugins: dirs.filter((parts) => parts.length === 1).length, files: files.size, skipped, skippedPlugins }
}
