import type { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ZodType } from 'zod'
import type { Principal } from './remote/access.ts'

export type Env = { Bindings: { transport: 'socket' | 'loopback' }; Variables: { principal: Principal } }
export type ApiContext = Context<Env>
export type Api = Hono<Env>
export type ProjectLookup = (c: ApiContext) => { id: string }

export async function body<T>(c: ApiContext, schema: ZodType<T>) {
  if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HTTPException(415)
  }
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) throw new HTTPException(400)
  return parsed.data
}

export function local(c: ApiContext) {
  if (c.get('principal').kind !== 'local') throw new HTTPException(403)
}

export function socketOnly(c: ApiContext) {
  local(c)
  if (c.env.transport !== 'socket') throw new HTTPException(404)
}
