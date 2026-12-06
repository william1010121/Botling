export const engines = ['claude', 'codex', 'agy', 'mock'] as const
export type Engine = typeof engines[number]
export const permissionModes = ['ask', 'workspace-write', 'full'] as const
export type PermissionMode = typeof permissionModes[number]
export type Attachment = { name: string; mimeType: string; bytes: Buffer }

export type Role = 'coordinator' | 'worker'

export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = typeof efforts[number]
export type EngineChoice = { model?: string; effort?: Effort }
export type EngineModel = { id: string; name: string; efforts: Effort[] }

export type SessionOptions = EngineChoice & {
  projectId: string
  role: Role
  cwd?: string
  permissionMode?: PermissionMode
  systemAppend?: string
  mcp?: { url: URL; token: string }
  approve?: (input: { id: string; prompt: string; signal: AbortSignal }) => Promise<'allow' | 'deny'>
}

export type TurnResult =
  | { status: 'completed'; text: string }
  | { status: 'interrupted' | 'failed' }

export type UsageEvent = {
  type: 'usage'
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  contextUsed?: number
  contextLimit?: number
}

export type EngineEvent =
  | { type: 'textDelta'; text: string }
  | { type: 'toolCall'; id: string; name: string; phase: 'started' | 'finished'; detail?: string; failed?: boolean }
  | UsageEvent
  | { type: 'error'; message: string }
  | { type: 'turnDone'; result: TurnResult }

/** One tool call of a turn, as live clients and the persisted reply see it. */
export type Step = { id: string; name: string; detail?: string; status: 'running' | 'done' | 'failed' }

/** A short line naming what a tool call works on (its command, path, pattern or URL). */
export function stepDetail(input: unknown) {
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return undefined
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description']) {
    const value: unknown = Object.hasOwn(input, key) ? Reflect.get(input, key) : undefined
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

export interface EngineSession {
  readonly id: string
  turn(prompt: string, signal: AbortSignal, emit: (event: EngineEvent) => void,
    attachments?: readonly Attachment[]): Promise<TurnResult>
  interrupt(): Promise<void>
  /** Resolves after the session and its child processes have exited. */
  stop(): Promise<void>
}

export interface EngineAdapter {
  readonly engine: Engine
  models?(cwd?: string): Promise<EngineModel[]>
  start(options: SessionOptions): Promise<EngineSession>
  resume(id: string, options: SessionOptions): Promise<EngineSession>
}
