import { addAbortListener } from 'node:events'
import { homedir } from 'node:os'
import { processGroup, within } from '../engines/process.ts'

export type WatchResult = { ok: boolean; reason?: string }
export type Watch = (command: string, cwd: string, timeoutMs: number, signal: AbortSignal) => Promise<WatchResult>

function watchEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(BOTLING_|ELECTRON_|CLAUDECODE$|CLAUDE_CODE_MESSAGING_(SOCKET|TOKEN)$)/i.test(key)))
  const extra = [`${homedir()}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin']
  const path = (env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter(Boolean)
  return { ...env, HOME: env.HOME ?? homedir(), PATH: [...extra, ...path.filter((p) => !extra.includes(p))].join(':'),
    NO_COLOR: '1' }
}

export const runWatch: Watch = async (command, cwd, timeoutMs, signal) => {
  signal.throwIfAborted()
  const group = processGroup('/bin/sh', ['-c', command], { cwd, env: watchEnvironment() })
  const { child } = group
  let alert = false
  let timedOut = false
  // Drain both pipes and detect line starts without retaining command output or secrets.
  for (const pipe of [child.stdout, child.stderr]) {
    let prefix = 0
    pipe.on('data', (chunk: Buffer) => {
      if (alert) return
      for (const byte of chunk) {
        if (byte === 10) { prefix = 0; continue }
        if (prefix < 0 || byte !== 'ALERT'.charCodeAt(prefix)) { prefix = -1; continue }
        if (++prefix === 5) { alert = true; break }
      }
    })
  }
  const stop = Promise.withResolvers<void>()
  const timeout = setTimeout(() => {
    timedOut = true
    stop.resolve()
  }, timeoutMs)
  const abort = addAbortListener(signal, () => stop.resolve())
  const output = Promise.withResolvers<void>()
  child.once('close', () => output.resolve())
  try {
    await Promise.race([group.exit, output.promise, stop.promise])
    await group.stop()
    if (!signal.aborted && !timedOut) await within(output.promise, 1_000)
    if (timedOut) return { ok: false, reason: 'timed out' }
    if (child.exitCode !== 0) return { ok: false, reason: child.exitCode === null ? 'did not finish' :
      `exit code ${child.exitCode}` }
    if (alert) return { ok: false, reason: 'ALERT line' }
    return { ok: true }
  } finally {
    child.stdout.destroy()
    child.stderr.destroy()
    clearTimeout(timeout)
    abort[Symbol.dispose]()
  }
}
