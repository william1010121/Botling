import { z } from 'zod'
import type { EngineAdapter, EngineEvent, SessionOptions, TurnResult } from './adapter.ts'
import { jsonRpc } from './jsonrpc.ts'
import { openProcess, processGroup } from './process.ts'
import { approved, session } from './session.ts'

const identity = z.string().min(1)
const threadResponse = z.object({ thread: z.object({ id: identity }) })
const turnResponse = z.object({ turn: z.object({ id: identity }) })
const correlated = z.object({ threadId: identity, turnId: identity }).passthrough()
const completion = z.object({ threadId: identity, turn: z.object({ id: identity, status: z.string() }) })
const tool = z.object({ item: z.object({ id: identity, type: z.enum([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
]), tool: z.string().optional() }) })
const usage = z.object({ tokenUsage: z.object({
  last: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
}) })
const review = correlated.extend({
  itemId: identity, command: z.string().nullable().optional(), grantRoot: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
})
const commandApproval = 'item/commandExecution/requestApproval'
const fileApproval = 'item/fileChange/requestApproval'

type Active = {
  id: PromiseWithResolvers<string | undefined>
  turnId?: string
  result: PromiseWithResolvers<TurnResult>
  signal: AbortSignal
  emit: (event: EngineEvent) => void
  text: string
  finalText?: string
}

export class CodexAdapter implements EngineAdapter {
  readonly engine = 'codex'
  readonly #cli: readonly [string, ...string[]]
  readonly #stopMs?: number

  constructor(cli: readonly [string, ...string[]] = ['codex', 'app-server', '--listen', 'stdio://'], stopMs?: number) {
    this.#cli = cli
    this.#stopMs = stopMs
  }

  start(options: SessionOptions) { return this.#connect(options) }
  resume(id: string, options: SessionOptions) { return this.#connect(options, identity.parse(id)) }

  async #connect(options: SessionOptions, resume?: string) {
    const cwd = options.cwd ?? process.cwd()
    const [command, ...args] = this.#cli
    const env = { ...process.env, BOTLING_MCP_BEARER: options.mcp?.token }
    const config = ['-c', 'features.multi_agent=false']
    if (options.mcp) config.push(
      '-c', 'mcp_servers.botling.url=' + JSON.stringify(options.mcp.url.href),
      '-c', 'mcp_servers.botling.bearer_token_env_var="BOTLING_MCP_BEARER"',
      '-c', 'mcp_servers.botling.required=true',
    )
    const group = processGroup(command, [...args, ...config], { cwd, env }, this.#stopMs)
    let id: string | undefined
    let active: Active | undefined

    const rpc = jsonRpc(group.child, (method, input) => {
      const turn = active
      if (!turn) return
      if (method === 'turn/started' || method === 'turn/completed') {
        const value = completion.safeParse(input).data
        if (!value || value.threadId !== id) return
        if (!turn.turnId && method === 'turn/started') {
          turn.turnId = value.turn.id
          turn.id.resolve(turn.turnId)
        }
        if (method !== 'turn/completed' || turn.turnId !== value.turn.id) return
        const status = value.turn.status
        turn.result.resolve(status === 'completed' ? { status, text: turn.finalText ?? turn.text } :
          { status: status === 'interrupted' ? status : 'failed' })
        return
      }

      const value = correlated.safeParse(input).data
      if (!value || value.threadId !== id || value.turnId !== turn.turnId) return
      if (method === 'item/agentMessage/delta' && typeof value.delta === 'string') {
        turn.text += value.delta
        turn.emit({ type: 'textDelta', text: value.delta })
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = tool.safeParse(value).data?.item
        if (item) turn.emit({ type: 'toolCall', id: item.id, name: item.tool ?? item.type,
          phase: method === 'item/started' ? 'started' : 'finished' })
        const assistant = z.object({ type: z.literal('agentMessage'), text: z.string() }).safeParse(value.item).data
        if (assistant && method === 'item/completed') turn.finalText = assistant.text
      } else if (method === 'thread/tokenUsage/updated') {
        const tokens = usage.safeParse(value).data?.tokenUsage.last
        if (tokens) turn.emit({ type: 'usage', ...tokens })
      }
    }, async (method, input) => {
      if (method !== commandApproval && method !== fileApproval) throw new Error('Unsupported Codex request')
      const turn = active
      const value = review.safeParse(input).data
      const prompt = method === commandApproval ? value?.command : value?.grantRoot ?? value?.reason
      if (!turn || !value || value.threadId !== id || value.turnId !== turn.turnId || !prompt) {
        return { decision: 'decline' }
      }
      const allow = await approved(options, value.itemId, prompt, turn.signal)
      return { decision: allow && active === turn ? 'accept' : 'decline' }
    })

    const threadId = await openProcess(group, async () => {
      await rpc.request('initialize', { clientInfo: { name: 'botling', version: '5' } })
      rpc.notify('initialized')
      const settings = { cwd, approvalPolicy: 'on-request', sandbox: 'read-only' }
      const response = await rpc.request(resume ? 'thread/resume' : 'thread/start',
        resume ? { ...settings, threadId: resume } : settings)
      const nativeId = threadResponse.parse(response).thread.id
      if (resume && nativeId !== resume) throw new Error('Wrong Codex thread')
      id = nativeId
      return nativeId
    })

    return session(threadId, async (prompt, emit, signal) => {
      const turn: Active = {
        id: Promise.withResolvers(), result: Promise.withResolvers(), signal, emit, text: '',
      }
      active = turn
      try {
        const response = await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: prompt }] })
        const turnId = turnResponse.parse(response).turn.id
        if (turn.turnId && turn.turnId !== turnId) throw new Error('Wrong Codex turn')
        turn.turnId = turnId
        turn.id.resolve(turnId)
        return await Promise.race([turn.result.promise, rpc.disconnected.then(() => {
          throw new Error('Codex disconnected during turn')
        })])
      } finally {
        turn.id.resolve(undefined)
        active = undefined
      }
    }, async () => {
      const turnId = await active?.id.promise
      if (turnId) await rpc.request('turn/interrupt', { threadId, turnId })
    }, group.stop)
  }
}
