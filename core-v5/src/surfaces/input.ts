import { z } from 'zod'
import { byteBudget } from '../host/input.ts'
import { identifier, messageInput } from '../http/input.ts'

import { surfaceId } from './declaration.ts'

const version = z.int().positive().max(Number.MAX_SAFE_INTEGER - 1)
const shortText = z.string().min(1).max(512)
const timestamp = z.int().nonnegative().max(8_640_000_000_000_000)
export const targetInput = z.strictObject({ surfaceId, entityId: identifier.optional() })
const ref = z.strictObject({ surfaceId, entityId: identifier, version: version.optional() })
export type Ref = z.infer<typeof ref>
export const refsInput = z.array(ref).max(8)
export const openInput = z.strictObject({ target: targetInput })
const bounded = <T extends z.ZodType>(schema: T, limit = 8192) =>
  schema.refine((input) => byteBudget(input, limit))
const create = z.strictObject({
  requestId: identifier, kind: z.literal('create'), target: z.strictObject({ surfaceId }),
  refs: refsInput.default([]), input: z.json(),
})
const link = z.strictObject({
  requestId: identifier, kind: z.literal('link'), target: targetInput,
  refs: refsInput.min(1), summary: shortText.optional(),
})
const confirm = z.strictObject({
  requestId: identifier, kind: z.literal('confirm'), target: targetInput.required(),
  expectedVersion: version,
})
export const observationInput = z.strictObject({
  runId: identifier, cohort: identifier, metric: identifier, sourceSeq: version, observedAt: timestamp,
  done: z.int().nonnegative(), total: z.int().positive(), evidence: ref,
}).refine(({ done, total }) => done <= total)
export type Observation = z.infer<typeof observationInput>

const observe = z.strictObject({
  requestId: identifier, kind: z.literal('observe'), target: targetInput.required(),
  expectedVersion: version,
  input: observationInput,
})
export const commandInput = bounded(z.discriminatedUnion('kind', [create, link, confirm, observe]))
export const observeEffect = z.strictObject({
  hostEffects: z.tuple([observe.omit({ target: true, kind: true })]),
})
export const threadInput = messageInput.extend({ entityId: identifier.optional() })

const decisionOption = z.strictObject({
  id: identifier, label: shortText, result: z.enum(['approved', 'rejected']),
})
export type DecisionOption = z.infer<typeof decisionOption>
const gate = z.strictObject({
  gate: identifier, evidence: refsInput.min(1), options: z.array(decisionOption).min(2).max(8)
    .refine((options) => new Set(options.map(({ id }) => id)).size === options.length),
  dueAt: timestamp.optional(), previousId: identifier.optional(),
})
const events = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('incident'), incidentId: identifier, severity: z.enum(['urgent', 'critical']),
    summary: shortText, evidence: refsInput.min(1) }),
  z.strictObject({ kind: z.literal('decision'), ...gate.shape }),
  z.strictObject({ kind: z.literal('milestone'), summary: shortText, state: identifier }),
  z.strictObject({
    kind: z.literal('blocker'), summary: shortText, state: z.enum(['blocked', 'cleared', 'escalated']),
  }),
  z.strictObject({ kind: z.literal('progress'), summary: shortText }),
  z.strictObject({ kind: z.literal('diagnostic'), summary: shortText }),
  z.strictObject({ kind: z.literal('heartbeat') }),
])
export const eventInput = bounded(z.strictObject({
  sourceEventId: identifier, target: targetInput.required(), event: events, historical: z.boolean().default(false),
}))
export const resolveInput = z.strictObject({
  requestId: identifier, expectedVersion: version, optionId: identifier,
})
export const withdrawInput = resolveInput.omit({ optionId: true })
export type Notice = z.infer<typeof events>
export type Command = z.infer<typeof commandInput>
export type Target = z.infer<typeof targetInput>
