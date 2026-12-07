import { z } from 'zod'
import type { Role } from '../engines/adapter.ts'

export const pluginAdminTools = { status: 'plugins_status', reload: 'plugins_reload' } as const

export type ToolContext = Readonly<{ projectId: string; role: Role; workerId?: string; messageId?: number }>

export type Tool = Readonly<{
  description: string
  roles: readonly Role[]
  inputSchema: Readonly<Record<string, unknown>>
  invoke: (input: unknown, context: ToolContext, live?: () => boolean) => unknown
}>

export function defineTool<S extends z.ZodObject>(description: string, roles: readonly Role[], schema: S,
  handler: (input: z.output<S>, context: ToolContext, live?: () => boolean) => unknown): Tool {
  return Object.freeze({
    description,
    roles: Object.freeze([...roles]),
    inputSchema: z.toJSONSchema(schema, { io: 'input' }),
    invoke: (input: unknown, context: ToolContext, live) => handler(schema.parse(input), context, live),
  })
}

export class ToolImage {
  readonly png: Buffer
  readonly details: unknown

  constructor(png: Buffer, details: unknown) {
    this.png = png
    this.details = details
  }
}

/** A scoped tool can explicitly report a conflict the caller can recover from. */
export class ToolRejection extends Error {
  readonly details: unknown

  constructor(message: string, details?: unknown) {
    super(message)
    this.details = details
  }
}
