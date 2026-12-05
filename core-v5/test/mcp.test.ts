import { expect, test, vi } from 'vitest'
import { z } from 'zod'
import { BotlingMcp } from '../src/mcp/server.ts'
import { defineTool } from '../src/mcp/tools.ts'

test('a scope revoked while the request body is in flight cannot invoke a tool', async () => {
  const action = vi.fn(() => 'called')
  const mcp = new BotlingMcp(() =>
    new Map([['fixture.call', defineTool('Fixture', ['coordinator'], z.strictObject({}), action)]]))
  mcp.listen(4181)
  const { connection, revoke } = mcp.issue({ projectId: 'demo', role: 'coordinator' }, () => true)
  const reading = Promise.withResolvers<void>()
  const body = Promise.withResolvers<void>()
  const stream = new ReadableStream({
    async pull(controller) {
      reading.resolve()
      await body.promise
      controller.enqueue(new TextEncoder().encode(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fixture.call', arguments: {} },
      })))
      controller.close()
    },
  })
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST', body: stream, duplex: 'half',
    headers: {
      host: connection.url.host, authorization: 'Bearer ' + connection.token,
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
  }
  const result = mcp.handle(new Request(connection.url, init))
  await reading.promise
  revoke()
  body.resolve()
  expect(await (await result).json()).toMatchObject({ result: { isError: true } })
  expect(action).not.toHaveBeenCalled()
})
