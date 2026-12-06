import { z } from 'zod'
import { identifier, workerInput } from '../http/input.ts'
import { capabilities, pluginId } from '../plugins/manifest.ts'
import { workspaceFileLimit } from './workspace-fs.ts'

const key = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
const version = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1)
const scope = { scope: identifier }
const record = { key, version }
const slot = { contribution: pluginId }
const frame = { ...slot, slot: z.enum(['chatCards', 'pinItems']), id: identifier }
export const byteBudget = (value: unknown, limit: number) => Buffer.byteLength(JSON.stringify(value)) <= limit
const data = z.json().refine((value) => byteBudget(value, 2048))
const value = z.json().refine((value) => byteBudget(value, 8192))
const path = z.string().min(1).max(512)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
export const fsRead = z.strictObject({
  op: z.literal('fs.read'), path, maxBytes: z.int().min(1).max(workspaceFileLimit).optional(),
})
const fsWrite = z.strictObject({
  op: z.literal('fs.write'), path, content: z.string().max(workspaceFileLimit),
  expectedSha256: sha256.nullable().optional(),
})
const effect = z.discriminatedUnion('op', [
  fsRead, fsWrite,
  z.strictObject({ op: z.literal('records.get'), key }),
  z.strictObject({ op: z.literal('records.list'), before: key.optional() }),
  z.strictObject({ op: z.literal('records.put'), ...record, value }),
  z.strictObject({ op: z.literal('records.remove'), ...record }),
  z.strictObject({ op: z.literal('workers.handoff'), ...scope, ...workerInput.shape }),
  z.strictObject({ op: z.literal('workers.list'), ...scope, before: identifier.optional() }),
  z.strictObject({ op: z.literal('workers.get'), ...scope, id: identifier }),
  z.strictObject({ op: z.literal('workers.cancel'), ...scope, id: identifier }),
  z.strictObject({ op: z.literal('slots.getTab'), ...slot }),
  z.strictObject({ op: z.literal('slots.setTab'), ...slot, version, data }),
  z.strictObject({
    op: z.literal('slots.putFrame'), ...frame, version, data,
    fallback: z.string().min(1).max(8192).refine((text) => byteBudget(text, 8192)),
    messageId: z.int().positive().optional(),
  }).refine((input) => (input.slot === 'chatCards') === (input.messageId !== undefined)),
  z.strictObject({ op: z.literal('slots.getFrame'), ...frame }),
  z.strictObject({ op: z.literal('slots.removeFrame'), ...frame, version }),
])

export type Effect = z.infer<typeof effect>
export const envelope = z.strictObject({ hostEffects: z.array(effect).min(1).max(8), value: z.json().optional() })
export const grantInput = z.strictObject({
  pluginId, revision: z.string().regex(/^[A-Za-z0-9.+-]{1,256}$/),
  capabilities: z.array(capabilities).max(capabilities.options.length),
  workerScopes: z.array(identifier).max(16).default([]),
}).refine((input) => new Set(input.capabilities).size === input.capabilities.length &&
  new Set(input.workerScopes).size === input.workerScopes.length &&
  (input.workerScopes.length > 0) === input.capabilities.includes('workers'))
