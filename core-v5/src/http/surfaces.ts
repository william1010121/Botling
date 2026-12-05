import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { surfaceId } from '../surfaces/declaration.ts'
import { commandInput, eventInput, openInput, resolveInput, threadInput, withdrawInput } from '../surfaces/input.ts'
import type { Actor } from '../surfaces/registry.ts'
import { StaleSurface, SurfaceEngineUnavailable, type SurfaceRuntime } from '../surfaces/runtime.ts'
import type { Changes } from './events.ts'
import { identifier } from './input.ts'
import { pluginError } from './plugin-host.ts'
import { body, socketOnly, type Api, type ApiContext, type ProjectLookup } from './request.ts'

function parsed<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input)
  if (!result.success) throw new HTTPException(400)
  return result.data
}

function cursor(value: string | undefined, allowZero = false) {
  if (value === undefined) return
  const number = Number(value)
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(number) || (!allowZero && number === 0)) {
    throw new HTTPException(400)
  }
  return number
}

function reply(c: ApiContext, run: () => unknown) {
  try {
    const result = run()
    if (result === undefined) throw new HTTPException(404)
    return c.json(result)
  } catch (error) {
    if (error instanceof HTTPException) throw error
    if (error instanceof StaleSurface) return c.json({ error: 409, currentVersion: error.version }, 409)
    if (error instanceof SurfaceEngineUnavailable) {
      return c.json({ error: 409, reason: 'verified-engine-required' }, 409)
    }
    pluginError(error)
  }
}

export function mountSurfaces(app: Api, lookup: ProjectLookup, runtime: SurfaceRuntime, changes: Changes) {
  const base = '/api/bots/:id/surfaces'
  const center = '/api/bots/:id/event-center'
  const actor = (c: ApiContext): Actor => {
    socketOnly(c)
    return { projectId: lookup(c).id, actor: c.get('principal').actor, source: 'chat', live: () => true }
  }
  const surface = (c: ApiContext) => parsed(surfaceId, c.req.param('surface'))
  const target = (c: ApiContext) => ({ surfaceId: surface(c),
    entityId: c.req.query('entity') === undefined ? undefined : parsed(identifier, c.req.query('entity')) })
  app.get(base, (c) => reply(c, () => runtime.registry.list(actor(c).projectId)))
  app.get(base + '/changes', (c) => {
    const { projectId, live } = actor(c)
    return changes.stream(c, c.get('principal'), { projectId, live, surface: true })
  })
  app.post(base + '/open', async (c) => {
    socketOnly(c)
    const { target } = await body(c, openInput)
    return reply(c, () => runtime.open(actor(c), target))
  })
  app.post(base + '/emit', async (c) => {
    socketOnly(c)
    const input = await body(c, commandInput)
    return reply(c, () => runtime.command(actor(c), input))
  })
  app.get(base + '/:surface/thread', (c) => reply(c,
    () => runtime.thread(actor(c), target(c), cursor(c.req.query('before')))))
  const send = async (c: ApiContext) => {
    socketOnly(c)
    const input = await body(c, threadInput)
    return reply(c, () => runtime.send(actor(c), surface(c), input))
  }
  app.post(base + '/:surface/messages', send)
  app.post(base + '/:surface/thread', send)
  app.get(base + '/:surface/view', (c) => reply(c, () => runtime.view(actor(c), target(c),
    c.req.query('before') === undefined ? undefined : parsed(identifier, c.req.query('before')))))
  app.get(base + '/:surface/jobs/:worker', (c) => reply(c,
    () => runtime.jobView(actor(c), surface(c), parsed(identifier, c.req.param('worker')))))
  app.post(base + '/:surface/jobs/:worker/cancel', async (c) => {
    socketOnly(c)
    await body(c, z.strictObject({}))
    return reply(c, () => runtime.cancel(actor(c), surface(c), parsed(identifier, c.req.param('worker'))))
  })
  app.get(center, (c) => reply(c, () => {
    const source = actor(c)
    const after = cursor(c.req.query('after'), true)
    const before = cursor(c.req.query('before'))
    if (after !== undefined && before !== undefined) throw new HTTPException(400)
    return runtime.center(source, after, before)
  }))
  app.post(center + '/events', async (c) => {
    socketOnly(c)
    const input = await body(c, eventInput)
    return reply(c, () => runtime.submit(actor(c), input))
  })
  app.get(center + '/decisions/:decision', (c) => reply(c,
    () => runtime.decision(actor(c), parsed(identifier, c.req.param('decision')))))
  const resolve = async (c: ApiContext) => {
    socketOnly(c)
    const input = await body(c, resolveInput)
    return reply(c, () => runtime.resolve(actor(c), parsed(identifier, c.req.param('decision')), input))
  }
  app.post(center + '/decisions/:decision', resolve)
  app.post(center + '/decisions/:decision/resolve', resolve)
  app.post(center + '/decisions/:decision/withdraw', async (c) => {
    socketOnly(c)
    const input = await body(c, withdrawInput)
    return reply(c, () => runtime.resolve(actor(c), parsed(identifier, c.req.param('decision')), input))
  })
}
