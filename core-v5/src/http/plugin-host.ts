import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type { EffectBroker } from '../host/broker.ts'
import { EffectConflict, EffectDenied, EffectLimit } from '../host/errors.ts'
import { grantInput } from '../host/input.ts'
import { UnknownPluginCommand } from '../plugins/host.ts'
import type { Changes } from './events.ts'
import { body, socketOnly, type Api, type ProjectLookup } from './request.ts'

export function pluginError(error: unknown): never {
  if (error instanceof EffectDenied) throw new HTTPException(403)
  if (error instanceof EffectConflict) throw new HTTPException(409)
  if (error instanceof EffectLimit) throw new HTTPException(429)
  if (error instanceof UnknownPluginCommand) throw new HTTPException(404)
  throw new HTTPException(422)
}

const surfaceGrant = z.strictObject({
  pluginId: grantInput.shape.pluginId, revision: grantInput.shape.revision, surfaceGranted: z.boolean(),
})

export function mountPluginHost(app: Api, project: ProjectLookup, broker: EffectBroker, changes: Changes) {
  app.post('/api/bots/:id/plugin-grants', async (c) => {
    socketOnly(c)
    const input = await body(c, z.union([grantInput, surfaceGrant]))
    const { id } = project(c)
    try {
      if ('surfaceGranted' in input) {
        const { surfaceGranted, ...identity } = input
        broker.setSurfaceGrant(id, identity, surfaceGranted)
      } else broker.authorize(id, input)
    } catch (error) {
      if (error instanceof HTTPException) throw error
      pluginError(error)
    }
    return c.json(null)
  })
  app.get('/api/bots/:id/plugin-events', (c) => {
    socketOnly(c)
    const input = grantInput.safeParse({
      pluginId: c.req.query('pluginId'), revision: c.req.query('revision'), capabilities: ['events'],
    })
    if (!input.success) throw new HTTPException(400)
    const scope = { projectId: project(c).id, ...input.data }
    try {
      const live = broker.subscription(scope)
      return changes.stream(c, c.get('principal'), { ...scope, live })
    } catch (error) {
      if (error instanceof HTTPException) throw error
      pluginError(error)
    }
  })
}
