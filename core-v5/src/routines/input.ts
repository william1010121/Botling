import { z } from 'zod'
import { identifier } from '../http/input.ts'
import { parseCron, zoneFormatter } from './cron.ts'

const task = z.string().trim().min(1).max(8192).refine((value) => !/[\u0000\uD800-\uDFFF]/u.test(value))
export const timezone = z.string().min(1).max(80).refine((zone) => {
  try { zoneFormatter(zone); return !/^[+-]/.test(zone) } catch { return false }
})
const cron = z.string().trim().max(128).refine((value) => !!parseCron(value))
const command = z.string().trim().min(1).max(8192).regex(/^[^\r\n\u0000\uD800-\uDFFF]+$/u)
const at = z.iso.datetime({ offset: true }).refine((value) =>
  /T\d\d:\d\d:\d\d/.test(value) && Number.isFinite(Date.parse(value)))
const cooldownMs = z.int().min(60_000).max(7 * 86_400_000)
const base = { request_id: identifier, task, timezone: timezone.optional() }
export const schedule = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('once'), at }),
  z.strictObject({ ...base, kind: z.literal('recurring'), cron }),
  z.strictObject({ ...base, kind: z.literal('watch'), cron, command, cooldownMs: cooldownMs.optional() }),
])

export const routineId = z.strictObject({ id: identifier })
export const control = z.strictObject({ id: identifier, operation: z.enum(['pause', 'resume', 'cancel']) })
type Schedule = z.infer<typeof schedule>
export type Control = z.infer<typeof control>
export function scheduleValues(input: Schedule, defaultZone: string) {
  return {
    request_id: input.request_id, kind: input.kind, task: input.task,
    timezone: input.timezone ?? defaultZone,
    at: input.kind === 'once' ? Date.parse(input.at) : null,
    cron: input.kind === 'once' ? null : input.cron.split(/\s+/).join(' '),
    command: input.kind === 'watch' ? input.command : null,
    cooldownMs: input.kind === 'watch' ? input.cooldownMs ?? 6 * 3_600_000 : null,
  }
}
export type ScheduleValues = ReturnType<typeof scheduleValues>
