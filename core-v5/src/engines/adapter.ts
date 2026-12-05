export const ENGINE_CAPABILITIES = {
  claude: { connector: '@anthropic-ai/claude-agent-sdk', available: false },
  agy: { connector: '@agentclientprotocol/sdk', available: false },
  codex: { connector: 'Codex App Server', available: false },
  mock: { connector: 'in-process', available: true },
} as const

export type Engine = keyof typeof ENGINE_CAPABILITIES

export type SessionOptions = {
  projectId: string
  role: 'coordinator' | 'worker'
  mcp?: { url: URL; tools: readonly string[] }
  skillDirectories?: readonly string[]
  approve?: (input: { id: string; prompt: string }) => Promise<'allow' | 'deny'>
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
