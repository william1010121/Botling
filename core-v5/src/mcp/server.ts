import { randomBytes } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { SessionOptions } from '../engines/adapter.ts'
import { ToolImage, ToolRejection, type Tool, type ToolContext } from './tools.ts'

type Grant = { context: ToolContext; live: () => boolean; tools: () => ReadonlyMap<string, Tool> }

export class BotlingMcp {
  readonly #grants = new Map<string, Grant>()
  readonly #tools: () => ReadonlyMap<string, Tool>
  #url?: URL

  constructor(tools: () => ReadonlyMap<string, Tool>) {
    this.#tools = tools
  }

  listen(port: number) {
    this.#url = new URL('/mcp', `http://127.0.0.1:${port}`)
  }

  issue(context: ToolContext, live: () => boolean, tools = this.#tools) {
    if (!this.#url || !live()) throw new Error('MCP scope unavailable')
    const token = randomBytes(32).toString('base64url')
    this.#grants.set(token, { context: Object.freeze({ ...context }), live, tools })
    const connection: NonNullable<SessionOptions['mcp']> = { url: new URL(this.#url), token }
    return { connection, revoke: () => { this.#grants.delete(token) } }
  }

  close() { this.#grants.clear() }

  async handle(request: Request) {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    if (request.headers.has('origin') || request.headers.get('host') !== this.#url?.host) {
      return new Response(null, { status: 403 })
    }
    const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1]
    const grant = token && this.#grants.get(token)
    const authorized = () => !!grant && this.#grants.get(token) === grant && grant.live()
    if (!grant || !authorized()) return new Response(null, { status: 401 })

    const server = new Server({ name: 'Botling', version: '5' }, { capabilities: { tools: {} } })
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true, maxRequestBodySize: 64 * 1024,
    })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: authorized() ? [...grant.tools()].filter(([, tool]) => tool.roles.includes(grant.context.role))
        .map(([name, tool]) => ({ name, description: tool.description, inputSchema: {
          ...tool.inputSchema, type: 'object' as const,
        } })) : [],
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
      const tool = grant.tools().get(params.name)
      if (!tool?.roles.includes(grant.context.role) || !authorized()) return fail('Tool unavailable for this scope')
      try {
        // Resolve the current plugin revision and validate against it at invocation.
        const result = await tool.invoke(params.arguments ?? {}, grant.context, authorized)
        if (!authorized()) return fail('Tool scope expired')
        if (result instanceof ToolImage) return { content: [
          { type: 'text' as const, text: JSON.stringify(result.details) },
          { type: 'image' as const, data: result.png.toString('base64'), mimeType: 'image/png' },
        ] }
        return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? null) }] }
      } catch (error) {
        if (!authorized()) return fail('Tool scope expired')
        if (error instanceof ToolRejection) {
          return fail(error.details === undefined ? error.message : JSON.stringify({
            message: error.message, current: error.details,
          }))
        }
        return fail('Tool call rejected')
      }
    })
    try {
      await server.connect(transport)
      return await transport.handleRequest(request)
    } finally {
      await server.close()
    }
  }
}
