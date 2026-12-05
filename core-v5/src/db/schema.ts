import { blob, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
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
  engineOwned: integer('engine_owned', { mode: 'boolean' }).notNull().default(false),
})

export const idempotencyKeys = sqliteTable('idempotency_keys', {
  projectId: text('project_id').notNull().references(() => projects.id),
  actor: text().notNull(),
  operation: text().notNull(),
  requestId: text('request_id').notNull(),
  messageId: integer('message_id').notNull().references(() => messages.id),
}, (table) => [primaryKey({ columns: [table.projectId, table.actor, table.operation, table.requestId] })])

export const coordinatorTurns = sqliteTable('coordinator_turns', {
  messageId: integer('message_id').primaryKey().notNull().references(() => messages.id),
  projectId: text('project_id').notNull().references(() => projects.id),
  engine: text({ enum: engines }).notNull(),
  status: text({ enum: ['queued', 'running', 'completed', 'interrupted', 'failed'] }).notNull(),
  sessionId: text('session_id'),
  exitPending: integer('exit_pending', { mode: 'boolean' }).notNull().default(false),
  replyId: integer('reply_id').unique().references(() => messages.id),
})

export const frameRefs = sqliteTable('frame_refs', {
  projectId: text('project_id').notNull().references(() => projects.id),
  id: text().notNull(),
  slot: text({ enum: ['chatCards', 'pinItems'] }).notNull(),
  pluginId: text('plugin_id').notNull(),
  revision: text().notNull(),
  contribution: text().notNull(),
  messageId: integer('message_id').references(() => messages.id),
  fallback: text().notNull(),
  data: text({ mode: 'json' }).notNull(),
}, (table) => [primaryKey({ columns: [table.projectId, table.id] })])

export const rehearsalProjects = sqliteTable('rehearsal_projects', {
  projectId: text('project_id').primaryKey().notNull().references(() => projects.id),
  legacyId: text('legacy_id').notNull().unique(),
  archived: text({ mode: 'json' }).notNull(),
  waitingCount: integer('waiting_count').notNull(),
})

export const rehearsalMessages = sqliteTable('rehearsal_messages', {
  messageId: integer('message_id').primaryKey().notNull().references(() => messages.id),
  projectId: text('project_id').notNull().references(() => projects.id),
  legacyId: text('legacy_id').notNull(),
  sourceOrder: integer('source_order').notNull(),
  archived: text({ mode: 'json' }).notNull(),
}, (table) => [unique().on(table.projectId, table.legacyId)])

export const rehearsalBlobs = sqliteTable('rehearsal_blobs', {
  sha256: text().primaryKey().notNull(),
  bytes: blob({ mode: 'buffer' }).notNull(),
})

export const rehearsalAttachments = sqliteTable('rehearsal_attachments', {
  projectId: text('project_id').notNull().references(() => projects.id),
  messageId: integer('message_id').notNull().references(() => messages.id),
  id: integer().notNull(),
  name: text().notNull(),
  sha256: text().references(() => rehearsalBlobs.sha256),
}, (table) => [primaryKey({ columns: [table.projectId, table.messageId, table.id] })])
