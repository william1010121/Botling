import { z } from 'zod'
import { efforts, engines } from '../engines/adapter.ts'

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

export const pilotMessageInput = messageInput.extend(selection).refine(validChoice)
export const pilotWorkerInput = workerInput.extend(selection).refine(validChoice)
export const approvalInput = z.strictObject({ kind: z.enum(['reply', 'approve']), prompt: text })
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1)
export const decisionInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reply'), version, text }),
  z.strictObject({ kind: z.literal('approve'), version, decision: z.enum(['allow', 'deny']) }),
])
