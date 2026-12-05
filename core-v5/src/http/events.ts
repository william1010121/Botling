import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { streamSSE } from 'hono/streaming'
import { canRead, type Principal } from './remote/access.ts'

type Scope = { projectId: string; pluginId?: string; live: () => boolean; surface?: true }
type Listener = (projectId?: string, pluginId?: string, surface?: true) => void

export class Changes {
  readonly #listeners = new Set<Listener>()
  #scoped = 0

  publish = (projectId?: string, pluginId?: string) => {
    for (const listener of this.#listeners) listener(projectId, pluginId)
  }

  publishSurface = (projectId: string) => {
    for (const listener of this.#listeners) listener(projectId, undefined, true)
  }

  stream(c: Context, principal: Principal, scope?: Scope, includeSurfaces = false) {
    if (scope && this.#scoped >= 32) throw new HTTPException(429)
    if (scope) this.#scoped++
    const response = streamSSE(c, async (stream) => {
      const pending = new Set<string>()
      let refresh = false
      let plugins = false
      let wake: (() => void) | undefined
      const listener: Listener = (id, pluginId, surface) => {
        if (surface && !scope?.surface && !includeSurfaces) return
        if (scope) {
          if (!scope.live()) { wake?.(); return }
          if (id !== scope.projectId || (!scope.surface && pluginId !== undefined && pluginId !== scope.pluginId)) {
            return
          }
        }
        if (id === undefined) {
          if (principal.kind === 'local') {
            plugins = true
            wake?.()
          }
          return
        }
        if ((principal.kind === 'remote' && pluginId !== undefined) || !canRead(principal, id) || refresh) return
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
        while (!stream.aborted && (!scope || scope.live())) {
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
          if (stream.aborted || (scope && !scope.live()) ||
            (principal.kind === 'remote' && Date.now() >= principal.expiresAt)) break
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
        if (scope) this.#scoped--
      }
    })
    response.headers.set('Cache-Control', 'no-store')
    return response
  }
}
