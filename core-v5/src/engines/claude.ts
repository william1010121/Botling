import { query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { attachmentText, imageMime } from './prompt-files.ts'
import { stepDetail, type Attachment, type EngineAdapter, type EngineEvent, type EngineModel, type SessionOptions,
  type TurnResult } from './adapter.ts'
import { ExitUnconfirmed, openProcess, processGroup, within } from './process.ts'
import { approved, session } from './session.ts'

type Content = SDKUserMessage['message']['content']

function userContent(text: string, attachments: readonly Attachment[]): Content {
  if (!attachments.length) return text
  const content: Exclude<Content, string> = text ? [{ type: 'text', text }] : []
  for (const file of attachments) {
    const image = imageMime(file.mimeType)
    if (image) content.push({ type: 'image',
      source: { type: 'base64', media_type: image, data: file.bytes.toString('base64') } })
    else if (file.mimeType === 'application/pdf') content.push({ type: 'document', title: file.name,
      source: { type: 'base64', media_type: 'application/pdf', data: file.bytes.toString('base64') } })
    else content.push({ type: 'text', text: attachmentText(file) })
  }
  return content
}

type Active = {
  emit: (event: EngineEvent) => void
  signal: AbortSignal
  tools: Map<string, string>
  result: PromiseWithResolvers<TurnResult>
  streamed: boolean
}

function translate(message: SDKMessage, turn: Active) {
  const { emit, tools } = turn
  if (message.type === 'stream_event' && !message.parent_tool_use_id) {
    const event = message.event
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      turn.streamed = true
      emit({ type: 'textDelta', text: event.delta.text })
    }
  } else if (message.type === 'assistant') {
    for (const block of message.message.content) {
      if (block.type === 'tool_use' && !tools.has(block.id)) {
        tools.set(block.id, block.name)
        emit({ type: 'toolCall', id: block.id, name: block.name, phase: 'started', detail: stepDetail(block.input) })
      }
    }
  } else if (message.type === 'user' && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type !== 'tool_result') continue
      const name = tools.get(block.tool_use_id)
      if (tools.delete(block.tool_use_id) && name !== undefined) {
        emit({ type: 'toolCall', id: block.tool_use_id, name, phase: 'finished', failed: block.is_error === true })
      }
    }
  } else if (message.type === 'result') {
    emit({ type: 'usage', inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? undefined,
      cacheWriteTokens: message.usage.cache_creation_input_tokens ?? undefined })
    if (message.subtype !== 'success' || message.is_error) {
      turn.result.resolve({ status: 'failed' })
    } else {
      if (!turn.streamed && message.result) emit({ type: 'textDelta', text: message.result })
      turn.result.resolve({ status: 'completed', text: message.result })
    }
  }
}

export class ClaudeAdapter implements EngineAdapter {
  readonly engine = 'claude'
  readonly #query: typeof query
  readonly #stopMs?: number

  constructor(sdkQuery = query, stopMs?: number) {
    this.#query = sdkQuery
    this.#stopMs = stopMs
  }

  start(options: SessionOptions) { return this.#connect(options, randomUUID(), false) }
  resume(id: string, options: SessionOptions) { return this.#connect(options, z.uuid().parse(id), true) }

  async models(cwd?: string) {
    let models: EngineModel[] = []
    const probe = await this.#connect({ cwd, projectId: '', role: 'worker' }, randomUUID(), false, async (sdk) => {
      models = (await sdk.supportedModels()).slice(0, 200).map((item) => ({
        id: item.value, name: item.displayName, efforts: item.supportedEffortLevels ?? [],
      }))
    })
    await probe.stop()
    return models
  }

  async #connect(options: SessionOptions, id: string, resume: boolean,
    discover?: (sdk: ReturnType<typeof query>) => Promise<void>) {
    let group: ReturnType<typeof processGroup> | undefined
    let active: Active | undefined
    let next = Promise.withResolvers<Content | undefined>()
    let closing = false
    let disconnected = false
    async function* input(): AsyncGenerator<SDKUserMessage> {
      while (!closing) {
        const content = await next.promise
        if (closing || content === undefined) return
        next = Promise.withResolvers()
        yield { type: 'user', session_id: id, parent_tool_use_id: null, message: { role: 'user', content } }
      }
    }

    try {
      const sdk = this.#query({ prompt: input(), options: {
        cwd: options.cwd,
        model: options.model,
        effort: options.effort,
        ...(discover && { persistSession: false, tools: [], settings: { disableAllHooks: true } }),
        ...(resume ? { resume: id } : discover ? {} : { sessionId: id }),
        includePartialMessages: true,
        permissionMode: options.permissionMode === 'full' ? 'bypassPermissions' :
          options.permissionMode === 'workspace-write' ? 'acceptEdits' : 'default',
        allowDangerouslySkipPermissions: options.permissionMode === 'full',
        settingSources: [],
        systemPrompt: options.systemAppend,
        disallowedTools: ['Agent', 'Task'],
        strictMcpConfig: true,
        mcpServers: options.mcp ? { botling: {
          type: 'http', url: options.mcp.url.href, headers: { Authorization: 'Bearer ' + options.mcp.token },
        } } : {},
        spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
          if (closing || group) throw new Error('Unexpected Claude launch')
          group = processGroup(command, args, { cwd, env }, this.#stopMs)
          return group.child
        },
        canUseTool: async (name, toolInput, details) => {
          const turn = active
          const signal = turn && AbortSignal.any([turn.signal, details.signal])
          const allow = signal && await approved(options, details.toolUseID, details.title ?? name, signal)
          return allow && active === turn ? { behavior: 'allow', updatedInput: toolInput } :
            { behavior: 'deny', message: 'Tool approval unavailable' }
        },
      } })
      const reader = (async () => {
        try {
          for await (const message of sdk) {
            if (!discover && 'session_id' in message && message.session_id !== id) {
              throw new Error('Wrong Claude session')
            }
            if (active) translate(message, active)
          }
        } finally {
          disconnected = true
          active?.result.reject(new Error('Claude disconnected during turn'))
        }
      })()
      void reader.catch(() => {})
      const initialize = async () => {
        await sdk.initializationResult()
        await discover?.(sdk)
      }
      if (group) await openProcess(group, initialize)
      else await within(initialize(), 30_000)
      if (!group || disconnected) throw new Error('Claude did not launch a session')
      const managed = group
      return session(id, async (prompt, emit, signal, attachments) => {
        if (disconnected) throw new Error('Claude disconnected')
        const turn: Active = { emit, signal, tools: new Map(), result: Promise.withResolvers(), streamed: false }
        active = turn
        next.resolve(userContent(prompt, attachments))
        try {
          return await Promise.race([turn.result.promise, managed.exit.then(() => {
            throw new Error('Claude process exited during turn')
          })])
        } finally {
          active = undefined
        }
      }, async () => { await sdk.interrupt() }, async () => {
        if (!closing) {
          closing = true
          next.resolve(undefined)
          try { sdk.close() } catch { /* The process group still determines shutdown. */ }
        }
        await managed.stop()
      })
    } catch (error) {
      closing = true
      next.resolve(undefined)
      if (error instanceof ExitUnconfirmed) throw error
      await group?.stop()
      throw new Error('Claude session could not be initialized')
    }
  }
}
