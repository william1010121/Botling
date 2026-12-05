import { and, count, eq } from 'drizzle-orm'
import { frameRefs, messages, pluginTabs } from '../db/schema.ts'
import type { Manifest } from '../plugins/manifest.ts'
import type { Transaction } from '../db/init.ts'
import { EffectConflict, EffectDenied, EffectLimit } from './errors.ts'
import type { Effect } from './input.ts'

type SlotEffect = Extract<Effect, { op: `slots.${string}` }>
type Scope = { projectId: string; pluginId: string; revision: string }
type UI = { readonly [Slot in keyof Manifest['ui']]: readonly Manifest['ui'][Slot][number][] }

export function slots(tx: Transaction, scope: Scope, ui: UI, effect: SlotEffect) {
  const slot = 'slot' in effect ? effect.slot : 'tabs'
  if (!ui[slot].some((view) => view.entry && view.id === effect.contribution)) throw new EffectDenied()
  const { projectId, pluginId, revision } = scope
  const { contribution } = effect
  if (effect.op === 'slots.getTab' || effect.op === 'slots.setTab') {
    const where = and(eq(pluginTabs.projectId, projectId), eq(pluginTabs.pluginId, pluginId),
      eq(pluginTabs.contribution, contribution))
    const row = tx.select().from(pluginTabs).where(where).get()
    if (effect.op === 'slots.getTab') return row ? { ...row, data: JSON.parse(row.data) } : null
    if ((row?.version ?? 0) !== effect.version) throw new EffectConflict()
    const saved = { projectId, pluginId, revision, contribution, version: effect.version + 1,
      data: JSON.stringify(effect.data) }
    if (row) tx.update(pluginTabs).set(saved).where(where).run()
    else {
      const size = tx.select({ size: count() }).from(pluginTabs)
        .where(and(eq(pluginTabs.projectId, projectId), eq(pluginTabs.pluginId, pluginId))).get()!.size
      if (size >= 128) throw new EffectLimit()
      tx.insert(pluginTabs).values(saved).run()
    }
    return { ...saved, data: effect.data }
  }
  const where = and(eq(frameRefs.projectId, projectId), eq(frameRefs.id, effect.id))
  const row = tx.select().from(frameRefs).where(where).get()
  if (row && (row.pluginId !== pluginId || row.slot !== effect.slot || row.contribution !== contribution)) {
    throw new EffectConflict()
  }
  if (effect.op === 'slots.getFrame') return row ? { ...row, data: JSON.parse(row.data) } : null
  if ((row?.version ?? 0) !== effect.version) throw new EffectConflict()
  if (effect.op === 'slots.removeFrame') {
    if (row) {
      tx.update(frameRefs).set({ removed: true, version: effect.version + 1 }).where(where).run()
    }
    return { version: row ? effect.version + 1 : 0 }
  }
  if (effect.messageId !== undefined && !tx.select({ id: messages.id }).from(messages).where(and(
    eq(messages.projectId, projectId), eq(messages.id, effect.messageId),
  )).get()) throw new EffectDenied()
  if (row && row.messageId !== (effect.messageId ?? null)) throw new EffectConflict()
  const saved = { projectId, pluginId, revision, contribution, id: effect.id, slot: effect.slot,
    version: effect.version + 1, messageId: effect.messageId, fallback: effect.fallback,
    data: JSON.stringify(effect.data), removed: false }
  if (row) tx.update(frameRefs).set(saved).where(where).run()
  else {
    const size = tx.select({ size: count() }).from(frameRefs)
      .where(and(eq(frameRefs.projectId, projectId), eq(frameRefs.pluginId, pluginId))).get()!.size
    if (size >= 256) throw new EffectLimit()
    tx.insert(frameRefs).values(saved).run()
  }
  return { ...saved, data: effect.data }
}
