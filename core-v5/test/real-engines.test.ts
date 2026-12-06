import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { fixture } from './fixtures/cli.ts'
import { expect, test, vi } from 'vitest'
import type { EngineEvent, SessionOptions } from '../src/engines/adapter.ts'
import { AgyAdapter } from '../src/engines/agy.ts'
import { ClaudeAdapter } from '../src/engines/claude.ts'
import { CodexAdapter } from '../src/engines/codex.ts'
import { within } from '../src/engines/process.ts'

const options = { role: 'worker', projectId: 'fixture' } as const
const signal = () => new AbortController().signal

function mockClaude() {
  let cancel: (() => void) | undefined
  const systemPrompts: Options['systemPrompt'][] = []
  const sessionModes: Array<[string | undefined, boolean | undefined]> = []
  const inputs: SDKUserMessage['message']['content'][] = []
  const calls: { sessionId?: string; resume?: string }[] = []
  const mock: typeof query = ({ prompt, options: config }) => {
    const id = config?.sessionId ?? config?.resume
    systemPrompts.push(config?.systemPrompt)
    sessionModes.push([config?.permissionMode, config?.allowDangerouslySkipPermissions])
    calls.push({ sessionId: config?.sessionId, resume: config?.resume })
    const child = config?.spawnClaudeCodeProcess?.({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume()'],
      env: process.env,
      signal: signal(),
    })
    if (!child) throw new Error('Claude process hook unavailable')
    const stream = prompt as AsyncIterable<SDKUserMessage>
    const messages = (async function* () {
      for await (const request of stream) {
        const text = request.message.content
        inputs.push(text)
        if (text === 'tools') {
          yield { type: 'assistant', session_id: id, parent_tool_use_id: null, message: { content: [
            { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/repo/a.ts' } },
            { type: 'tool_use', id: 'run', name: 'Bash', input: { command: 'npm  test', description: 'Run' } },
          ] } } as SDKMessage
          yield { type: 'user', session_id: id, parent_tool_use_id: null, message: { role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'read', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'run', content: 'boom', is_error: true },
          ] } } as SDKMessage
        }
        if (text === 'hold') {
          const gate = Promise.withResolvers<void>()
          cancel = gate.resolve
          yield { type: 'stream_event', session_id: id, event: {
            type: 'content_block_delta', delta: { type: 'text_delta', text: 'waiting' },
          } } as SDKMessage
          await gate.promise
        }
        const approval = await config?.canUseTool?.('fixture tool', {}, {
          signal: signal(), toolUseID: 'tool', requestId: 'fixture',
        })
        const result = approval?.behavior === 'allow' ? 'approved' : 'denied'
        yield { type: 'result', session_id: id, subtype: 'success', is_error: false, result,
          usage: { input_tokens: 2, output_tokens: 1 } } as SDKMessage
      }
    })()
    return Object.assign(messages, {
      initializationResult: async () => ({}),
      interrupt: async () => { cancel?.() },
      close: () => { cancel?.(); child.stdin.end() },
    }) as ReturnType<typeof query>
  }
  return { adapter: new ClaudeAdapter(mock), calls, sessionModes, inputs, systemPrompts }
}

const variants = ['claude', 'agy', 'codex'] as const

test('agy fails the turn when the main process exits with stdout still held open', async () => {
  const started = await new AgyAdapter(fixture('agy')).start(options)
  const descendant = Promise.withResolvers<number>()
  const events: EngineEvent[] = []
  const turn = started.turn('exit with stdout open', signal(), (event) => {
    events.push(event)
    if (event.type === 'textDelta') descendant.resolve(Number(event.text))
  })
  let pid: number | undefined
  try {
    pid = await within(descendant.promise, 2_000)
    expect(pid).toBeGreaterThan(1)
    await expect(within(turn, 2_000)).resolves.toEqual({ status: 'failed' })
    expect(events.at(-1)).toEqual({ type: 'turnDone', result: { status: 'failed' } })
    expect(process.kill(pid, 0)).toBe(true)
  } finally {
    if (pid !== undefined && pid > 1) process.kill(pid, 'SIGKILL')
    await started.stop()
  }
})

test.each(variants)('%s starts, streams, interrupts, stops, and resumes native state', async (engine) => {
  const claude = mockClaude()
  const adapters = {
    claude: claude.adapter, agy: new AgyAdapter(fixture('agy')), codex: new CodexAdapter(fixture('codex')),
  }
  const adapter = adapters[engine]
  const approve = vi.fn<NonNullable<SessionOptions['approve']>>(async () => 'allow')
  const started = await adapter.start({ ...options, approve })
  const id = started.id
  const seen: EngineEvent[] = []
  try {
    expect(await started.turn('first', signal(), (event) => seen.push(event))).toEqual({
      status: 'completed', text: 'approved',
    })
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ id: 'tool' }))
    expect(seen).toContainEqual({ type: 'textDelta', text: 'approved' })
    expect(seen.at(-1)).toMatchObject({ type: 'turnDone', result: { status: 'completed' } })
    const usage = {
      claude: { inputTokens: 2, outputTokens: 1 },
      codex: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 10, contextUsed: 25, contextLimit: 100 },
      agy: { contextUsed: 25, contextLimit: 100 },
    }
    expect(seen).toContainEqual(expect.objectContaining({ type: 'usage', ...usage[engine] }))
    if (engine !== 'claude') expect(seen.filter((event) => event.type === 'toolCall')).toMatchObject([
      { phase: 'started', detail: engine === 'codex' ? 'echo fixture' : '/fixture/file.txt' },
      { phase: 'finished', failed: false },
    ])

    const streaming = Promise.withResolvers<void>()
    const aborted = new AbortController()
    const waiting = started.turn('hold', aborted.signal, (event) => {
      if (event.type === 'textDelta' && event.text === 'waiting') streaming.resolve()
    })
    await streaming.promise
    aborted.abort()
    await started.interrupt()
    await expect(waiting).resolves.toEqual({ status: 'interrupted' })
  } finally {
    await started.stop()
  }
  await expect(started.turn('closed', signal(), () => {})).rejects.toThrow('unavailable')

  const resumed = await adapter.resume(id, options)
  try {
    expect(resumed.id).toBe(id)
    expect(await resumed.turn('next', signal(), () => {})).toEqual({ status: 'completed', text: 'denied' })
    if (engine === 'claude') expect(claude.calls).toEqual([{ sessionId: id }, { resume: id }])
  } finally {
    await resumed.stop()
  }
})

test('Claude passes hook instructions as a plain SDK system prompt and leaves the default empty', async () => {
  const { adapter, systemPrompts } = mockClaude()
  const started = await adapter.start(options)
  await started.stop()
  const resumed = await adapter.resume(started.id, { ...options, systemAppend: 'Plugin instructions' })
  try {
    expect(systemPrompts).toEqual([undefined, 'Plugin instructions'])
  } finally {
    await resumed.stop()
  }
})

test.each([
  ['ask', 'default', false, 'read-only:on-request', 'sandbox'],
  ['workspace-write', 'acceptEdits', false, 'workspace-write:on-request', 'sandbox'],
  ['full', 'bypassPermissions', true, 'danger-full-access:never', 'unrestricted'],
] as const)('%s maps to the expected policies in all three adapter protocols',
  async (permissionMode, sdkMode, sdkBypass, codexPolicy, agyPolicy) => {
    const claude = mockClaude()
    const opts = { ...options, permissionMode }
    const claudeSession = await claude.adapter.start(opts)
    try {
      expect(claude.sessionModes).toEqual([[sdkMode, sdkBypass]])
    } finally { await claudeSession.stop() }
    for (const [kind, expected] of [['codex', codexPolicy], ['agy', agyPolicy]] as const) {
      const adapter = kind === 'codex' ? new CodexAdapter(fixture(kind)) : new AgyAdapter(fixture(kind))
      const started = await adapter.start(opts)
      try {
        expect(await started.turn('show permissions', signal(), () => {}))
          .toEqual({ status: 'completed', text: expected })
      } finally { await started.stop() }
    }
  })

test.each(variants)('%s sends images and PDF bytes via its adapter', async (engine) => {
  const claude = mockClaude()
  const adapter = engine === 'claude' ? claude.adapter : engine === 'codex' ?
    new CodexAdapter(fixture(engine)) : new AgyAdapter(fixture(engine))
  const started = await adapter.start(options)
  const image = Buffer.from('image bytes')
  const pdf = Buffer.from('%PDF-example bytes')
  try {
    const completed = await started.turn('show attachments', signal(), () => {}, [
      { bytes: image, name: 'photo.png', mimeType: 'image/png' },
      { bytes: pdf, name: 'paper.pdf', mimeType: 'application/pdf' },
    ])
    expect(completed.status).toBe('completed')
    if (engine === 'claude') {
      expect(claude.inputs).toEqual([[
        { type: 'text', text: 'show attachments' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.toString('base64') } },
        { type: 'document', title: 'paper.pdf',
          source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } },
      ]])
    } else if (completed.status === 'completed') {
      const [type, imageBytes, pdfBytes, path] = JSON.parse(completed.text)
      expect(type).toBe(engine === 'codex' ? 'localImage' : 'image')
      expect([imageBytes, pdfBytes]).toEqual([image.toString(), pdf.toString()])
      if (engine === 'codex') expect(existsSync(path)).toBe(false)
    }
  } finally { await started.stop() }
})

test('ACP auto-accepts workspace edits but asks about symlink escapes and commands', async () => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-permissions-')))
  const cwd = join(temp, 'workspace')
  mkdirSync(cwd)
  symlinkSync(temp, join(cwd, 'out'))
  const approve = vi.fn<NonNullable<SessionOptions['approve']>>(async () => 'deny')
  const adapter = new AgyAdapter(fixture('agy'))
  try {
    const started = await adapter.start({ ...options, cwd, permissionMode: 'workspace-write', approve })
    try {
      const turn = (text: string) => started.turn(text, signal(), () => {})
      expect(await turn('edit:' + join(cwd, 'new', 'file.txt'))).toEqual({ status: 'completed', text: 'approved' })
      expect(approve).not.toHaveBeenCalled()
      expect(await turn('edit:' + join(cwd, 'out', 'file.txt'))).toEqual({ status: 'completed', text: 'denied' })
      expect(await turn('run a command')).toEqual({ status: 'completed', text: 'denied' })
      expect(approve).toHaveBeenCalledTimes(2)
    } finally { await started.stop() }
  } finally { rmSync(temp, { force: true, recursive: true }) }
})

test('claude tool calls carry what they work on and whether they failed', async () => {
  const started = await mockClaude().adapter.start({ ...options, approve: async () => 'allow' })
  const seen: EngineEvent[] = []
  try {
    await started.turn('tools', signal(), (event) => seen.push(event))
  } finally {
    await started.stop()
  }
  expect(seen.filter((event) => event.type === 'toolCall')).toEqual([
    { type: 'toolCall', id: 'read', name: 'Read', phase: 'started', detail: '/repo/a.ts' },
    { type: 'toolCall', id: 'run', name: 'Bash', phase: 'started', detail: 'npm  test' },
    { type: 'toolCall', id: 'read', name: 'Read', phase: 'finished', failed: false },
    { type: 'toolCall', id: 'run', name: 'Bash', phase: 'finished', failed: true },
  ])
})

test.each(['agy', 'codex'] as const)('%s reports a late tool location and a nonzero command exit', async (engine) => {
  const adapter = engine === 'agy' ? new AgyAdapter(fixture('agy')) : new CodexAdapter(fixture('codex'))
  const started = await adapter.start({ ...options, approve: async () => 'allow' })
  const seen: EngineEvent[] = []
  try {
    expect(await started.turn('late tool details', signal(), (event) => seen.push(event)))
      .toEqual({ status: 'completed', text: 'approved' })
  } finally {
    await started.stop()
  }
  const tools = seen.filter((event) => event.type === 'toolCall')
  if (engine === 'agy') {
    expect(tools).toEqual([
      { type: 'toolCall', id: 'tool', name: 'Run command', phase: 'started' },
      { type: 'toolCall', id: 'tool', name: 'Run command', phase: 'started', detail: '/fixture/late.txt' },
      { type: 'toolCall', id: 'tool', name: 'Run command', phase: 'finished', failed: false },
    ])
  } else {
    // A completed command that exited nonzero failed, as the desktop Codex reader judges it.
    expect(tools).toEqual([
      { type: 'toolCall', id: 'tool', name: 'commandExecution', phase: 'started', detail: 'echo fixture',
        failed: false },
      { type: 'toolCall', id: 'tool', name: 'commandExecution', phase: 'finished', failed: true },
    ])
  }
})

