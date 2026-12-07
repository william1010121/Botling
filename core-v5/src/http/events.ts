import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { streamSSE } from 'hono/streaming'
import type { NoteEvent } from './notes.ts'
import type { LiveFrame } from '../coordinator/turns.ts'
import { canRead, type Principal } from './remote/access.ts'

type Scope = { projectId: string; pluginId?: string; live: () => boolean; surface?: true }
type Listener = (projectId?: string, pluginId?: string, surface?: true) => void

export class Changes {
  readonly #listeners = new Set<Listener>()
  readonly #live = new Set<(frame: LiveFrame) => void>()
  readonly #notes = new Set<(event: NoteEvent) => void>()
  #scoped = 0

  publishNote = (event: NoteEvent) => { for (const listener of this.#notes) listener(event) }

  publish = (projectId?: string, pluginId?: string) => {
    for (const listener of this.#listeners) listener(projectId, pluginId)
  }

  publishLive = (frame: LiveFrame) => {
    for (const listener of this.#live) listener(frame)
  }

  publishSurface = (projectId: string) => {
    for (const listener of this.#listeners) listener(projectId, undefined, true)
  }

  stream(c: Context, principal: Principal, scope?: Scope, includeSurfaces = false, live = false) {
    if (scope && this.#scoped >= 32) throw new HTTPException(429)
    if (scope) this.#scoped++
    const response = streamSSE(c, async (stream) => {
      const pending = new Set<string>()
      const frames: { event: string; data: string }[] = []
      let refresh = false
      let plugins = false
      let wake: (() => void) | undefined
      // A refresh makes the client re-read snapshots, which hold everything queued so far: drop it all.
      const overflow = () => {
        pending.clear()
        frames.length = 0
        refresh = true
      }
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
        if (pending.size > 128) overflow()
        wake?.()
      }
      // Live frames are ordered per turn by seq; a client that falls 256 frames behind re-reads snapshots.
      const liveListener = (frame: LiveFrame) => {
        if (refresh || !canRead(principal, frame.projectId)) return
        frames.push({ event: "live", data: JSON.stringify(frame) })
        if (frames.length > 256) overflow()
        wake?.()
      }
      const noteListener = (event: NoteEvent) => {
        if (refresh) return
        frames.push({ event: 'note', data: JSON.stringify(event) })
        if (frames.length > 256) overflow()
        wake?.()
      }
      if (live && !scope && principal.kind === 'local') this.#notes.add(noteListener)
      this.#listeners.add(listener)
      if (live) this.#live.add(liveListener)
      stream.onAbort(() => wake?.())
      try {
        await stream.writeSSE({ event: 'ready', data: '{}' })
        while (!stream.aborted && (!scope || scope.live())) {
          if (!pending.size && !refresh && !plugins && !frames.length) {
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
          if (frames.length) {
            for (const frame of frames.splice(0)) await stream.writeSSE(frame)
            continue
          }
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
        this.#live.delete(liveListener)
        this.#notes.delete(noteListener)
        if (scope) this.#scoped--
      }
    })
    response.headers.set('Cache-Control', 'no-store')
    return response
  }
}
