import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { control, schedule, routineId } from '../routines/input.ts'
import { RoutineConflict, RoutineDenied, type Routines } from '../routines/service.ts'
import { identifier } from './input.ts'
import { body, socketOnly, type Api, type ProjectLookup } from './request.ts'

export function mountRoutines(app: Api, project: ProjectLookup, routines: Routines) {
  const base = '/api/bots/:id/routines'
  const checked = <T>(action: () => T) => {
    try { return action() } catch (error) {
      if (error instanceof RoutineConflict) throw new HTTPException(409)
      if (error instanceof RoutineDenied) throw new HTTPException(403)
      throw error
    }
  }
  app.get(base, (c) => {
    socketOnly(c)
    const before = identifier.optional().safeParse(c.req.query('before'))
    if (!before.success) throw new HTTPException(400)
    return c.json(routines.list(project(c).id, before.data, true))
  })
  app.post(base, async (c) => {
    socketOnly(c)
    const input = await body(c, schedule)
    const result = checked(() => routines.create(project(c).id, input))
    return c.json(result.routine, result.created ? 201 : 200)
  })
  app.post(base + '/control', async (c) => {
    socketOnly(c)
    const input = await body(c, control)
    const row = checked(() => routines.control(project(c).id, input))
    if (!row) throw new HTTPException(404)
    return c.json(row)
  })
  app.get(base + '/:routine/history', (c) => {
    socketOnly(c)
    const id = routineId.safeParse({ id: c.req.param('routine') })
    const before = z.coerce.number().int().optional().safeParse(c.req.query('before'))
    if (!id.success || !before.success) throw new HTTPException(400)
    const history = routines.history(project(c).id, id.data.id, before.data)
    if (!history) throw new HTTPException(404)
    return c.json(history)
  })
}
