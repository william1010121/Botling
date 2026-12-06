import { z } from 'zod'
import { EffectDenied, EffectLimit } from '../host/errors.ts'
import { byteBudget } from '../host/input.ts'
import { defineTool, type Tool } from '../mcp/tools.ts'
import { commandInput, observeEffect, openInput, refsInput, targetInput } from './input.ts'
import { chat, type Actor } from './registry.ts'
import type { RenderScope } from '../visuals/store.ts'
import type { Owner } from '../workers/scoped.ts'
import type { SurfaceRuntime } from './runtime.ts'

const emitInput = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), kind: z.enum(['create', 'link']),
  target: targetInput, refs: refsInput, input: z.json().optional(), summary: z.string().max(512).optional(),
})

function bus(runtime: SurfaceRuntime, source: string, entityId?: string) {
  const role = source === chat ? 'coordinator' : 'worker'
  function actor(projectId: string, live?: () => boolean): Actor {
    return { projectId, actor: JSON.stringify([role, source, entityId ?? null]), source, entityId,
      live: live ?? (() => false) }
  }
  return new Map<string, Tool>([
    ['surface_open', defineTool('Open an authorized Surface route or entity.', [role], openInput,
      ({ target }, context, live) => runtime.open(actor(context.projectId, live), target, true))],
    ['surface_emit', defineTool('Hand off selected entity references. Chat may also create a pilot entity.', [role],
      emitInput, (input, context, live) => {
        if (input.kind === 'create' && source !== chat) throw new EffectDenied()
        return runtime.command(actor(context.projectId, live), commandInput.parse(input), true)
      })],
  ])
}

export function chatSurfaceTools(runtime: SurfaceRuntime) { return bus(runtime, chat) }

export function bindSurfaceWorker(runtime: SurfaceRuntime, owner: Owner,
  visualTools?: (scope: Extract<RenderScope, { kind: 'thread' }>) => ReadonlyMap<string, Tool>) {
  const binding = runtime.workerBinding(owner)
  if (!binding) return
  const { job, active, cwd, engine } = binding
  const source = job.surfaceId
  const entityId = job.entityId ?? undefined
  const tools = bus(runtime, source, entityId)
  if (job.kind === 'thread' && visualTools) {
    const scope = { kind: 'thread', surfaceId: source, workerId: owner.workerId } as const
    for (const [id, tool] of visualTools(scope)) tools.set(id, tool)
  }
  for (const id of active.declaration.allowedToolsByRole.worker) {
    const handler = runtime.registry.tool(source, id)
    if (!handler?.roles.includes('worker')) return
    const validate = z.fromJSONSchema(handler.inputSchema)
    tools.set(id, { ...handler, roles: ['worker'], async invoke(input, context, live) {
      if (!live?.() || context.workerId !== owner.workerId || context.projectId !== owner.projectId ||
          context.role !== 'worker') throw new EffectDenied()
      if (!byteBudget(input, 8192)) throw new EffectLimit()
      validate.parse(input)
      const output = await handler.invoke(input, context, live)
      if (!live() || runtime.workerBinding(owner)?.active.manifest !== active.manifest) throw new EffectDenied()
      if (output && !byteBudget(output, 8192)) throw new EffectLimit()
      if (!(output && typeof output === 'object' && Object.hasOwn(output, 'hostEffects'))) return output
      if (!entityId || !active.declaration.acceptedCommands.includes('observe') || id !== 'research.observe') {
        throw new EffectDenied()
      }
      const { hostEffects: [effect] } = observeEffect.parse(output)
      return runtime.command({ projectId: owner.projectId, actor: JSON.stringify(['worker', source, entityId]),
        source, entityId, live }, { kind: 'observe', target: { surfaceId: source, entityId }, ...effect }, true)
    } })
  }
  return { cwd, engine, tools: () => tools, prompt: runtime.threadPrompt(binding) }
}
