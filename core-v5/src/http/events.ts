import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { canRead, type Principal } from './remote/access.ts'

export class Changes {
  readonly #listeners = new Set<(projectId: string) => void>()

  publish = (projectId: string) => {
    for (const listener of this.#listeners) listener(projectId)
  }

  stream(c: Context, principal: Principal) {
    const response = streamSSE(c, async (stream) => {
      const pending = new Set<string>()
      let refresh = false
      let wake: (() => void) | undefined
      const listener = (id: string) => {
        if (!canRead(principal, id) || refresh) return
        pending.add(id)
        if (pending.size > 128) {
          pending.clear()
          refresh = true
        }
        wake?.()
      }
      this.#listeners.add(listener)
      const heartbeat = setInterval(() => wake?.(), 15_000)
      stream.onAbort(() => wake?.())
      try {
        await stream.writeSSE({ event: 'ready', data: '{}' })
        while (!stream.aborted && (principal.kind === 'local' || Date.now() < principal.expiresAt)) {
          if (!pending.size && !refresh) await new Promise<void>((resolve) => { wake = resolve })
          wake = undefined
          if (stream.aborted || (principal.kind === 'remote' && Date.now() >= principal.expiresAt)) break
          const projectIds = [...pending]
          pending.clear()
          const event = refresh ? 'refresh' : projectIds.length ? 'changed' : 'heartbeat'
          refresh = false
          await stream.writeSSE({ event, data: JSON.stringify({ projectIds }) })
        }
      } finally {
        this.#listeners.delete(listener)
        clearInterval(heartbeat)
      }
    })
    response.headers.set('Cache-Control', 'no-store')
    return response
  }
}
