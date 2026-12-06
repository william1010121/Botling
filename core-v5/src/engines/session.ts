import type { Attachment, EngineEvent, EngineSession, SessionOptions, TurnResult } from './adapter.ts'
import { within } from './process.ts'

type Emit = (event: EngineEvent) => void
type Active = {
  controller: AbortController
  begun: boolean
  done: Promise<TurnResult>
  cancel?: Promise<void>
}
type Turn = (prompt: string, emit: Emit, signal: AbortSignal, attachments: readonly Attachment[]) =>
  Promise<TurnResult>

export function session(id: string, run: Turn, cancel: () => Promise<void>, stop: () => Promise<void>): EngineSession {
  let stopped = false
  let unusable = false
  let active: Active | undefined

  function interrupt() {
    const turn = active
    if (!turn) return Promise.resolve()
    turn.controller.abort()
    if (!turn.begun) return turn.done.then(() => {})
    return turn.cancel ??= within(Promise.resolve().then(cancel).then(() => turn.done), 5_000)
      .then(() => {}, (error: unknown) => {
        unusable = true
        throw error
      })
  }

  return {
    id,
    interrupt,
    async stop() {
      stopped = true
      active?.controller.abort()
      await stop()
    },
    async turn(prompt, signal, emit, attachments = []) {
      if (stopped || unusable || active) throw new Error('Engine session unavailable')
      if (signal.aborted) {
        const result = { status: 'interrupted' } as const
        emit({ type: 'turnDone', result })
        return result
      }

      const controller = new AbortController()
      const abort = () => { void interrupt().catch(() => {}) }
      const done = Promise.resolve().then(async (): Promise<TurnResult> => {
        let result: TurnResult
        try {
          if (controller.signal.aborted) {
            result = { status: 'interrupted' }
          } else {
            turn.begun = true
            result = await run(prompt, emit, controller.signal, attachments)
            if (controller.signal.aborted) result = { status: 'interrupted' }
          }
        } catch {
          unusable = true
          result = { status: controller.signal.aborted ? 'interrupted' : 'failed' }
        } finally {
          controller.abort()
        }
        if (result.status === 'failed') emit({ type: 'error', message: 'Engine turn failed' })
        emit({ type: 'turnDone', result })
        return result
      })
      const turn: Active = { controller, done, begun: false }
      active = turn
      signal.addEventListener('abort', abort, { once: true })
      try {
        return await done
      } finally {
        await turn.cancel?.catch(() => {})
        active = undefined
        signal.removeEventListener('abort', abort)
      }
    },
  }
}

export async function approved(options: SessionOptions, id: string, prompt: string, signal: AbortSignal) {
  if (!id || !prompt || !options.approve || signal.aborted) return false
  try {
    const decision = await within(options.approve({ id, prompt: JSON.stringify(prompt.slice(0, 512)), signal }), 60_000)
    return !signal.aborted && decision === 'allow'
  } catch {
    return false
  }
}

// Some engines accept instructions only when opening a session. Keep this context turn-scoped there.
export function withSystemContext({ systemAppend }: SessionOptions) {
  return (prompt: string) => {
    if (!systemAppend) return prompt
    const context = systemAppend
    systemAppend = undefined
    return '[Plugin instructions and resources]\n' + context + '\n\n[Turn input]\n' + prompt
  }
}
