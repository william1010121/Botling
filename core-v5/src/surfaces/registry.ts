import { and, eq } from 'drizzle-orm'
import type { Database, Transaction } from '../db/init.ts'
import { messages, pluginTabs, projects } from '../db/schema.ts'
import { surfaceEntities as entities } from '../db/surface-schema.ts'
import { EffectConflict, EffectDenied } from '../host/errors.ts'
import type { EffectBroker } from '../host/broker.ts'
import type { PluginHost } from '../plugins/host.ts'
import type { Ref, Target } from './input.ts'

export const chat = 'chat'
export const surfaceWorkerScope = '@surface'
type Subject = { projectId: string; surfaceId: string; entityId?: string }
type Catalog = Readonly<Pick<PluginHost, 'list' | 'surfaceTool'>>
type Grants = Readonly<Pick<EffectBroker, 'surfaceEpoch'>>
export type Actor = Readonly<{
  projectId: string; actor: string; source: string; entityId?: string; live: () => boolean
}>

export class SurfaceRegistry {
  readonly #db: Database
  readonly #plugins: Catalog
  readonly #grants: Grants

  constructor(db: Database, plugins: Catalog, grants: Grants) {
    this.#db = db
    this.#plugins = plugins
    this.#grants = grants
  }

  active(projectId: string, surfaceId: string) {
    const manifest = this.#plugins.list().find(({ pluginId }) => pluginId === surfaceId)
    if (!manifest?.surface) return
    const epoch = this.#grants.surfaceEpoch({ projectId, ...manifest })
    if (epoch) return { manifest, declaration: manifest.surface, epoch }
  }

  list(projectId: string) {
    return [{ surfaceId: chat, title: 'Chat', view: { kind: 'chat' }, granted: true, schemaVersion: 1,
        executionScopes: ['thread'], tools: ['surface_open', 'surface_emit'] },
      ...this.#plugins.list().flatMap((manifest) => {
        const { pluginId: surfaceId, surface, revision } = manifest
        if (!surface) return []
        const tab = manifest.ui.tabs.find(({ id }) => id === surface.viewContribution)
        const granted = !!this.active(projectId, surfaceId)
        return [{ surfaceId, revision, title: tab?.title ?? surfaceId, schemaVersion: surface.schemaVersion, granted,
          executionScopes: granted ? surface.executionScopes : [],
          tools: granted ? [...surface.allowedToolsByRole.worker, 'surface_open', 'surface_emit'] : [],
          view: tab && {
            kind: 'frame', pluginId: surfaceId, revision, slot: 'tabs', contribution: tab.id, entry: tab.entry,
          } }]
      })]
  }

  tab(projectId: string, surfaceId: string) {
    const active = this.active(projectId, surfaceId)
    if (!active?.declaration.viewContribution) return
    const row = this.#db.select().from(pluginTabs).where(and(eq(pluginTabs.projectId, projectId),
      eq(pluginTabs.pluginId, surfaceId), eq(pluginTabs.revision, active.manifest.revision),
      eq(pluginTabs.contribution, active.declaration.viewContribution))).get()
    if (row) return { version: row.version, data: JSON.parse(row.data) }
  }

  authorize(actor: Actor, target: Target, operation: 'open' | 'create' | 'link' | 'confirm' | 'observe',
    crossSurface = false) {
    const { projectId, source, live } = actor
    if (!live() || !this.#db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get() ||
        (source !== chat && !this.active(projectId, source))) throw new EffectDenied()
    if (actor.entityId && source === target.surfaceId && actor.entityId !== target.entityId) {
      throw new EffectDenied()
    }
    if (target.surfaceId === chat) {
      if (operation !== 'open' && operation !== 'link') throw new EffectDenied()
      return
    }
    const active = this.active(projectId, target.surfaceId)
    if (!active?.declaration.acceptedCommands.includes(operation) ||
        (crossSurface && source !== target.surfaceId && !active.declaration.acceptsFrom.includes(source))) {
      throw new EffectDenied()
    }
    return active
  }

  requireEntity(db: Transaction, { projectId, surfaceId, entityId }: Subject) {
    if (!entityId || surfaceId === chat) throw new EffectConflict()
    const row = this.entity(db, { projectId, surfaceId, entityId })
    if (!row) throw new EffectConflict()
    return row
  }

  entity(db: Transaction, { projectId, surfaceId, entityId }: Required<Subject>) {
    return db.select().from(entities).where(and(eq(entities.projectId, projectId),
      eq(entities.surfaceId, surfaceId), eq(entities.id, entityId))).get()
  }

  checkRefs(db: Transaction, actor: Actor, refs: readonly Ref[], owns = false) {
    const { projectId, source, entityId } = actor
    for (const ref of refs) {
      if ((owns && (ref.surfaceId !== source || (entityId && entityId !== ref.entityId))) ||
          (ref.surfaceId !== chat && !this.active(projectId, ref.surfaceId))) throw new EffectDenied()
      if (ref.surfaceId === chat) {
        const id = Number(ref.entityId)
        if (ref.version !== undefined || String(id) !== ref.entityId || !Number.isSafeInteger(id) || id < 1 ||
            !db.select({ id: messages.id }).from(messages)
              .where(and(eq(messages.projectId, projectId), eq(messages.id, id))).get()) throw new EffectConflict()
      } else {
        const row = this.requireEntity(db, { projectId, ...ref })
        if (ref.version !== undefined && row.version !== ref.version) throw new EffectConflict()
      }
    }
  }

  tool(surfaceId: string, id: string) { return this.#plugins.surfaceTool(surfaceId, id) }
}
