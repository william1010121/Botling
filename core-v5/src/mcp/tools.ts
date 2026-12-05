import { z } from 'zod'
import type { Role } from '../engines/adapter.ts'

export type ToolContext = Readonly<{ projectId: string; role: Role; workerId?: string }>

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
