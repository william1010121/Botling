export const engines = ['claude', 'codex', 'agy', 'mock'] as const
export type Engine = typeof engines[number]
export type Role = 'coordinator' | 'worker'

export type SessionOptions = {
  projectId: string
  role: Role
  cwd?: string
  mcp?: { url: URL; token: string }
  approve?: (input: { id: string; prompt: string; signal: AbortSignal }) => Promise<'allow' | 'deny'>
}

export type TurnResult =
  | { status: 'completed'; text: string }
  | { status: 'interrupted' | 'failed' }

export type EngineEvent =
  | { type: 'textDelta'; text: string }
  | { type: 'toolCall'; id: string; name: string; phase: 'started' | 'finished' }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'error'; message: string }
  | { type: 'turnDone'; result: TurnResult }

export interface EngineSession {
  readonly id: string
  turn(prompt: string, signal: AbortSignal, emit: (event: EngineEvent) => void): Promise<TurnResult>
  interrupt(): Promise<void>
  /** Resolves after the session and its child processes have exited. */
  stop(): Promise<void>
}

export interface EngineAdapter {
  readonly engine: Engine
  start(options: SessionOptions): Promise<EngineSession>
  resume(id: string, options: SessionOptions): Promise<EngineSession>
}
