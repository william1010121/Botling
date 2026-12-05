import { createHash } from 'node:crypto'
import { z } from 'zod'
import { routines, routineOccurrences } from '../db/schema.ts'
import { identifier } from '../http/input.ts'
import { parseCron } from './cron.ts'
import { schedule, scheduleValues, timezone } from './input.ts'
import type { Transaction } from '../db/init.ts'

const swiftEpoch = Date.UTC(2001, 0, 1)
const swift = z.number().min(-swiftEpoch / 1000).max((Date.UTC(9999, 0, 1) - swiftEpoch) / 1000)
const ms = (seconds: number) => Math.round(swiftEpoch + seconds * 1000)
const scheduled = z.object({
  id: z.string().min(1).max(512), requestID: z.string().min(1).max(512),
  kind: z.enum(['once', 'recurring']), task: z.string().min(1).max(16_384), timezone,
  state: z.enum(['pending', 'paused', 'claimed', 'fired', 'cancelled']),
  createdAt: swift, baseline: swift, at: swift.optional(), lastClaim: swift.optional(), cron: z.string().optional(),
})
export const routineBackupSchema = z.strictObject({
  scheduled: z.strictObject({ version: z.literal(1), routines: z.array(scheduled).max(1000) }).optional(),
  cron: z.string().max(256 * 1024).optional(),
  timezone: timezone.optional(),
  routineRuns: z.record(z.string(), swift).optional(),
  routineWatches: z.record(z.string(), z.object({ wokeAt: z.int().nonnegative().nullable() })).optional(),
}).refine((backup) => backup.cron === undefined || backup.timezone !== undefined)

function sourceId(id: string, namespace: string) {
  if (namespace === 'scheduled' && identifier.safeParse(id).success) return id
  return createHash('sha256').update(JSON.stringify([namespace, id])).digest('hex')
}

function savedSchedule(task: string, cron: string, request_id: string, timezone: string) {
  const watch = /^([^:：]*?\S)\s*(?::\s|：)\s*!([^\r\n]+)$/.exec(task)
  return schedule.parse(watch ? { kind: 'watch', task: watch[1], command: watch[2], cron, request_id, timezone } :
    { kind: 'recurring', task, cron, request_id, timezone })
}

export function importRoutineBackup(tx: Transaction, projectId: string,
  backup: z.infer<typeof routineBackupSchema>, now: number) {
  const statuses = {
    pending: 'active', paused: 'paused', claimed: 'delivery_uncertain', fired: 'fired', cancelled: 'cancelled',
  } as const
  const rows: (typeof routines.$inferInsert)[] = (backup.scheduled?.routines ?? []).map((job) => {
    const request_id = sourceId(job.requestID, 'scheduled')
    if ((job.kind === 'once' && (job.at === undefined || job.cron !== undefined)) ||
      (job.kind === 'recurring' && (!job.cron || job.at !== undefined))) throw new Error('Invalid legacy routine')
    const input = job.kind === 'once' ? schedule.parse({
      kind: 'once', task: job.task, at: new Date(ms(job.at!)).toISOString(), request_id,
    }) : savedSchedule(job.task, job.cron!, request_id, job.timezone)
    return { ...scheduleValues(input, job.timezone), projectId, id: sourceId(job.id, 'scheduled'), sourceId: job.id,
      status: statuses[job.state], createdAt: ms(job.createdAt), baseline: ms(job.baseline),
      lastDue: job.lastClaim === undefined ? null : ms(job.lastClaim),
      lastWake: ownWatch(backup.routineWatches, job.id),
    }
  })
  const fileRows = new Map<string, typeof routines.$inferInsert>()
  for (const line of backup.cron?.split(/\r?\n/) ?? []) {
    const trimmed = line.trim()
    const isPaused = trimmed.startsWith('#')
    const content = isPaused ? trimmed.slice(1).trim() : trimmed
    const parsed = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\S.*)$/.exec(content)
    const once = /^@once\s+(\S.*)$/.exec(content)
    const cron = parsed?.[1].split(/\s+/).join(' ')
    if (!once && (!cron || !parseCron(cron))) continue
    const source = once ? `@once ${once[1]}` : `${cron} ${parsed![2]}`
    const id = sourceId(source, 'cron')
    const timezone = backup.timezone!
    const input = once ? schedule.parse({
      kind: 'once', task: once[1], at: new Date(now).toISOString(), timezone, request_id: id,
    }) : savedSchedule(parsed![2], cron!, id, timezone)
    const last = backup.routineRuns && Object.hasOwn(backup.routineRuns, source)
      ? backup.routineRuns[source] : undefined
    const row = { ...scheduleValues(input, timezone), projectId, id, sourceId: source,
      status: isPaused ? 'paused' as const : 'active' as const, createdAt: now,
      baseline: last === undefined ? now : ms(last),
      lastWake: ownWatch(backup.routineWatches, ('cron:' + source).slice(0, 2200)),
    }
    if (!fileRows.has(id) || !isPaused) fileRows.set(id, row)
  }
  rows.push(...fileRows.values())
  if (rows.length > 1000 || rows.filter(({ status }) => status === 'active').length > 100) {
    throw new Error('Legacy routine backup exceeds the project schedule budget')
  }
  for (const row of rows) {
    tx.insert(routines).values(row).run()
    const dueAt = row.lastDue ?? (row.status === 'fired' || row.status === 'delivery_uncertain' ? row.at : null)
    if (dueAt !== null && dueAt !== undefined) {
      tx.insert(routineOccurrences).values({
        projectId, routineId: row.id, dueAt, outcome: 'legacy',
        state: row.status === 'delivery_uncertain' ? 'delivery_uncertain' : 'quiet',
      }).run()
    }
  }
  return rows.length
}

function ownWatch(watches: z.infer<typeof routineBackupSchema>['routineWatches'], key: string) {
  return watches && Object.hasOwn(watches, key) ? watches[key].wokeAt : null
}
