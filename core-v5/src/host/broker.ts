import { randomUUID } from 'node:crypto'
import { and, count, eq } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database, Transaction } from '../db/init.ts'
import { idempotencyKeys, pluginGrants, projects, slashReceipts } from '../db/schema.ts'
import type { Changes } from '../http/events.ts'
import type { WorkerManager } from '../workers/manager.ts'
import { cancelQueued, scopedDispatch, scopedWorker, scopedWorkers, type Owner } from '../workers/scoped.ts'
import { EffectConflict, EffectDenied, EffectLimit } from './errors.ts'
import { byteBudget, envelope, type Effect, type grantInput } from './input.ts'
import { records } from './records.ts'
import { slots } from './slots.ts'
import { workspaceFile } from './workspace-fs.ts'

type Grant = typeof pluginGrants.$inferSelect
type UI = Parameters<typeof slots>[2]
export type Identity = Pick<Grant, 'pluginId' | 'revision'>
type Scope = Identity & { projectId: string }
type Slash = { actor: string; requestId: string; text: string }
type Invocation = Scope & {
  live: () => boolean
  declares: readonly string[]
  ui: UI
  slash?: Slash
}
type Host = Readonly<Pick<WorkerManager, 'kick' | 'cancelScoped' | 'engineFor' | 'refreshPluginAuthority'>>
type Catalog = (identity: Identity) => {
  readonly capabilities?: readonly string[]
  readonly surface?: unknown
} | undefined
const immediate = { behavior: 'immediate' } as const

export class EffectBroker {
  readonly #rates = new Map<string, { end: number; used: number }>()
  #running = 0

  readonly #db: Database
  readonly #workers: Host
  readonly #changes: Changes
  readonly #active: Catalog

  constructor(db: Database, workers: Host, changes: Changes, active: Catalog) {
    this.#db = db
    this.#workers = workers
    this.#changes = changes
    this.#active = active
  }

  #where({ projectId, pluginId }: Scope) {
    return and(eq(pluginGrants.projectId, projectId), eq(pluginGrants.pluginId, pluginId))
  }

  #grant(scope: Scope) {
    const row = this.#db.select().from(pluginGrants).where(this.#where(scope)).get()
    return row?.revision === scope.revision ? row : undefined
  }

  authorize(projectId: string, input: z.infer<typeof grantInput>) {
    const manifest = this.#active(input)
    if (!manifest || !input.capabilities.every((capability) => manifest.capabilities?.includes(capability))) {
      throw new EffectDenied()
    }
    const scope = { projectId, ...input }
    if (input.capabilities.length) {
      const project = eq(pluginGrants.projectId, projectId)
      const row = this.#db.select().from(pluginGrants).where(this.#where(scope)).get()
      if (!row && this.#db.select({ size: count() }).from(pluginGrants).where(project).get()!.size >= 128) {
        throw new EffectLimit()
      }
      const auth = { revision: input.revision, capabilities: input.capabilities, workerScopes: input.workerScopes }
      if (row?.revision === auth.revision && sameSet(row.capabilities, auth.capabilities) &&
        sameSet(row.workerScopes, auth.workerScopes)) return
      this.#db.insert(pluginGrants).values({ ...scope, epoch: randomUUID() }).onConflictDoUpdate({
        target: [pluginGrants.projectId, pluginGrants.pluginId], set: { ...auth, epoch: randomUUID() },
      }).run()
    } else {
      this.#db.delete(pluginGrants).where(and(this.#where(scope), eq(pluginGrants.revision, input.revision))).run()
    }
    this.#workers.refreshPluginAuthority()
    this.#changes.publish(projectId, input.pluginId)
  }

  setSurfaceGrant(projectId: string, identity: Identity, granted: boolean) {
    if (!this.#active(identity)?.surface) throw new EffectDenied()
    const current = this.#grant({ projectId, ...identity })
    const capabilities = (current?.capabilities ?? []).filter((capability) => capability !== 'surfaces')
    if (granted) capabilities.push('surfaces')
    this.authorize(projectId, { ...identity, capabilities, workerScopes: current?.workerScopes ?? [] })
  }

  surfaceEpoch(scope: Scope) {
    const grant = this.#grant(scope)
    if (grant?.capabilities.includes('surfaces') && this.#active(scope)?.capabilities?.includes('surfaces')) {
      return grant.epoch
    }
  }

  workerAllowed = (owner: Owner) => {
    const grant = this.#grant(owner)
    return grant?.epoch === owner.epoch && grant.workerScopes.includes(owner.executionScope) &&
      grant.capabilities.includes('workers') && !!this.#active(owner)?.capabilities?.includes('workers')
  }

  hookAuthority(scope: Scope) {
    const grant = this.#grant(scope)
    if (!grant?.capabilities.includes('hooks') || !this.#active(scope)?.capabilities?.includes('hooks')) return
    return () => !!this.#active(scope)?.capabilities?.includes('hooks') && this.#grant(scope)?.epoch === grant.epoch
  }

  subscription(scope: Scope) {
    const grant = this.#grant(scope)
    if (!grant?.capabilities.includes('events') || !this.#active(scope)?.capabilities?.includes('events')) {
      throw new EffectDenied()
    }
    return () => !!this.#active(scope)?.capabilities?.includes('events') &&
      this.#grant(scope)?.epoch === grant.epoch
  }

  discardInactiveGrants() {
    const inactive = this.#db.select().from(pluginGrants).all().filter((row) => !this.#active(row))
    if (inactive.length) this.#db.transaction((tx) => {
      for (const row of inactive) tx.delete(pluginGrants).where(this.#where(row)).run()
    }, immediate)
  }

  replay(projectId: string, slash: Slash) {
    const row = this.#db.select().from(slashReceipts).where(and(eq(slashReceipts.projectId, projectId),
      eq(slashReceipts.actor, slash.actor), eq(slashReceipts.requestId, slash.requestId))).get()
    if (!row) return
    if (row.text !== slash.text) throw new EffectConflict()
    return { result: row.result }
  }

  async invoke(invocation: Invocation, run: () => unknown) {
    const { projectId, pluginId, live, slash, declares } = invocation
    const prior = slash && this.replay(projectId, slash)
    if (prior) return prior.result
    const grant = declares.length ? this.#grant(invocation) : undefined
    const projectRow = () => this.#db.select({ cwd: projects.cwd }).from(projects)
      .where(eq(projects.id, projectId)).get()
    const workspace = declares.includes('workspace-fs') ? projectRow()?.cwd : undefined
    const key = JSON.stringify([projectId, pluginId])
    if (declares.length || slash) this.#take(key)
    let output: unknown
    try {
      output = await run()
    } finally {
      if (declares.length || slash) this.#running--
    }
    const project = projectRow()
    if (!live() || !project) {
      throw new EffectDenied()
    }
    const hasEffects = !!output && typeof output === 'object' && Object.hasOwn(output, 'hostEffects')
    if (!hasEffects && !slash) return output
    const replay = slash && this.replay(projectId, slash)
    if (replay) return replay.result

    const request = hasEffects ? envelope.safeParse(output) : undefined
    if (request && (!grant || grant.epoch !== this.#grant(invocation)?.epoch)) throw new EffectDenied()
    if (request && !request.success) throw new EffectLimit()
    const effects = request?.data?.hostEffects ?? []
    for (const effect of effects) {
      const capability = effect.op.startsWith('fs.') ? 'workspace-fs' : effect.op.split('.')[0]
      if (!declares.includes(capability) || !grant?.capabilities.includes(capability) ||
          !this.#active(invocation)?.capabilities?.includes(capability)) throw new EffectDenied()
      if ('scope' in effect && !grant?.workerScopes.includes(effect.scope)) throw new EffectDenied()
    }
    if (effects.some((effect) => effect.op.startsWith('fs.'))) {
      const [effect] = effects
      // Files cannot take part in a SQLite transaction or a durable slash receipt.
      if (slash || effects.length !== 1 || (effect.op !== 'fs.read' && effect.op !== 'fs.write')) {
        throw new EffectDenied()
      }
      const value = request?.data?.value ?? null
      if (!byteBudget(value, 8 * 1024)) throw new EffectLimit()
      if (!workspace || workspace !== project.cwd) throw new EffectDenied()
      const response = workspaceFile(workspace, pluginId, effect)
      if (effect.op === 'fs.write') this.#changes.publish(projectId, pluginId)
      return { value, effects: [response] }
    }
    if (request && !byteBudget(request.data, 32 * 1024)) throw new EffectLimit()

    const cancel: string[] = []
    const result = this.#db.transaction((tx) => {
      const responses = effects.map((effect) => this.#execute(tx, invocation, grant!, effect, cancel))
      const result = request?.success ? { value: request.data.value ?? null, effects: responses } : output ?? null
      if (!byteBudget(result, 48 * 1024)) throw new EffectLimit()
      if (slash) {
        const used = tx.select({ id: idempotencyKeys.messageId }).from(idempotencyKeys)
          .where(and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.actor, slash.actor),
            eq(idempotencyKeys.operation, 'message'), eq(idempotencyKeys.requestId, slash.requestId))).get()
        if (used) throw new EffectConflict()
        tx.insert(slashReceipts).values({ projectId, ...slash, result: { slash: true, result } }).run()
      }
      return result
    }, immediate)
    for (const id of cancel) this.#workers.cancelScoped(id)
    if (effects.some(isMutation)) {
      this.#changes.publish(projectId, pluginId)
      this.#workers.kick()
    }
    return slash ? { slash: true, result } : result
  }

  #execute(tx: Transaction, scope: Invocation, grant: Grant, effect: Effect, cancel: string[]): unknown {
    switch (effect.op) {
      case 'fs.read': case 'fs.write': throw new EffectDenied()
      case 'records.get': case 'records.list': case 'records.put': case 'records.remove':
        return records(tx, { projectId: scope.projectId, pluginId: scope.pluginId }, effect)
      case 'slots.getTab': case 'slots.setTab': case 'slots.putFrame': case 'slots.removeFrame': case 'slots.getFrame':
        return slots(tx, scope, scope.ui, effect)
      default: {
        const owner = { projectId: scope.projectId, pluginId: scope.pluginId, executionScope: effect.scope }
        if (effect.op === 'workers.list') return scopedWorkers(tx, owner, effect.before)
        if (effect.op === 'workers.get') return scopedWorker(tx, owner, effect.id) ?? null
        if (effect.op === 'workers.cancel') {
          const row = cancelQueued(tx, owner, effect.id)
          if (row?.status === 'running') cancel.push(row.id)
          return row ?? null
        }
        const engine = this.#workers.engineFor(effect.engine)
        if (!engine) throw new EffectConflict()
        const row = scopedDispatch(tx, { ...owner, epoch: grant.epoch, revision: scope.revision }, effect, engine)
        if (!row) throw new EffectConflict()
        return row
      }
    }
  }

  #take(key: string) {
    const now = performance.now()
    for (const [key, bucket] of this.#rates) if (bucket.end <= now) this.#rates.delete(key)
    let bucket = this.#rates.get(key)
    if (this.#running >= 16 || (!bucket && this.#rates.size >= 512) || (bucket && bucket.used >= 32)) {
      throw new EffectLimit()
    }
    if (!bucket) {
      bucket = { end: now + 10_000, used: 0 }
      this.#rates.set(key, bucket)
    }
    bucket.used++
    this.#running++
  }
}

function sameSet(left: string[], right: string[]) {
  return left.length === right.length && right.every((value) => left.includes(value))
}

function isMutation(effect: Effect) {
  return effect.op === 'records.put' || effect.op === 'records.remove' || effect.op === 'workers.handoff' ||
    effect.op === 'workers.cancel' || effect.op === 'slots.setTab' || effect.op === 'slots.putFrame' ||
    effect.op === 'slots.removeFrame'
}
