import type { Engine, EngineAdapter } from './adapter.ts'
import { AgyAdapter } from './agy.ts'
import { ClaudeAdapter } from './claude.ts'
import { CodexAdapter } from './codex.ts'
import { MockEngineAdapter } from './mock.ts'

export const ENGINE_CAPABILITIES = {
  claude: { connector: '@anthropic-ai/claude-agent-sdk', toolTransport: 'mcp-http', toolApproval: true },
  codex: { connector: 'Codex App Server', toolTransport: 'mcp-http', toolApproval: true },
  agy: { connector: '@agentclientprotocol/sdk', toolTransport: 'mcp-stdio', toolApproval: true },
  mock: { connector: 'in-process', toolTransport: null, toolApproval: false },
} as const satisfies Record<Engine, object>

export function engineRegistry(overrides: readonly EngineAdapter[] = []): ReadonlyMap<Engine, EngineAdapter> {
  const adapters = [new ClaudeAdapter(), new CodexAdapter(), new AgyAdapter(), new MockEngineAdapter(), ...overrides]
  return new Map(adapters.map((adapter) => [adapter.engine, adapter]))
}
