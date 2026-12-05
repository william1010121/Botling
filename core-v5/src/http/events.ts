import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { canRead, type Principal } from './remote/access.ts'

export class Changes {
  readonly #listeners = new Set<(projectId?: string) => void>()

  publish = (projectId?: string) => {
    for (const listener of this.#listeners) listener(projectId)
  }

  stream(c: Context, principal: Principal) {
    const response = streamSSE(c, async (stream) => {
      const pending = new Set<string>()
      let refresh = false
      let plugins = false
      let wake: (() => void) | undefined
      const listener = (id?: string) => {
        if (id === undefined) {
          if (principal.kind === 'local') {
            plugins = true
            wake?.()
          }
          return
        }
        if (!canRead(principal, id) || refresh) return
        pending.add(id)
        if (pending.size > 128) {
          pending.clear()
          refresh = true
        }
        wake?.()
      }
      this.#listeners.add(listener)
      stream.onAbort(() => wake?.())
      try {
        await stream.writeSSE({ event: 'ready', data: '{}' })
        while (!stream.aborted) {
          if (!pending.size && !refresh && !plugins) {
            const delay = principal.kind === 'local' ? 15_000 :
              Math.min(15_000, Math.max(0, principal.expiresAt - Date.now()))
            const idle = new Promise<void>((resolve) => { wake = resolve })
            const timer = setTimeout(() => wake?.(), delay)
            try {
              await idle
            } finally {
              clearTimeout(timer)
            }
          }
          wake = undefined
          if (stream.aborted || (principal.kind === 'remote' && Date.now() >= principal.expiresAt)) break
          if (plugins) {
            plugins = false
            await stream.writeSSE({ event: 'plugins', data: '{}' })
            continue
          }
          const projectIds = [...pending]
          pending.clear()
          const event = refresh ? 'refresh' : projectIds.length ? 'changed' : 'heartbeat'
          refresh = false
          await stream.writeSSE({ event, data: JSON.stringify({ projectIds }) })
        }
      } finally {
        this.#listeners.delete(listener)
      }
    })
    response.headers.set('Cache-Control', 'no-store')
    return response
  }
}
