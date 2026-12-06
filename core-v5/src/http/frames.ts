import type { Context } from 'hono'
import { and, eq, sql } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { EffectConflict, EffectDenied, EffectLimit } from '../host/errors.ts'
import type { Database } from '../db/init.ts'
import { frameRefs, messages, projects } from '../db/schema.ts'
import { StalePluginRevision, UnknownPluginCommand, type PluginHost } from '../plugins/host.ts'
import { pluginId } from '../plugins/manifest.ts'
import { identifier } from './input.ts'

export const frameSlots = z.enum(['tabs', 'chatCards', 'pinItems'])
const revision = z.string().regex(/^[A-Za-z0-9.+-]{1,256}$/)
const path = z.string().max(512).regex(/^(?:[\w.-]+\/)*[\w.-]+$/)
export const frameRef = z.strictObject({ pluginId, revision, slot: frameSlots, contribution: pluginId })
export const frameCall = z.strictObject({
  ...frameRef.shape,
  projectId: identifier,
  instance: identifier.optional(),
  command: pluginId,
  params: z.json(),
})

export const frameRecord = frameRef.omit({ slot: true }).extend({
  slot: z.enum(['chatCards', 'pinItems']),
  id: identifier,
  messageId: z.int().positive().optional(),
  fallback: z.string().min(1).max(8192),
  data: z.json().refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 2048),
}).refine(({ slot, messageId }) => (slot === 'chatCards') === (messageId !== undefined))

export function saveFrameRecord(db: Database, projectId: string, input: z.infer<typeof frameRecord>) {
  if (input.messageId !== undefined && !db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.projectId, projectId), eq(messages.id, input.messageId),
  )).get()) throw new HTTPException(404)
  const saved = db.insert(frameRefs).values({ ...input, projectId, data: JSON.stringify(input.data) })
    .onConflictDoNothing().run()
  if (!saved.changes) {
    throw new HTTPException(409)
  }
}

/** The local operator takes a pin down: the row stays (its id cannot be reused)
 * but is hidden from snapshots and calls. */
export function removeFrameRecord(db: Database, projectId: string, id: string) {
  const removed = db.update(frameRefs).set({ removed: true, version: sql`${frameRefs.version} + 1` })
    .where(and(eq(frameRefs.projectId, projectId), eq(frameRefs.id, id), eq(frameRefs.slot, 'pinItems'),
      eq(frameRefs.removed, false))).run()
  if (!removed.changes) throw new HTTPException(404)
}

const contentTypes = new Map([
  ['html', 'text/html; charset=utf-8'], ['js', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'], ['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'],
])

export function frameAsset(c: Context, plugins: PluginHost) {
  const prefix = '/api/plugins/'
  const match = /^([^/]+)\/revisions\/([^/]+)\/assets\/(.+)$/.exec(c.req.path.slice(prefix.length))
  if (!match) throw new HTTPException(404)
  const [, plugin, rev, file] = match
  if (!pluginId.safeParse(plugin).success || !revision.safeParse(rev).success ||
    !path.safeParse(file).success || file.split('/').some((part) => part === '.' || part === '..')) {
    throw new HTTPException(404)
  }
  const type = contentTypes.get(file.split('.').at(-1) ?? '')
  const asset = type && plugins.asset(plugin, rev, file)
  if (!asset || !type) throw new HTTPException(404)
  return new Response(new Uint8Array(asset), {
    headers: {
      'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'",
    },
  })
}

export async function dispatchFrame(db: Database, plugins: PluginHost, input: z.infer<typeof frameCall>) {
  const { pluginId, revision, slot, contribution, projectId, instance, command, params } = input
  if (!db.select().from(projects).where(eq(projects.id, projectId)).get()) throw new HTTPException(404)
  const readRecord = () => instance && db.select({ data: frameRefs.data, version: frameRefs.version })
    .from(frameRefs)
    .where(and(eq(frameRefs.projectId, projectId), eq(frameRefs.id, instance), eq(frameRefs.slot, slot),
      eq(frameRefs.removed, false),
      eq(frameRefs.pluginId, pluginId), eq(frameRefs.revision, revision), eq(frameRefs.contribution, contribution)))
    .get()
  const record = readRecord()
  if (slot === 'tabs' ? instance !== undefined : !record) throw new HTTPException(404)
  try {
    return await plugins.dispatchFrame(pluginId, revision, slot, contribution, command, params, {
      projectId, instance, data: record ? JSON.parse(record.data) : undefined,
    }, () => {
      if (!record) return true
      const current = readRecord()
      return !!current && current.version === record.version
    })
  } catch (error) {
    if (error instanceof StalePluginRevision) throw new HTTPException(409)
    if (error instanceof UnknownPluginCommand) throw new HTTPException(404)
    if (error instanceof EffectDenied) throw new HTTPException(403)
    if (error instanceof EffectConflict) throw new HTTPException(409)
    if (error instanceof EffectLimit) throw new HTTPException(429)
    throw new HTTPException(422)
  }
}
