import { randomUUID } from 'node:crypto'
import type { EngineAdapter, EngineSession, SessionOptions, TurnResult } from './adapter.ts'

import { withSystemContext } from './session.ts'

type Execute = (prompt: string, signal: AbortSignal) => string | Promise<string>

export class MockEngineAdapter implements EngineAdapter {
  readonly engine = 'mock'
  readonly #execute: Execute

  constructor(execute: Execute = (prompt) => `Mock report: ${prompt}`) {
    this.#execute = execute
  }

  async start(options: SessionOptions) {
    return this.resume(randomUUID(), options)
  }

  async resume(id: string, options: SessionOptions): Promise<EngineSession> {
    const withContext = withSystemContext(options)
    let stopped = false
    let active: { controller: AbortController; done: Promise<TurnResult> } | undefined
    return {
      id,
      turn: async (prompt, signal, emit) => {
        if (stopped || active) throw new Error('Session unavailable')
        const controller = new AbortController()
        const combined = AbortSignal.any([signal, controller.signal])
        const done = Promise.resolve().then(async (): Promise<TurnResult> => {
          let result: TurnResult
          try {
            const text = combined.aborted ? '' : await this.#execute(withContext(prompt), combined)
            result = combined.aborted ? { status: 'interrupted' } : { status: 'completed', text }
          } catch {
            result = { status: combined.aborted ? 'interrupted' : 'failed' }
          }
          if (result.status === 'completed') emit({ type: 'textDelta', text: result.text })
          emit({ type: 'turnDone', result })
          return result
        })
        active = { controller, done }
        try {
          return await done
        } finally {
          active = undefined
        }
      },
      async interrupt() {
        active?.controller.abort()
        await active?.done
      },
      async stop() {
        stopped = true
        active?.controller.abort()
        await active?.done
      },
    }
  }
}
