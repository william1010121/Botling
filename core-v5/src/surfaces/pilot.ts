import { z } from 'zod'
import { identifier } from '../http/input.ts'
import { EffectConflict, EffectDenied } from '../host/errors.ts'

export const researchSurface = 'research-os'
export const duelSurface = 'design-duel-pilot'
const title = z.string().min(1).max(256)
const details = z.string().min(1).max(2048)
const stamp = z.int().nonnegative()
const researchInput = z.strictObject({
  title, outcome: details, deliverableIds: z.array(identifier).min(1).max(16),
  dependsOn: z.array(identifier).max(16), status: z.enum(['decision', 'running', 'waiting', 'ready']),
  blocker: details.optional(), owner: title, priority: z.enum(['required', 'normal']),
  source: title, observedAt: stamp,
  resources: z.array(z.strictObject({ host: identifier, kind: z.enum(['CPU', 'GPU']),
    device: identifier, occupant: title, observedAt: stamp })).max(16),
})
const duelInput = z.strictObject({ title, brief: details })

export function createData(surfaceId: string, input: unknown) {
  if (surfaceId === researchSurface) return { ...researchInput.parse(input), kind: 'workstream' as const }
  if (surfaceId === duelSurface) return { ...duelInput.parse(input), kind: 'duel' as const, status: 'plan' as const }
  throw new EffectDenied()
}

export function confirmDuel(surfaceId: string, input: unknown) {
  if (surfaceId !== duelSurface) throw new EffectDenied()
  const row = duelInput.extend({ kind: z.literal('duel'), status: z.literal('plan') }).safeParse(input)
  if (!row.success) throw new EffectConflict()
  return { ...row.data, status: 'confirmed' as const }
}

export const staleAfter = 30 * 60_000
