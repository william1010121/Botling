import { request } from 'node:http'
import type { IncomingMessage } from 'node:http'

export function connectSocket(socketPath: string, path: string, value?: unknown) {
  const json = value === undefined ? undefined : JSON.stringify(value)
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ socketPath, path, method: json === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', ...(json === undefined ? {} : {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(json),
      }) } }, resolve)
    req.on('error', reject)
    req.end(json)
  })
}

export async function socketJson(socketPath: string, path: string, value?: unknown) {
  const response = await connectSocket(socketPath, path, value)
  const chunks: Buffer[] = []
  for await (const chunk of response) chunks.push(chunk)
  return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }
}

export async function mcpCall(connection: { url: URL; token: string }, name: string, args: unknown) {
  const response = await fetch(connection.url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + connection.token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const { result } = await response.json()
  return result.isError ? result : JSON.parse(result.content[0].text)
}
