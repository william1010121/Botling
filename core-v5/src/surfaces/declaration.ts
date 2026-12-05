import { z } from 'zod'
import type { Tool } from '../mcp/tools.ts'

export const surfaceId = z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/).max(128)
export const manifestSurface = z.strictObject({
  schemaVersion: z.literal(1),
  viewContribution: surfaceId.optional(),
  executionScopes: z.array(z.enum(['thread', 'command'])).max(2),
  allowedToolsByRole: z.strictObject({ worker: z.array(surfaceId).max(32) }),
  sharedReadTools: z.array(surfaceId).max(32).default([]),
  acceptedCommands: z.array(z.enum(['open', 'create', 'link', 'confirm', 'observe'])).max(5),
  acceptsFrom: z.array(surfaceId).max(32),
})

export function freezeSurface(surface: z.infer<typeof manifestSurface>) {
  const { executionScopes, allowedToolsByRole, sharedReadTools, acceptedCommands, acceptsFrom } = surface
  return Object.freeze({ ...surface, executionScopes: Object.freeze(executionScopes),
    allowedToolsByRole: Object.freeze({ worker: Object.freeze(allowedToolsByRole.worker) }),
    sharedReadTools: Object.freeze(sharedReadTools),
    acceptedCommands: Object.freeze(acceptedCommands), acceptsFrom: Object.freeze(acceptsFrom) })
}

export function validateSurface(pluginId: string, surface: ReturnType<typeof freezeSurface>,
  tabs: readonly { id: string; entry?: string }[], tools: ReadonlyMap<string, Tool>,
  capabilities?: readonly string[]) {
  const { viewContribution, allowedToolsByRole, acceptedCommands, sharedReadTools, executionScopes } = surface
  if (pluginId === 'chat' || !capabilities?.includes('surfaces') || !acceptedCommands.includes('open') ||
      (viewContribution && !tabs.some(({ id, entry }) => id === viewContribution && entry)) ||
      allowedToolsByRole.worker.some((id) => !tools.get(id)?.roles.includes('worker')) ||
      sharedReadTools.some((id) => !allowedToolsByRole.worker.includes(id)) ||
      (acceptedCommands.includes('confirm') && !executionScopes.includes('command')) ||
      [acceptedCommands, executionScopes, allowedToolsByRole.worker, sharedReadTools, surface.acceptsFrom]
        .some((list) => new Set<string>(list).size !== list.length)) throw new Error('Invalid Surface declaration')
}
