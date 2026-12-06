import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { diskManifestSchema, pluginId } from './manifest.ts'

export type PluginRoots = Readonly<{ builtin?: string; installed?: string; dev?: string }>
const sourceLimit = 4 * 1024 * 1024
const offlineAssetLimit = 8 * 1024 * 1024
const entryLimit = 1024

function stat(path: string) {
  const info = lstatSync(path)
  if (info.isSymbolicLink()) throw new Error('Plugin paths cannot be symlinks')
  return info
}

function inside(root: string, file: string) {
  const absolute = realpathSync.native(file)
  const path = relative(root, absolute)
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) {
    throw new Error('Plugin path escapes its root')
  }
  return absolute
}

function names(root: string) {
  let info
  try {
    info = stat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (!info.isDirectory()) throw new Error('Plugin root must be a directory')
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map(({ name }) => name).sort()
}

export function scan(roots: PluginRoots) {
  const directories = new Map<string, { root: string; dir: string }>()
  for (const configured of [roots.dev, roots.installed, roots.builtin]) {
    if (!configured) continue
    for (const name of names(configured)) {
      if (directories.has(name) || !pluginId.safeParse(name).success) continue
      const root = realpathSync.native(configured)
      directories.set(name, { root, dir: join(root, name) })
    }
  }
  return directories
}

function read(root: string, path: string, expected: ReturnType<typeof stat>) {
  inside(root, path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = () => {
      const info = fstatSync(fd)
      if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino ||
        info.size !== expected.size || info.mtimeMs !== expected.mtimeMs) throw new Error('Plugin file changed')
      inside(root, path)
    }
    check()
    const bytes = Buffer.alloc(expected.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw new Error('Plugin file changed')
      offset += count
    }
    check()
    return bytes
  } finally {
    closeSync(fd)
  }
}

export function resolvePlugin(id: string, { root, dir }: { root: string; dir: string }) {
  const files = new Map<string, Buffer>()
  let size = 0
  let offlineBytes = 0
  let entries = 0
  if (!stat(dir).isDirectory()) throw new Error('Plugin must be a directory')
  const pluginRoot = inside(root, dir)
  function walk(path: string, prefix: string, depth: number) {
    if (depth > 32) throw new Error('Plugin tree is too deep')
    if (depth) inside(pluginRoot, path)
    for (const name of readdirSync(path).sort()) {
      if (++entries > entryLimit) throw new Error('Plugin tree is too large')
      const file = join(path, name)
      const key = prefix + name
      const info = stat(file)
      if (info.isDirectory()) walk(file, key + '/', depth + 1)
      else {
        if (!info.isFile()) throw new Error('Invalid plugin file')
        const offline = /^assets\/[A-Za-z0-9_.-]+\.(?:br|wasm)$/.test(key)
        const oversized = offline ? (offlineBytes += info.size) > offlineAssetLimit : (size += info.size) > sourceLimit
        if (oversized) throw new Error('Invalid plugin file')
        files.set(key, read(pluginRoot, file, info))
      }
    }
  }
  walk(pluginRoot, '', 0)
  const manifest = diskManifestSchema.parse(JSON.parse(files.get('manifest.json')?.toString() ?? 'null'))
  if (manifest.pluginId !== id) throw new Error('Plugin ID must match its directory')
  const { version, entry, guides, skills } = manifest
  if ([...guides, ...skills, ...(entry ? [entry] : [])].some((file) => !files.has(file))) {
    throw new Error('Plugin manifest references a missing file')
  }
  if ((manifest.commands.length || manifest.mcp.tools.length || manifest.hooks.length) && !entry) {
    throw new Error('Plugin entry is missing')
  }
  const publicFiles = new Map<string, Buffer>()
  const privateFiles = new Set([...guides, ...skills, entry, 'manifest.json'])
  const commands = new Set(manifest.commands.map(({ id }) => id))
  for (const slot of [...manifest.ui.tabs, ...manifest.ui.chatCards, ...manifest.ui.pinItems]) {
    if (!slot.entry && (slot.commands?.length || slot.assets?.length)) throw new Error('Missing UI entry')
    if (slot.commands?.some((command) => !commands.has(command))) throw new Error('Unknown UI command')
    for (const path of slot.entry ? [slot.entry, ...slot.assets ?? []] : []) {
      const bytes = files.get(path)
      if (!bytes || privateFiles.has(path) || !/\.(html|js|css|png|jpg|webp)$/.test(path)) {
        throw new Error('Invalid UI asset')
      }
      publicFiles.set(path, bytes)
    }
  }
  const hash = createHash('sha256')
  for (const [key, bytes] of files) hash.update(JSON.stringify([key, bytes.length])).update(bytes)
  const revision = version.split('+')[0] + '+sha.' + hash.digest('hex')
  return { manifest, revision, files, publicFiles }
}

export type Snapshot = ReturnType<typeof resolvePlugin>

export function materialize(files: Snapshot['files'], dir: string) {
  for (const [path, bytes] of files) {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o400 })
  }
}
