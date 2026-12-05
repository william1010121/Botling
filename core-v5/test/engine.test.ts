import { expect, test } from 'vitest'
import type { EngineEvent } from '../src/engines/adapter.ts'
import { MockEngineAdapter } from '../src/engines/mock.ts'

test('mock session resumes by ID, interrupts a turn and stops permanently', async () => {
  const pending = Promise.withResolvers<string>()
  const adapter = new MockEngineAdapter(() => pending.promise)
  const options = { projectId: 'demo', role: 'worker' } as const
  const original = await adapter.start(options)
  const resumed = await adapter.resume(original.id, options)
  expect(resumed.id).toBe(original.id)
  const events: EngineEvent[] = []
  const turn = resumed.turn('task', new AbortController().signal, (event) => events.push(event))
  const interrupt = resumed.interrupt()
  pending.resolve('late text')
  expect(await turn).toEqual({ status: 'interrupted' })
  await interrupt
  expect(events).toEqual([{ type: 'turnDone', result: { status: 'interrupted' } }])
  await resumed.stop()
  await expect(resumed.turn('task', new AbortController().signal, () => {})).rejects.toThrow('unavailable')
  await original.stop()
})
