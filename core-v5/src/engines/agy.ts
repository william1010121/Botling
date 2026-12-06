import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type ContentBlock, type McpServer,
  type SessionConfigOption } from '@agentclientprotocol/sdk'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { attachmentText, imageMime } from './prompt-files.ts'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { efforts, type EngineAdapter, type EngineEvent, type EngineModel, type SessionOptions } from './adapter.ts'
import { openProcess, processGroup } from './process.ts'
import { approved, session, withSystemContext } from './session.ts'

const modelOption = (option: SessionConfigOption) => option.category === 'model' || option.id === 'model'
const effortOption = (option: SessionConfigOption) =>
  option.category === 'thought_level' || ['thought_level', 'thinking_level'].includes(option.id)
const selectValues = (option?: SessionConfigOption) => option?.type === 'select' ?
  option.options.flatMap((item) => 'options' in item ? item.options : [item]) : []

const advertisedModels = z.object({
  models: z.object({ availableModels: z.array(z.object({
    modelId: z.string().min(1), name: z.string().min(1).optional(), displayName: z.string().min(1).optional(),
  })) }),
})

function inWorkspace(cwd: string, path: string) {
  if (!isAbsolute(path) || path.split(sep).includes('..')) return false
  try {
    const root = realpathSync.native(cwd)
    let existing = resolve(path)
    for (;;) {
      const inside = relative(root, existing)
      if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return false
      if (lstatSync(existing, { throwIfNoEntry: false })) {
        const real = relative(root, realpathSync.native(existing))
        return real !== '..' && !real.startsWith('..' + sep) && !isAbsolute(real)
      }
      existing = dirname(existing)
    }
  } catch { return false }
}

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

  constructor(cli: readonly [string, ...string[]] = ['agy', 'acp'], stopMs?: number) {
    this.#cli = cli
    this.#stopMs = stopMs
  }

  start(options: SessionOptions) { return this.#connect(options) }
  resume(id: string, options: SessionOptions) { return this.#connect(options, z.string().min(1).parse(id)) }

  async models(cwd?: string) {
    let models: EngineModel[] = []
    const probe = await this.#connect({ cwd, projectId: '', role: 'worker' }, undefined, (config, advertised) => {
      const levels = selectValues(config.find(effortOption))
      const configured = selectValues(config.find(modelOption))
      const choices = configured.length ? configured : advertised.map(({ modelId, name, displayName }) => ({
        value: modelId, name: displayName ?? name ?? modelId,
      }))
      models = choices.slice(0, 200).map(({ value, name }) => ({
        id: value, name,
        efforts: efforts.filter((level) => level !== 'max' && levels.some((item) => item.value === level)),
      }))
    })
    await probe.stop()
    return models
  }

  async #connect(options: SessionOptions, resume?: string, discover?: (config: SessionConfigOption[],
    advertised: z.infer<typeof advertisedModels>['models']['availableModels']) => void) {
    const cwd = options.cwd ?? process.cwd()
    const [command, ...args] = this.#cli
    const flags = args.filter((arg) => arg !== '--sandbox' && arg !== '--dangerously-skip-permissions')
    if (options.permissionMode !== 'full') flags.push('--sandbox')
    const group = processGroup(command, flags, { cwd }, this.#stopMs)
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
        const workspaceEdit = options.permissionMode === 'workspace-write' && toolCall.kind === 'edit' &&
          !!toolCall.locations?.length && toolCall.locations.every(({ path }) => inWorkspace(cwd, path))
        const allow = allowOnce && (options.permissionMode === 'full' || workspaceEdit ||
          await approved(options, toolCall.toolCallId, toolCall.title ?? '', scope))
        const selected = allow && !scope.aborted && active === turn ? allowOnce : rejectOnce
        return { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } }
      })
      .onNotification('session/update', ({ params: { sessionId, update } }) => {
        const turn = active
        if (!turn || sessionId !== id) return
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          turn.text += update.content.text
          turn.emit({ type: 'textDelta', text: update.content.text })
        } else if (update.sessionUpdate === 'usage_update') {
          turn.emit({ type: 'usage', contextUsed: update.used, contextLimit: update.size })
        } else if (update.sessionUpdate === 'tool_call') {
          turn.tools.set(update.toolCallId, update.title)
          turn.emit({ type: 'toolCall', id: update.toolCallId, name: update.title, phase: 'started',
            detail: update.locations?.[0]?.path })
          if (update.status === 'completed' || update.status === 'failed') {
            turn.tools.delete(update.toolCallId)
            turn.emit({ type: 'toolCall', id: update.toolCallId, name: update.title, phase: 'finished',
              failed: update.status === 'failed' })
          }
        } else if (update.sessionUpdate === 'tool_call_update') {
          const name = turn.tools.get(update.toolCallId)
          const done = update.status === 'completed' || update.status === 'failed'
          const detail = update.locations?.[0]?.path
          if (name === undefined || (!done && !detail)) return
          if (done) turn.tools.delete(update.toolCallId)
          turn.emit({ type: 'toolCall', id: update.toolCallId, name, phase: done ? 'finished' : 'started', detail,
            ...(done && { failed: update.status === 'failed' }) })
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
      const result = resume ? await agent.request('session/load', { sessionId: resume, cwd, mcpServers })
        : await agent.request('session/new', { cwd, mcpServers })
      id = resume ?? z.string().min(1).parse('sessionId' in result ? result.sessionId : undefined)
      let config = result.configOptions ?? []
      const advertised = advertisedModels.safeParse(result).data?.models.availableModels ?? []
      discover?.(config, advertised)
      let model = options.model
      if (model && !config.find(modelOption)) {
        if (!advertised.some(({ modelId }) => modelId === model)) throw new Error('Requested ACP model unavailable')
        await agent.request('session/set_model', { sessionId: id, modelId: model })
        model = undefined
      }
      for (const [value, matches] of [[model, modelOption], [options.effort, effortOption]] as const) {
        if (value === undefined) continue
        const option = config.find(matches)
        if (!selectValues(option).some((item) => item.value === value) || !option) {
          throw new Error('Requested ACP setting unavailable')
        }
        if (option.currentValue === value) continue
        const updated = await agent.request('session/set_config_option', { sessionId: id, configId: option.id, value })
        config = updated.configOptions
        if (config.find(matches)?.currentValue !== value) throw new Error('ACP did not apply the requested setting')
      }
      return id
    })

    const withContext = withSystemContext(options)
    return session(sessionId, async (prompt, emit, signal, attachments) => {
      const turn: Active = { emit, signal, tools: new Map(), text: '' }
      active = turn
      try {
        prompt = withContext(prompt)
        const blocks: ContentBlock[] = prompt ? [{ type: 'text', text: prompt }] : []
        for (const [index, file] of attachments.entries()) {
          const mime = imageMime(file.mimeType)
          if (mime) blocks.push({ type: 'image', mimeType: mime, data: file.bytes.toString('base64') })
          else if (file.mimeType === 'application/pdf') blocks.push({ type: 'resource', resource: {
            uri: 'botling-attachment://' + index + '/' + encodeURIComponent(file.name),
            blob: file.bytes.toString('base64'), mimeType: file.mimeType,
          } })
          else blocks.push({ type: 'text', text: attachmentText(file) })
        }
        const response = await Promise.race([
          agent.request('session/prompt', { sessionId, prompt: blocks }),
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
