import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import { within } from './process.ts'

const id = z.union([z.number().int(), z.string()])
const frame = z.union([
  z.object({ method: z.string(), id: id.optional(), params: z.unknown().optional() }),
  z.object({ id, result: z.unknown() }).refine((value) => Object.hasOwn(value, 'result')),
  z.object({ id, error: z.object({ code: z.number() }) }),
])
const maxFrame = 8 * 1024 * 1024

export function jsonRpc(child: ChildProcessWithoutNullStreams, notification: (method: string, data: unknown) => void,
  serverRequest: (method: string, data: unknown) => Promise<unknown>) {
  let next = 0
  let closed = false
  const pending = new Map<number, PromiseWithResolvers<unknown>>()
  const disconnect = Promise.withResolvers<void>()
  const decoder = new StringDecoder('utf8')
  let remainder = ''
  let bytes = 0

  function close() {
    if (closed) return
    closed = true
    disconnect.resolve()
    for (const waiter of pending.values()) waiter.reject(new Error('Codex connection closed'))
    pending.clear()
  }

  function write(value: object) {
    if (closed || !child.stdin.writable) throw new Error('Codex connection closed')
    const line = JSON.stringify(value)
    if (Buffer.byteLength(line) > maxFrame) throw new Error('Codex request exceeds frame limit')
    child.stdin.write(line + '\n')
  }

  function receive(line: string) {
    if (!line.trim()) return
    const message = frame.parse(JSON.parse(line))
    if ('method' in message) {
      const { id, method, params } = message
      if (id === undefined) notification(method, params)
      else void Promise.resolve().then(() => serverRequest(method, params)).then(
        (result) => write({ id, result }),
        () => write({ id, error: { code: -32601, message: 'Request unavailable' } }),
      ).catch(close)
    } else if (typeof message.id === 'number') {
      const waiter = pending.get(message.id)
      if ('result' in message) waiter?.resolve(message.result)
      else waiter?.reject(new Error('Codex request refused'))
    }
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (closed) return
    try {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start)
        const end = newline < 0 ? chunk.length : newline
        bytes += end - start
        if (bytes > maxFrame) throw new Error('Oversized Codex response')
        remainder += decoder.write(chunk.subarray(start, end))
        if (newline < 0) break
        receive(remainder + decoder.end())
        remainder = ''
        bytes = 0
        start = end + 1
      }
    } catch {
      close()
    }
  })
  child.stdout.once('end', close)
  child.stdout.once('error', close)
  child.stdin.once('error', close)
  child.once('exit', close)
  child.once('error', close)

  return {
    close,
    disconnected: disconnect.promise,
    notify: (method: string, params?: object) => write({ method, params }),
    async request(method: string, params: object) {
      const id = ++next
      const waiter = Promise.withResolvers<unknown>()
      pending.set(id, waiter)
      try {
        write({ id, method, params })
        return await within(waiter.promise, 15_000)
      } finally {
        pending.delete(id)
      }
    },
  }
}
