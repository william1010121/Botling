import { and, count, desc, eq, lt } from 'drizzle-orm'
import { pluginRecords } from '../db/schema.ts'
import type { Transaction } from '../db/init.ts'
import { EffectConflict, EffectLimit } from './errors.ts'
import type { Effect } from './input.ts'

type Namespace = { projectId: string; pluginId: string }
type RecordEffect = Extract<Effect, { op: `records.${string}` }>
const fields = { key: pluginRecords.key, version: pluginRecords.version }

export function records(tx: Transaction, namespace: Namespace, effect: RecordEffect) {
  const bound = and(eq(pluginRecords.projectId, namespace.projectId), eq(pluginRecords.pluginId, namespace.pluginId))
  if (effect.op === 'records.list') {
    const rows = tx.select(fields).from(pluginRecords)
      .where(and(bound, eq(pluginRecords.removed, false),
        effect.before === undefined ? undefined : lt(pluginRecords.key, effect.before)))
      .orderBy(desc(pluginRecords.key)).limit(51).all()
    return { records: rows.slice(0, 50), nextBefore: rows.length > 50 ? rows[49].key : null }
  }
  const where = and(bound, eq(pluginRecords.key, effect.key))
  const row = tx.select({ ...fields, value: pluginRecords.value, removed: pluginRecords.removed })
    .from(pluginRecords).where(where).get()
  if (effect.op === 'records.get') return row ? { ...row, value: JSON.parse(row.value) } : null
  if ((row?.version ?? 0) !== effect.version) throw new EffectConflict()
  if (effect.op === 'records.remove') {
    // Keep the revision across delete/re-create to prevent a stale CAS from matching again.
    if (!row) return null
    tx.update(pluginRecords).set({ version: effect.version + 1, value: 'null', removed: true }).where(where).run()
    return { key: effect.key, version: effect.version + 1, value: null, removed: true }
  }
  const saved = { key: effect.key, version: effect.version + 1,
    value: JSON.stringify(effect.value), removed: false }
  if (row) tx.update(pluginRecords).set(saved).where(where).run()
  else {
    if (tx.select({ size: count() }).from(pluginRecords).where(bound).get()!.size >= 256) throw new EffectLimit()
    tx.insert(pluginRecords).values({ ...namespace, ...saved }).run()
  }
  return { ...saved, value: effect.value }
}
