import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { DecisionOption, Observation, Ref } from '../surfaces/input.ts'

const project = () => text('project_id').notNull()
const surface = () => text('surface_id').notNull()
const entity = () => text('entity_id')
const json = <T = unknown>() => text({ mode: 'json' }).$type<T>()
export const surfaceEntities = sqliteTable('surface_entities', {
  projectId: project(), surfaceId: surface(), id: text().notNull(), version: integer().notNull(),
  data: json().notNull(), refs: json<Ref[]>().notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.surfaceId, t.id] })])
export const surfaceJobs = sqliteTable('surface_jobs', {
  workerId: text('worker_id').primaryKey().notNull(), projectId: project(), surfaceId: surface(),
  entityId: entity(), schemaVersion: integer('schema_version').notNull(), text: text().notNull(),
  kind: text({ enum: ['thread', 'command'] }).notNull(),
})
export const surfaceReceipts = sqliteTable('surface_receipts', {
  projectId: project(), actor: text().notNull(), operation: text().notNull(),
  requestId: text('request_id').notNull(), digest: text().notNull(), result: json().notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.actor, t.operation, t.requestId] })])
export const surfaceEvents = sqliteTable('surface_events', {
  seq: integer().primaryKey({ autoIncrement: true }), eventId: text('event_id').notNull(),
  projectId: project(), producer: text().notNull(),
  sourceId: text('source_id').notNull(), surfaceId: surface(), entityId: entity(), kind: text().notNull(),
  priority: integer().$type<0 | 1 | 2 | 3 | 4>().notNull(), recordedAt: integer('recorded_at').notNull(),
  payload: json().notNull(),
})
export const surfaceEventCursors = sqliteTable('surface_event_cursors', {
  projectId: project().primaryKey(), seq: integer().notNull(),
})
export const surfaceDeliveries = sqliteTable('surface_deliveries', {
  projectId: project(), key: text().notNull(), seq: integer().notNull(),
  deliveryId: text('delivery_id').notNull(), deliveredAt: integer('delivered_at').notNull(),
  count: integer().notNull(), rank: integer().notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.key] })])
export const surfaceDecisions = sqliteTable('surface_decisions', {
  id: text().primaryKey().notNull(), projectId: project(), surfaceId: surface(), entityId: entity().notNull(),
  gate: text().notNull(), version: integer().notNull(), requestedAt: integer('requested_at').notNull(),
  dueAt: integer('due_at'), status: text({
    enum: ['pending', 'approved', 'rejected', 'expired', 'withdrawn', 'superseded'],
  }).notNull(),
  evidence: json<Ref[]>().notNull(), options: json<DecisionOption[]>().notNull(), actor: text(),
  outcome: json(), previousId: text('previous_id'),
})
export const surfaceObservations = sqliteTable('surface_observations', {
  projectId: project(), surfaceId: surface(), entityId: entity().notNull(), key: text().notNull(),
  producer: text().notNull(), sourceSeq: integer('source_seq').notNull(),
  observedAt: integer('observed_at').notNull(), payload: json<Observation>().notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.surfaceId, t.entityId, t.key, t.producer] })])
