import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

// agy acp advertises stdio MCP. This forwards to the same role-scoped server used by the other engines.
async function main() {
  const url = new URL(process.env.BOTLING_MCP_URL ?? '')
  const token = process.env.BOTLING_MCP_BEARER
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/mcp' || !token) {
    throw new Error('Invalid Botling MCP connection')
  }

  const upstream = new Client({ name: 'Botling ACP bridge', version: '5' })
  const http = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  })
  const bridge = new Server({ name: 'Botling', version: '5' }, { capabilities: { tools: {} } })
  // A stream is unnecessary for the stateless upstream, and agy closes stdin during shutdown.
  await upstream.connect(http, { timeout: 5_000 })
  bridge.setRequestHandler(ListToolsRequestSchema, ({ params }) => upstream.listTools(params))
  bridge.setRequestHandler(CallToolRequestSchema, ({ params }) => upstream.callTool(params))
  process.stdin.once('end', () => { void Promise.allSettled([bridge.close(), upstream.close()]) })
  await bridge.connect(new StdioServerTransport())
}

if (import.meta.main) {
  void main().catch(() => {
    process.stderr.write('Botling MCP bridge unavailable\n')
    process.exitCode = 1
  })
}
