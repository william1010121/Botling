import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { imageMime } from './prompt-files.ts'
import { z } from 'zod'
import { efforts, type EngineAdapter, type EngineEvent, type EngineModel, type SessionOptions,
  type TurnResult } from './adapter.ts'
import { jsonRpc } from './jsonrpc.ts'
import { openProcess, processGroup } from './process.ts'
import { approved, session, withSystemContext } from './session.ts'

const identity = z.string().min(1)
const modelPage = z.object({
  data: z.array(z.object({
    model: identity, displayName: identity,
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })).default([]),
  })),
  nextCursor: identity.nullish(),
})
const threadResponse = z.object({ thread: z.object({ id: identity }) })
const turnResponse = z.object({ turn: z.object({ id: identity }) })
const correlated = z.object({ threadId: identity, turnId: identity }).passthrough()
const completion = z.object({ threadId: identity, turn: z.object({ id: identity, status: z.string() }) })
const tool = z.object({ item: z.object({ id: identity, type: z.enum([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
]), tool: z.string().optional(), command: z.string().optional().catch(undefined),
  query: z.string().optional().catch(undefined), status: z.string().optional().catch(undefined),
  exitCode: z.number().nullish().catch(undefined) }) })
const usage = z.object({ tokenUsage: z.object({
  modelContextWindow: z.int().positive().nullish(),
  last: z.object({
    inputTokens: z.int().nonnegative(), outputTokens: z.int().nonnegative(),
    cachedInputTokens: z.int().nonnegative().optional(), totalTokens: z.int().nonnegative().optional(),
  }),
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

  async models(cwd?: string): Promise<EngineModel[]> {
    const [command, ...args] = this.#cli
    const group = processGroup(command, args, { cwd }, this.#stopMs)
    const rpc = jsonRpc(group.child, () => {}, async () => { throw new Error('Unsupported discovery request') })
    try {
      return await openProcess(group, async () => {
        await this.#initialize(rpc)
        const models = new Map<string, EngineModel>()
        let cursor: string | null | undefined
        for (let page = 0; page < 10; page++) {
          const result = modelPage.parse(await rpc.request('model/list', { limit: 100, includeHidden: false, cursor }))
          for (const row of result.data) models.set(row.model, { id: row.model, name: row.displayName,
            efforts: efforts.filter((level) => level !== 'max' &&
              row.supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === level)) })
          cursor = result.nextCursor
          if (!cursor || models.size >= 200) return [...models.values()].slice(0, 200)
        }
        throw new Error('Model catalog pagination exceeded its limit')
      })
    } finally {
      await group.stop()
    }
  }

  async #initialize(rpc: ReturnType<typeof jsonRpc>) {
    await rpc.request('initialize', { clientInfo: { name: 'botling', version: '5' } })
    rpc.notify('initialized')
  }

  async #connect(options: SessionOptions, resume?: string) {
    const cwd = options.cwd ?? process.cwd()
    const [command, ...args] = this.#cli
    const env = { ...process.env, BOTLING_MCP_TOKEN: options.mcp?.token }
    const config = ['-c', 'features.multi_agent=false']
    if (options.mcp) config.push(
      '-c', 'mcp_servers.botling.url=' + JSON.stringify(options.mcp.url.href),
      '-c', 'mcp_servers.botling.bearer_token_env_var="BOTLING_MCP_TOKEN"',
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
          phase: method === 'item/started' ? 'started' : 'finished', detail: item.command ?? item.query,
          failed: method === 'item/completed' && ((item.status !== undefined && item.status !== 'completed') ||
            (typeof item.exitCode === 'number' && item.exitCode !== 0)) })
        const assistant = z.object({ type: z.literal('agentMessage'), text: z.string() }).safeParse(value.item).data
        if (assistant && method === 'item/completed') turn.finalText = assistant.text
      } else if (method === 'thread/tokenUsage/updated') {
        const tokens = usage.safeParse(value).data?.tokenUsage
        if (tokens) {
          const { inputTokens, outputTokens, cachedInputTokens, totalTokens } = tokens.last
          turn.emit({ type: 'usage', inputTokens, outputTokens, cacheReadTokens: cachedInputTokens,
            contextUsed: totalTokens, contextLimit: tokens.modelContextWindow ?? undefined })
        }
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
      await this.#initialize(rpc)
      const sandbox = options.permissionMode === 'full' ? 'danger-full-access' :
        options.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only'
      const settings = { cwd, approvalPolicy: options.permissionMode === 'full' ? 'never' : 'on-request',
        sandbox, model: options.model }
      const response = await rpc.request(resume ? 'thread/resume' : 'thread/start',
        resume ? { ...settings, threadId: resume } : settings)
      const nativeId = threadResponse.parse(response).thread.id
      if (resume && nativeId !== resume) throw new Error('Wrong Codex thread')
      id = nativeId
      return nativeId
    })

    const withContext = withSystemContext(options)
    return session(threadId, async (prompt, emit, signal, attachments) => {
      const turn: Active = {
        id: Promise.withResolvers(), result: Promise.withResolvers(), signal, emit, text: '',
      }
      active = turn
      prompt = withContext(prompt)
      let directory: string | undefined
      try {
        const input: Array<{ type: 'text'; text: string } | { type: 'localImage'; path: string }> =
          prompt ? [{ type: 'text', text: prompt }] : []
        if (attachments.length) directory = mkdtempSync(join(tmpdir(), 'botling-input-'))
        for (const [index, attachment] of attachments.entries()) {
          const image = imageMime(attachment.mimeType)
          const extension = image?.split('/')[1] ?? (attachment.mimeType === 'application/pdf' ? 'pdf' : 'txt')
          const path = join(directory!, index + '.' + extension)
          writeFileSync(path, attachment.bytes, { mode: 0o600, flag: 'wx' })
          if (image) input.push({ type: 'localImage', path })
          else input.push({ type: 'text', text: 'Attached file ' + JSON.stringify(attachment.name) + ' at ' +
            JSON.stringify(path) })
        }
        const response = await rpc.request('turn/start', { threadId, input,
          model: options.model, effort: options.effort })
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
        if (directory) rmSync(directory, { recursive: true, force: true })
      }
    }, async () => {
      const turnId = await active?.id.promise
      if (turnId) await rpc.request('turn/interrupt', { threadId, turnId })
    }, group.stop)
  }
}
