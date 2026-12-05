import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

export class ExitUnconfirmed extends Error {
  constructor() { super('Engine process group exit was not confirmed') }
}

export async function within<T>(operation: Promise<T>, ms: number, error = new Error('Engine operation timed out')) {
  const timer = new AbortController()
  try {
    return await Promise.race([operation, delay(ms, undefined, { signal: timer.signal }).then(() => { throw error })])
  } finally {
    timer.abort()
  }
}

export function processGroup(command: string, args: readonly string[], options: Pick<SpawnOptions, 'cwd' | 'env'>,
  stopMs = 4_000) {
  if (process.platform === 'win32') throw new Error('Engine process groups require a POSIX host')
  const child: ChildProcessWithoutNullStreams = spawn(command, args, { ...options, detached: true })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  let exited = false
  const exit = Promise.withResolvers<void>()
  const confirmExit = () => {
    exited = true
    exit.resolve()
  }
  child.once('exit', confirmExit)
  child.on('error', () => { if (child.pid === undefined) confirmExit() })
  const pid = child.pid
  let confirmed = false
  let retiring: Promise<void> | undefined
  function signalGroup(signal: NodeJS.Signals | 0) {
    if (!pid) return false
    try {
      process.kill(-pid, signal)
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
      throw new ExitUnconfirmed()
    }
  }

  async function retire() {
    const deadline = performance.now() + stopMs
    const forceAt = deadline - stopMs / 2
    let forced = false
    child.stdin.end()
    while (true) {
      if (exited && !signalGroup(0)) {
        confirmed = true
        return
      }
      if (performance.now() >= deadline) throw new ExitUnconfirmed()
      if (!forced && performance.now() >= forceAt) {
        forced = true
        signalGroup('SIGKILL')
      }
      await delay(Math.min(20, Math.max(1, deadline - performance.now())))
    }
  }

  return {
    child, exit: exit.promise,
    stop: () => confirmed ? Promise.resolve() : retiring ??= retire().finally(() => { retiring = undefined }),
  }
}

export async function openProcess<T>(group: ReturnType<typeof processGroup>, initialize: () => Promise<T>) {
  try {
    return await within(Promise.race([
      initialize(),
      group.exit.then(() => { throw new Error('Engine exited during startup') }),
    ]), 30_000)
  } catch {
    await group.stop()
    throw new Error('Engine session could not be initialized')
  }
}
