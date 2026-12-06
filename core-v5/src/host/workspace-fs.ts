import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync,
  unlinkSync, writeFileSync, type Stats,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EffectConflict, EffectDenied, EffectLimit } from './errors.ts'
import type { Effect } from './input.ts'

type FileEffect = Extract<Effect, { op: 'fs.read' | 'fs.write' }>
type Target = { parent: string; dev: number; ino: number; name: string; effect: FileEffect }
type FileResult = { sha256: string; content?: string } | null
type Reply = { ok: true; value: FileResult } | { ok: false; reason: 'conflict' | 'limit' | 'denied' }
export const workspaceFileLimit = 64 * 1024
const sameFile = (a: Pick<Stats, 'dev' | 'ino'>, b: Stats) => a.dev === b.dev && a.ino === b.ino
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK

function fileStat(name: string) {
  const stat = lstatSync(name, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new EffectDenied()
  return stat
}

function read(name: string, limit: number, checkParent: () => void) {
  const original = fileStat(name)
  if (!original) return null
  const fd = openSync(name, constants.O_RDONLY | noFollow)
  try {
    const stat = fstatSync(fd)
    const current = fileStat(name)
    if (!stat.isFile() || stat.nlink !== 1 || !sameFile(stat, original) || !current || !sameFile(stat, current)) {
      throw new EffectDenied()
    }
    checkParent()
    if (stat.size > limit) throw new EffectLimit()
    const bytes = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    if (offset > limit) throw new EffectLimit()
    const payload = bytes.subarray(0, offset)
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload)
    return { content, sha256: digest(payload) }
  } finally {
    closeSync(fd)
  }
}

function access(target: Target): FileResult {
  const { name, effect } = target
  const checkParent = () => {
    if (!sameFile(target, lstatSync('.')) || realpathSync.native('.') !== target.parent) throw new EffectDenied()
  }
  checkParent()
  if (effect.op === 'fs.read') return read(name, effect.maxBytes ?? workspaceFileLimit, checkParent)
  const bytes = Buffer.from(effect.content)
  if (bytes.length > workspaceFileLimit) throw new EffectLimit()
  const original = fileStat(name)
  const checkVersion = () => {
    if (effect.expectedSha256 !== undefined &&
        effect.expectedSha256 !== (read(name, workspaceFileLimit, checkParent)?.sha256 ?? null)) {
      throw new EffectConflict()
    }
  }
  checkVersion()

  const stage = '.botling-fs-' + randomUUID()
  const fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600)
  let committed = false
  let staged: Stats | undefined
  try {
    staged = fstatSync(fd)
    const visible = fileStat(stage)
    if (!staged.isFile() || !visible || !sameFile(staged, visible)) throw new EffectDenied()
    checkParent()
    writeFileSync(fd, bytes)
    const current = fileStat(name)
    if (original ? !current || !sameFile(original, current) : current) throw new EffectConflict()
    checkVersion()
    const ready = fileStat(stage)
    if (!ready || !sameFile(staged, ready)) throw new EffectDenied()
    checkParent()
    renameSync(stage, name)
    committed = true
    return { sha256: digest(bytes) }
  } finally {
    closeSync(fd)
    if (!committed && staged) {
      try {
        const visible = fileStat(stage)
        if (visible && sameFile(staged, visible)) unlinkSync(stage)
      } catch { /* Leave an unverified staging path alone. */ }
    }
  }
}

export function workspaceFile(cwd: string | null | undefined, pluginId: string, effect: FileEffect): FileResult {
  try {
    const parts = effect.path.split('/')
    const scope = ['.bot', 'plugins', pluginId]
    const scoped = (segments: string[]) => scope.every((part, index) => segments[index] === part)
    if (!cwd || !isAbsolute(cwd) || parts.length <= scope.length || !scoped(parts) || parts.some((part) =>
      !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || /[\\:\x00-\x1f\x7f]/.test(part))) {
      throw new EffectDenied()
    }
    const root = realpathSync.native(cwd)
    if (root !== cwd) throw new EffectDenied()
    const path = join(root, ...parts)
    const parent = dirname(path)
    const canonical = realpathSync.native(parent)
    const stat = lstatSync(canonical)
    if (canonical !== parent || !scoped(relative(root, canonical).split(sep)) || !stat.isDirectory()) {
      throw new EffectDenied()
    }
    if (effect.op === 'fs.write' && Buffer.byteLength(effect.content) > workspaceFileLimit) throw new EffectLimit()
    // The OS anchors the helper's working directory. Relative operations cannot follow a swapped parent path.
    const target: Target = { parent, dev: stat.dev, ino: stat.ino, name: basename(path), effect }
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: parent, env: {}, timeout: 750, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      input: JSON.stringify(target), encoding: 'utf8',
    })
    if (child.error || child.status !== 0) throw new EffectDenied()
    const reply = JSON.parse(child.stdout) as Reply
    if (reply.ok) return reply.value
    if (reply.reason === 'conflict') throw new EffectConflict()
    if (reply.reason === 'limit') throw new EffectLimit()
    throw new EffectDenied()
  } catch (error) {
    if (error instanceof EffectConflict || error instanceof EffectLimit) throw error
    throw new EffectDenied()
  }
}

if (import.meta.main) {
  let reply: Reply
  try {
    reply = { ok: true, value: access(JSON.parse(readFileSync(0, 'utf8'))) }
  } catch (error) {
    const reason = error instanceof EffectConflict ? 'conflict' : error instanceof EffectLimit ? 'limit' : 'denied'
    reply = { ok: false, reason }
  }
  process.stdout.write(JSON.stringify(reply))
}
