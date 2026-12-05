import type { query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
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
  const calls: { sessionId?: string; resume?: string }[] = []
  const mock: typeof query = ({ prompt, options: config }) => {
    const id = config?.sessionId ?? config?.resume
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
  return { adapter: new ClaudeAdapter(mock), calls }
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
    if (engine === 'claude') expect(seen).toContainEqual({ type: 'usage', inputTokens: 2, outputTokens: 1 })
    else expect(seen.filter((event) => event.type === 'toolCall').map((event) => event.phase))
      .toEqual(['started', 'finished'])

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
