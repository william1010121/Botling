import { z } from 'zod'
import { efforts, engines, permissionModes } from '../engines/adapter.ts'

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const text = z.string().min(1).max(8_192)
const requestId = identifier

export const projectInput = z.strictObject({ id: identifier, name: z.string().min(1).max(128) })
export const messageInput = z.strictObject({ requestId, text })
export const workerInput = z.strictObject({ requestId, task: text, engine: z.enum(engines).optional() })
const selection = {
  engine: z.enum(engines).optional(),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,199}$/).optional(),
  effort: z.enum(efforts).optional(),
}
const validChoice = ({ engine, model, effort }: z.infer<z.ZodObject<typeof selection>>) =>
  (!model && !effort) || (!!engine && engine !== 'mock' && (engine === 'claude' || effort !== 'max'))

const projectFields = {
  cwd: z.string().min(1).max(4096).nullable().optional(),
  permissionMode: z.enum(permissionModes).optional(),
  defaultWorkerEngine: selection.engine.nullable(),
  defaultWorkerModel: selection.model.nullable(),
  defaultWorkerEffort: selection.effort.nullable(),
}
export const projectSettingsInput = projectInput.extend(projectFields)
export const projectPatchInput = z.strictObject({ name: projectInput.shape.name.optional(), ...projectFields })
  .refine((input) => Object.keys(input).length > 0)

export const pilotMessageInput = messageInput.extend({
  ...selection, text: z.string().max(16_384), attachmentIds: z.array(z.uuid()).max(16).optional(),
}).refine(validChoice).refine(({ text }) => text.length <= 8_192 || /^〔Note 旁註 c-\d{4,}(?: · 追問)?〕/.test(text))
  .refine(({ text, attachmentIds = [] }) =>
  (text.length > 0 || attachmentIds.length > 0) && new Set(attachmentIds).size === attachmentIds.length)
export const pilotWorkerInput = workerInput.extend(selection).refine((input) => !input.engine || validChoice(input))
export const approvalInput = z.strictObject({ kind: z.enum(['reply', 'approve']), prompt: text })
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1)
export const decisionInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reply'), version, text }),
  z.strictObject({ kind: z.literal('approve'), version, decision: z.enum(['allow', 'deny']) }),
])

const metaVersion = z.int().min(0).max(Number.MAX_SAFE_INTEGER - 1)
/** Message metadata keys; a new key is a new branch here, with no schema migration.
 * The stored JSON stays at 16 KiB; escaping non-ASCII as \uXXXX at most triples it, inside the 64 KiB body. */
export const messageMetaInput = z.discriminatedUnion('key', [
  z.strictObject({ key: z.literal('replyTo'), version: metaVersion, value: z.int().positive().nullable() }),
  z.strictObject({ key: z.literal('reactions'), version: metaVersion, value: z.array(z.strictObject({
    emoji: z.string().min(1).max(16), actor: z.string().min(1).max(200),
  })).max(60) }),
  z.strictObject({ key: z.literal('choices'), version: metaVersion, value: z.strictObject({
    options: z.array(z.strictObject({ label: z.string().min(1).max(400), detail: z.string().max(400).optional() }))
      .min(1).max(20),
    chosen: z.int().nonnegative().max(19).nullable().optional(),
    answer: z.string().max(4_000).nullable().optional(),
  }).refine(({ options, chosen }) => chosen == null || chosen < options.length).nullable() }),
]).refine(({ value }) => Buffer.byteLength(JSON.stringify(value)) <= 16_384)
