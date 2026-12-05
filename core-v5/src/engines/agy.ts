import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type McpServer } from '@agentclientprotocol/sdk'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { EngineAdapter, EngineEvent, SessionOptions } from './adapter.ts'
import { openProcess, processGroup } from './process.ts'
import { approved, session } from './session.ts'

type Active = {
  emit: (event: EngineEvent) => void
  signal: AbortSignal
  tools: Map<string, string>
  text: string
}

export class AgyAdapter implements EngineAdapter {
  readonly engine = 'agy'
  readonly #cli: readonly [string, ...string[]]
  readonly #stopMs?: number

  constructor(cli: readonly [string, ...string[]] = ['agy', 'acp', '--sandbox'], stopMs?: number) {
    this.#cli = cli
    this.#stopMs = stopMs
  }

  start(options: SessionOptions) { return this.#connect(options) }
  resume(id: string, options: SessionOptions) { return this.#connect(options, z.string().min(1).parse(id)) }

  async #connect(options: SessionOptions, resume?: string) {
    const cwd = options.cwd ?? process.cwd()
    const [command, ...args] = this.#cli
    const group = processGroup(command, args, { cwd }, this.#stopMs)
    let id: string | undefined
    let active: Active | undefined
    const output = group.child.stdout.iterator()
    const stdout = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = await output.next()
        if (chunk.done) controller.close()
        else controller.enqueue(chunk.value)
      },
      async cancel() { await output.return?.() },
    })
    const connection = new ClientApp()
      .onRequest('session/request_permission', async ({ params, signal }) => {
        const { sessionId, toolCall, options: choices } = params
        const turn = active
        const allowOnce = choices.find((choice) => choice.kind === 'allow_once' && choice.optionId)
        const rejectOnce = choices.find((choice) => choice.kind === 'reject_once' && choice.optionId)
        if (!turn || !id || sessionId !== id) return { outcome: { outcome: 'cancelled' } }
        const scope = AbortSignal.any([turn.signal, signal])
        const allow = allowOnce && await approved(options, toolCall.toolCallId, toolCall.title ?? '', scope)
        const selected = allow && active === turn ? allowOnce : rejectOnce
        return { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } }
      })
      .onNotification('session/update', ({ params: { sessionId, update } }) => {
        const turn = active
        if (!turn || sessionId !== id) return
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          turn.text += update.content.text
          turn.emit({ type: 'textDelta', text: update.content.text })
        } else if (update.sessionUpdate === 'tool_call') {
          turn.tools.set(update.toolCallId, update.title)
          turn.emit({ type: 'toolCall', id: update.toolCallId, name: update.title, phase: 'started' })
          if (update.status === 'completed' || update.status === 'failed') {
            turn.tools.delete(update.toolCallId)
            turn.emit({ type: 'toolCall', id: update.toolCallId, name: update.title, phase: 'finished' })
          }
        } else if (update.sessionUpdate === 'tool_call_update' &&
          (update.status === 'completed' || update.status === 'failed')) {
          const name = turn.tools.get(update.toolCallId)
          if (turn.tools.delete(update.toolCallId) && name !== undefined) {
            turn.emit({ type: 'toolCall', id: update.toolCallId, name, phase: 'finished' })
          }
        }
      }).connect(ndJsonStream(Writable.toWeb(group.child.stdin), stdout))
    const { agent } = connection
    const sessionId = await openProcess(group, async () => {
      const init = await agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'botling', version: '5' }, clientCapabilities: {},
      })
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('Unsupported ACP version')
      if (resume && !init.agentCapabilities?.loadSession) throw new Error('ACP session load unavailable')
      const mcpServers: McpServer[] = options.mcp ? [{
        name: 'botling', command: process.execPath,
        args: [fileURLToPath(new URL('../mcp/stdio.ts', import.meta.url))],
        env: [
          { name: 'BOTLING_MCP_URL', value: options.mcp.url.href },
          { name: 'BOTLING_MCP_BEARER', value: options.mcp.token },
        ],
      }] : []
      if (resume) {
        await agent.request('session/load', { sessionId: resume, cwd, mcpServers })
        id = resume
      } else {
        const result = await agent.request('session/new', { cwd, mcpServers })
        id = z.string().min(1).parse(result.sessionId)
      }
      return id
    })

    return session(sessionId, async (prompt, emit, signal) => {
      const turn: Active = { emit, signal, tools: new Map(), text: '' }
      active = turn
      try {
        const response = await Promise.race([
          agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }),
          group.exit.then(() => { throw new Error('ACP process exited during turn') }),
        ])
        if (response.stopReason === 'cancelled') return { status: 'interrupted' }
        if (response.stopReason !== 'end_turn') return { status: 'failed' }
        return { status: 'completed', text: turn.text }
      } finally {
        active = undefined
      }
    }, () => agent.notify('session/cancel', { sessionId }), group.stop)
  }
}
