import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test, vi } from 'vitest'
import { z } from 'zod'
import { BotlingMcp } from '../src/mcp/server.ts'
import { defineTool } from '../src/mcp/tools.ts'

test('MCP rejects a wrong Host even with a valid grant', async () => {
  const mcp = new BotlingMcp(() => new Map())
  mcp.listen(4181)
  const { connection } = mcp.issue({ projectId: 'demo', role: 'coordinator' }, () => true)
  const request = (host: string) => new Request(connection.url, {
    method: 'POST',
    headers: {
      host, authorization: 'Bearer ' + connection.token,
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  expect((await mcp.handle(request(connection.url.host))).status).toBe(200)
  expect((await mcp.handle(request('other.example:4181'))).status).toBe(403)
})

test.each(['GET', 'DELETE'])('MCP rejects %s before checking credentials', async (method) => {
  const mcp = new BotlingMcp(() => new Map())
  mcp.listen(4181)
  const response = await mcp.handle(new Request('http://127.0.0.1:4181/mcp', { method }))
  expect(response.status).toBe(405)
  expect(response.headers.get('allow')).toBe('POST')
})

test('MCP withholds a tool result when the grant is revoked during invocation', async () => {
  const started = Promise.withResolvers<void>()
  const output = Promise.withResolvers<string>()
  const tool = defineTool('Fixture', ['coordinator'], z.strictObject({}), async () => {
    started.resolve()
    return await output.promise
  })
  const mcp = new BotlingMcp(() => new Map([['fixture.call', tool]]))
  mcp.listen(4181)
  const { connection, revoke } = mcp.issue({ projectId: 'demo', role: 'coordinator' }, () => true)
  const response = mcp.handle(new Request(connection.url, {
    method: 'POST',
    headers: {
      host: connection.url.host, authorization: 'Bearer ' + connection.token,
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fixture.call' } }),
  }))
  await started.promise
  revoke()
  output.resolve('revoked fixture result')
  expect(await (await response).json()).toEqual({
    jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Tool scope expired' }] },
  })
})

test('stdio bridge exits nonzero without fetching a non-loopback MCP URL', () => {
  const bridge = fileURLToPath(new URL('../src/mcp/stdio.ts', import.meta.url))
  const probe = "globalThis.fetch = async () => { process.stderr.write('unexpected upstream fetch\\n'); throw new Error() }"
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(probe), bridge], {
    env: { ...process.env, BOTLING_MCP_URL: 'http://192.0.2.1/mcp', BOTLING_MCP_BEARER: 'fixture-token' },
    encoding: 'utf8', input: '', timeout: 4_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expect(result.stderr).toBe('Botling MCP bridge unavailable\n')
})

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
