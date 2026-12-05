import { z } from 'zod'
import { identifier } from '../http/input.ts'
import { control, schedule } from '../routines/input.ts'
import type { Routines } from '../routines/service.ts'
import { defineTool } from './tools.ts'

const input = z.strictObject({
  operation: z.enum(['list', 'history', 'create', 'pause', 'resume', 'cancel']),
  id: identifier.optional(),
  before: identifier.optional(),
  before_due_at: z.int().optional(),
  // Creation accepts the v3 flat fields and request_id.
  kind: z.enum(['once', 'recurring', 'watch']).optional(),
  request_id: identifier.optional(),
  task: z.string().max(8192).optional(),
  timezone: z.string().max(80).optional(),
  at: z.string().max(80).optional(),
  cron: z.string().max(128).optional(),
  command: z.string().max(8192).optional(),
  cooldownMs: z.int().optional(),
})

export function routineTool(routines: Routines) {
  return defineTool('Manage this project’s built-in routines. Create with kind, task, request_id, and at or cron.',
    ['coordinator'], input, ({ operation, id, before, before_due_at, ...creation }, { projectId }) => {
      if (operation === 'create' && id === undefined && before === undefined && before_due_at === undefined) {
        return routines.create(projectId, schedule.parse(creation)).routine
      }
      if (Object.keys(creation).length || operation === 'create') throw new Error('Unexpected routine fields')
      if (operation === 'list' && id === undefined && before_due_at === undefined) {
        return routines.list(projectId, before)
      }
      if (before !== undefined || id === undefined) throw new Error('Routine ID required')
      const result = operation === 'history' ? routines.history(projectId, id, before_due_at) :
        before_due_at === undefined ? routines.control(projectId, control.parse({ id, operation })) : undefined
      if (!result) throw new Error('Routine unavailable')
      return result
    })
}
