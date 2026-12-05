import { once } from 'node:events'
import { expect, test, vi } from 'vitest'
import { jsonRpc } from '../src/engines/jsonrpc.ts'
import { ExitUnconfirmed, processGroup } from '../src/engines/process.ts'

test('stop requires both the exit event and process group disappearance and can retry after timeout', async () => {
  const group = processGroup(process.execPath, ['-e', 'process.stdin.resume(); console.log("ready")'], {}, 120)
  const pid = group.child.pid!
  const kill = process.kill.bind(process)
  const spy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    // Simulate descendants that remain visible after the direct process exited.
    if (target === -pid) return true
    return kill(target, signal)
  })
  try {
    await once(group.child.stdout, 'data')
    const stop = expect(group.stop()).rejects.toBeInstanceOf(ExitUnconfirmed)
    await group.exit
    await stop
    expect(spy).toHaveBeenCalledWith(-pid, 'SIGKILL')
    expect(spy).toHaveBeenCalledWith(-pid, 0)
  } finally {
    spy.mockRestore()
    await group.stop()
  }
  expect(() => kill(-pid, 0)).toThrow(/ESRCH/)
})

test('a failed spawn confirms there is no process group to retire', async () => {
  const group = processGroup('/no-such-botling-fixture-engine', [], {})
  await expect(group.stop()).resolves.toBeUndefined()
})

test('Codex accepts a maximum UTF-8 JSON-RPC frame and rejects an oversized line', async () => {
  const group = processGroup(process.execPath, ['--input-type=module', '-e', `
    import { createInterface } from 'node:readline'
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line)
      if (method === 'invalid') process.stdout.write('x'.repeat(8 * 1024 * 1024 + 1) + '\\n')
      else console.log(JSON.stringify({ id, result: Buffer.byteLength(params.text) }))
    }
  `], {})
  const rpc = jsonRpc(group.child, () => {}, async () => ({}))
  const header = Buffer.byteLength(JSON.stringify({ id: 1, method: 'frame', params: { text: '' } }))
  const room = 8 * 1024 * 1024 - header
  const text = '字'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3)
  try {
    await expect(rpc.request('frame', { text })).resolves.toBe(room)
    await expect(rpc.request('frame', { text: text + 'x' })).rejects.toThrow('exceeds frame limit')
    await expect(rpc.request('invalid', {})).rejects.toThrow('connection closed')
  } finally {
    await group.stop()
  }
})
