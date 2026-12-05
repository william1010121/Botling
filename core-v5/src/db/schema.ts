import { integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import { engines } from '../engines/adapter.ts'

export const projects = sqliteTable('projects', {
  id: text().primaryKey().notNull(),
  name: text().notNull(),
})

export const workers = sqliteTable('workers', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id),
  requestId: text('request_id').notNull(),
  task: text().notNull(),
  status: text({ enum: ['queued', 'running', 'completed', 'interrupted', 'failed'] }).notNull(),
  sessionId: text('session_id'),
  engine: text({ enum: engines }).notNull().default('mock'),
  exitPending: integer('exit_pending', { mode: 'boolean' }).notNull().default(false),
}, (table) => [unique().on(table.projectId, table.requestId)])

export const workerCheckpoints = sqliteTable('worker_checkpoints', {
  workerId: text('worker_id').notNull().references(() => workers.id),
  requestId: text('request_id').notNull(),
  text: text().notNull(),
}, (table) => [primaryKey({ columns: [table.workerId, table.requestId] })])

export const messages = sqliteTable('messages', {
  id: integer().primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id),
  role: text({ enum: ['user', 'worker'] }).notNull(),
  text: text().notNull(),
  workerId: text('worker_id').unique().references(() => workers.id),
})

export const approvals = sqliteTable('approvals', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id),
  kind: text({ enum: ['reply', 'approve'] }).notNull(),
  prompt: text().notNull(),
  version: integer().notNull(),
  response: text(),
  resolvedBy: text('resolved_by'),
})

export const idempotencyKeys = sqliteTable('idempotency_keys', {
  projectId: text('project_id').notNull().references(() => projects.id),
  actor: text().notNull(),
  operation: text().notNull(),
  requestId: text('request_id').notNull(),
  messageId: integer('message_id').notNull().references(() => messages.id),
}, (table) => [primaryKey({ columns: [table.projectId, table.actor, table.operation, table.requestId] })])
