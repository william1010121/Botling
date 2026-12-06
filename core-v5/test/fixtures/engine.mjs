import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [engine, ...args] = process.argv.slice(2)
const acp = engine === 'agy'
const advertiseModels = args.includes('--advertise-models')
const sessionId = 'fixture-session'
let counter = 0
let active
let transport
let settings
const configOptions = [
  { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'gemini-example', name: 'Gemini Example' }] },
  { type: 'select', id: 'thought_level', category: 'thought_level', name: 'Effort', currentValue: 'low',
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
]

function send(message) {
  process.stdout.write(JSON.stringify(acp ? { jsonrpc: '2.0', ...message } : message) + '\n')
}

function update(update) {
  send({ method: 'session/update', params: { sessionId, update } })
}

function chunk(text) {
  if (acp) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  else send({ method: 'item/agentMessage/delta', params: {
    threadId: sessionId, turnId: active.turnId, itemId: 'message', delta: text,
  } })
}

function complete(status) {
  if (status === 'completed') {
    if (acp) update({ sessionUpdate: 'usage_update', used: 25, size: 100 })
    else send({ method: 'thread/tokenUsage/updated', params: {
      threadId: sessionId, turnId: active.turnId,
      tokenUsage: { modelContextWindow: 100, last: { inputTokens: 20, cachedInputTokens: 10,
        outputTokens: 5, totalTokens: 25 } },
    } })
  }
  if (acp) send({ id: active.requestId, result: { stopReason: status === 'interrupted' ? 'cancelled' : 'end_turn' } })
  else send({ method: 'turn/completed', params: {
    threadId: sessionId, turn: { id: active.turnId, status },
  } })
  active = undefined
}

async function runMcp() {
  const client = new Client({ name: 'engine test fixture', version: '1' })
  await client.connect(transport)
  try {
    const { tools } = await client.listTools()
    if (!tools.some((tool) => tool.name === 'app_task_checkpoint') ||
      tools.some((tool) => tool.name === 'app_handoff')) throw new Error('wrong worker scope')
    const saved = await client.callTool({
      name: 'app_task_checkpoint', arguments: { requestId: 'checkpoint', text: 'progress' },
    })
    if (saved.isError) throw new Error('checkpoint rejected')
    const denied = await client.callTool({
      name: 'app_handoff', arguments: { requestId: 'forbidden', task: 'no' },
    })
    if (!denied.isError) throw new Error('worker dispatched')
  } finally {
    await client.close()
  }
}

async function frame(msg) {
  const { id, method, params, result } = msg
  const reply = (value) => send({ id, result: value })
  if (method === 'initialize') {
    reply(acp ? { protocolVersion: 1, agentCapabilities: { loadSession: true } } : { userAgent: 'fixture' })
  } else if (method === 'model/list') {
    reply({ data: [{ model: 'gpt-example', displayName: 'GPT Example',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null })
  } else if (method === 'thread/start' || method === 'thread/resume') {
    settings = params
    const field = args.find((arg) => arg.startsWith('mcp_servers.botling.url='))
    if (field) {
      const tokenEnv = args.find((arg) => arg.startsWith('mcp_servers.botling.bearer_token_env_var='))
      const tokenName = JSON.parse(tokenEnv.slice(tokenEnv.indexOf('=') + 1))
      if (tokenName !== 'BOTLING_MCP_TOKEN') throw new Error('wrong MCP token variable')
      transport = new StreamableHTTPClientTransport(new URL(JSON.parse(field.split('=').slice(1).join('='))), {
        requestInit: { headers: { Authorization: 'Bearer ' + process.env[tokenName] } },
      })
    }
    if (method === 'thread/resume' && params.threadId !== sessionId) throw new Error('wrong thread to resume')
    reply({ thread: { id: sessionId } })
  } else if (method === 'session/new' || method === 'session/load') {
    const mcp = params.mcpServers?.[0]
    if (mcp) transport = new StdioClientTransport({
      command: mcp.command, args: mcp.args,
      env: Object.fromEntries(mcp.env.map(({ name, value }) => [name, value])),
    })
    if (method === 'session/load' && params.sessionId !== sessionId) throw new Error('wrong session to load')
    reply({ ...(method === 'session/new' && { sessionId }),
      configOptions: advertiseModels ? configOptions.slice(1) : configOptions,
      ...(advertiseModels && { models: { availableModels: [{ modelId: 'gemini-example', displayName: 'Gemini Example' }] } }),
    })
  } else if (method === 'session/set_model') {
    if (!advertiseModels || params.sessionId !== sessionId || params.modelId !== 'gemini-example') {
      throw new Error('unknown advertised model')
    }
    configOptions[0].currentValue = params.modelId
    reply({})
  } else if (method === 'session/set_config_option') {
    if (params.sessionId !== sessionId) throw new Error('wrong session to configure')
    const option = configOptions.find(({ id }) => params.configId === id)
    if (!option?.options.some(({ value }) => value === params.value)) throw new Error('unknown option')
    option.currentValue = params.value
    reply({ configOptions })
  } else if (method === 'turn/start' || method === 'session/prompt') {
    const text = (params.input ?? params.prompt)[0].text
    active = { requestId: id, turnId: 'turn-' + ++counter, late: text === 'late tool details' }
    if (!acp) {
      send({ method: 'turn/started', params: {
        threadId: sessionId, turn: { id: active.turnId, status: 'inProgress' },
      } })
      reply({ turn: { id: active.turnId } })
    }
    if (text === 'show permissions') {
      chunk(acp ? args.includes('--sandbox') ? 'sandbox' : 'unrestricted'
        : settings.sandbox + ':' + settings.approvalPolicy)
      complete('completed')
    } else if (text === 'show attachments') {
      const blocks = params.input ?? params.prompt
      const image = blocks[1]
      const pdf = blocks[2]
      const imageBytes = acp ? Buffer.from(image.data, 'base64') : readFileSync(image.path)
      const pdfBytes = acp ? Buffer.from(pdf.resource.blob, 'base64') : readFileSync(JSON.parse(
        pdf.text.slice(pdf.text.lastIndexOf(' at ') + 4),
      ))
      chunk(JSON.stringify([image.type, imageBytes.toString(), pdfBytes.toString(), image.path]))
      complete('completed')
    } else if (text === 'show selection') {
      const [model, effort] = acp ? configOptions.map(({ currentValue }) => currentValue) : [params.model, params.effort]
      chunk(engine + ':' + model + ':' + effort)
      complete('completed')
    } else if (text === 'hold') {
      chunk('waiting')
    } else if (acp && text === 'exit with stdout open') {
      // Let the test close inherited stdout independently of group shutdown.
      const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15_000)'], {
        detached: true, stdio: ['ignore', 'inherit', 'ignore'],
      })
      await once(descendant, 'spawn')
      chunk(String(descendant.pid))
      process.stdout.write('', () => process.exit(1))
    } else if (text === 'use mcp') {
      await runMcp()
      chunk('checkpoint stored')
      complete('completed')
    } else if (acp) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Run command', status: 'pending',
        ...!active.late && { locations: [{ path: '/fixture/file.txt' }] } })
      send({ id: 'permission', method: 'session/request_permission', params: {
        sessionId, toolCall: text.startsWith('edit:') ?
          { toolCallId: 'tool', title: 'Edit file', kind: 'edit', locations: [{ path: text.slice(5) }] } :
          { toolCallId: 'tool', title: 'Run command' },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Reject once', kind: 'reject_once' },
        ],
      } })
    } else {
      active.stalePermission = text === 'request stale permission'
      const context = { threadId: sessionId, turnId: active.turnId }
      send({ method: 'item/started', params: {
        ...context, item: { type: 'commandExecution', id: 'tool', command: 'echo fixture' },
      } })
      send({ id: 'permission', method: 'item/commandExecution/requestApproval', params: {
        ...context, turnId: active.stalePermission ? 'stale-turn' : context.turnId, itemId: 'tool', command: 'echo fixture',
      } })
    }
  } else if (id === 'permission') {
    if (active.stalePermission) {
      chunk('approval decision: ' + result?.decision)
      complete('completed')
      return
    }
    const allowed = acp ? result?.outcome?.optionId === 'allow' : result?.decision === 'accept'
    if (acp && active.late) update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'in_progress',
      locations: [{ path: '/fixture/late.txt' }] })
    if (acp) update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' })
    else send({ method: 'item/completed', params: {
      threadId: sessionId, turnId: active.turnId, item: { id: 'tool', type: 'commandExecution',
        status: allowed ? 'completed' : 'declined', ...active.late && { exitCode: 2 } },
    } })
    chunk(allowed ? 'approved' : 'denied')
    complete('completed')
  } else if (method === 'turn/interrupt' || method === 'session/cancel') {
    if (!acp) {
      if (params.turnId !== active?.turnId) throw new Error('wrong turn to interrupt')
      reply({})
    }
    complete('interrupted')
  }
}

const lines = createInterface({ input: process.stdin })
for await (const line of lines) await frame(JSON.parse(line))
