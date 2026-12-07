import { blob, integer, primaryKey, sqliteTable, text, unique, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { efforts, engines, permissionModes, type Step } from '../engines/adapter.ts'

export const projects = sqliteTable('projects', {
  id: text().primaryKey().notNull(),
  name: text().notNull(),
  cwd: text(),
  permissionMode: text('permission_mode', { enum: permissionModes }).notNull().default('workspace-write'),
  defaultWorkerEngine: text('default_worker_engine', { enum: engines }),
  defaultWorkerModel: text('default_worker_model'),
  defaultWorkerEffort: text('default_worker_effort', { enum: efforts }),
  parentId: text('parent_id').references((): AnySQLiteColumn => projects.id),
  subBotRequest: text('sub_bot_request'),
  subBotKind: text('sub_bot_kind', { enum: ['chat', 'discussion', 'workflow'] }),
  closed: integer({ mode: 'boolean' }).notNull().default(false),
  coordinatorEngine: text('coordinator_engine', { enum: engines }),
  role: text({ enum: ['main', 'maintainer', 'project'] }).notNull().default('project'),
})

export const workers = sqliteTable('workers', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id),
  requestId: text('request_id').notNull(),
  ownerProjectId: text('owner_project_id').references(() => projects.id),
  requestedChoice: text('requested_choice'),
  task: text().notNull(),
  status: text({ enum: ['queued', 'running', 'completed', 'interrupted', 'failed'] }).notNull(),
  sessionId: text('session_id'),
  engine: text({ enum: engines }).notNull().default('mock'),
  model: text(),
  effort: text({ enum: efforts }),
  exitPending: integer('exit_pending', { mode: 'boolean' }).notNull().default(false),
}, (table) => [unique().on(table.projectId, table.requestId)])

export const workerCheckpoints = sqliteTable('worker_checkpoints', {
  workerId: text('worker_id').notNull().references(() => workers.id),
  requestId: text('request_id').notNull(),
  text: text().notNull(),
}, (table) => [primaryKey({ columns: [table.workerId, table.requestId] })])

export const workerMessages = sqliteTable('worker_messages', {
  id: integer().primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id),
  workerId: text('worker_id').notNull().references(() => workers.id),
  kind: text({ enum: ['steer', 'report', 'question'] }).notNull(),
  text: text().notNull(),
  files: text({ mode: 'json' }).$type<string[]>(),
  createdAt: integer('created_at').notNull(),
  deliveredAt: integer('delivered_at'),
})

export const messages = sqliteTable('messages', {
  id: integer().primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id),
  role: text({ enum: ['user', 'worker'] }).notNull(),
  text: text().notNull(),
  workerId: text('worker_id').unique().references(() => workers.id),
  source: text({ enum: ['routine'] }),
  createdAt: integer('created_at').$defaultFn(() => Date.now()),
})

export const messageMeta = sqliteTable('message_meta', {
  messageId: integer('message_id').notNull().references(() => messages.id),
  key: text().notNull(),
  value: text().notNull(),
  version: integer().notNull(),
}, (table) => [primaryKey({ columns: [table.messageId, table.key] })])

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
  model: text(),
  effort: text({ enum: efforts }),
  status: text({ enum: ['queued', 'running', 'completed', 'interrupted', 'failed'] }).notNull(),
  sessionId: text('session_id'),
  exitPending: integer('exit_pending', { mode: 'boolean' }).notNull().default(false),
  sessionCwd: text('session_cwd'),
  sessionPermissionMode: text('session_permission_mode', { enum: permissionModes }),
  replyId: integer('reply_id').unique().references(() => messages.id),
  steps: text({ mode: 'json' }).$type<Step[]>(),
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
  version: integer().notNull().default(1),
  removed: integer({ mode: 'boolean' }).notNull().default(false),
  data: text().notNull(),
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

export const blobs = sqliteTable('blobs', {
  sha256: text().primaryKey().notNull(),
  bytes: blob({ mode: 'buffer' }).notNull(),
})

export const attachments = sqliteTable('attachments', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id),
  sha256: text().notNull().references(() => blobs.sha256),
  name: text().notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer().notNull(),
})

export const messageAttachments = sqliteTable('message_attachments', {
  messageId: integer('message_id').notNull().references(() => messages.id),
  position: integer().notNull(),
  attachmentId: text('attachment_id').notNull().references(() => attachments.id),
}, (table) => [primaryKey({ columns: [table.messageId, table.position] })])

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

export const routines = sqliteTable('routines', {
  projectId: text('project_id').notNull().references(() => projects.id),
  id: text().notNull(),
  request_id: text('request_id').notNull(),
  sourceId: text('source_id'),
  controlVersion: integer('control_version').notNull().default(0),
  kind: text({ enum: ['once', 'recurring', 'watch'] }).notNull(),
  task: text().notNull(),
  at: integer(),
  cron: text(),
  timezone: text().notNull(),
  command: text(),
  cooldownMs: integer('cooldown_ms'),
  status: text({
    enum: ['active', 'paused', 'cancelled', 'pending_delivery', 'fired', 'delivery_uncertain'],
  }).notNull(),
  createdAt: integer('created_at').notNull(),
  baseline: integer().notNull(),
  lastDue: integer('last_due'),
  lastWake: integer('last_wake'),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.id] }),
  unique().on(table.projectId, table.request_id),
])

export const routineOccurrences = sqliteTable('routine_occurrences', {
  projectId: text('project_id').notNull(),
  routineId: text('routine_id').notNull(),
  dueAt: integer('due_at').notNull(),
  state: text({ enum: ['running', 'pending', 'queued', 'quiet', 'delivery_uncertain'] }).notNull(),
  outcome: text(),
  reason: text(),
  messageId: integer('message_id').unique().references(() => messages.id),
}, (table) => [primaryKey({ columns: [table.projectId, table.routineId, table.dueAt] })])

export const pluginGrants = sqliteTable('plugin_grants', {
  projectId: text('project_id').notNull().references(() => projects.id),
  pluginId: text('plugin_id').notNull(),
  revision: text().notNull(),
  epoch: text().notNull(),
  capabilities: text({ mode: 'json' }).$type<string[]>().notNull(),
  workerScopes: text('worker_scopes', { mode: 'json' }).$type<string[]>().notNull(),
}, (table) => [primaryKey({ columns: [table.projectId, table.pluginId] })])

export const pluginRecords = sqliteTable('plugin_records', {
  projectId: text('project_id').notNull().references(() => projects.id),
  pluginId: text('plugin_id').notNull(),
  key: text().notNull(),
  version: integer().notNull(),
  value: text().notNull(),
  removed: integer({ mode: 'boolean' }).notNull().default(false),
}, (table) => [primaryKey({ columns: [table.projectId, table.pluginId, table.key] })])

export const pluginTabs = sqliteTable('plugin_tabs', {
  projectId: text('project_id').notNull().references(() => projects.id),
  pluginId: text('plugin_id').notNull(),
  contribution: text().notNull(),
  revision: text().notNull(),
  version: integer().notNull(),
  data: text().notNull(),
}, (table) => [primaryKey({ columns: [table.projectId, table.pluginId, table.contribution] })])

export const pluginWorkers = sqliteTable('plugin_workers', {
  workerId: text('worker_id').primaryKey().notNull().references(() => workers.id),
  projectId: text('project_id').notNull().references(() => projects.id),
  pluginId: text('plugin_id').notNull(),
  revision: text().notNull(),
  epoch: text().notNull(),
  executionScope: text('execution_scope').notNull(),
  report: text(),
  requestId: text('request_id').notNull(),
}, (table) => [unique().on(table.projectId, table.pluginId, table.executionScope, table.requestId)])

export const slashReceipts = sqliteTable('slash_receipts', {
  projectId: text('project_id').notNull().references(() => projects.id),
  actor: text().notNull(),
  requestId: text('request_id').notNull(),
  text: text().notNull(),
  result: text({ mode: 'json' }).notNull(),
}, (table) => [primaryKey({ columns: [table.projectId, table.actor, table.requestId] })])


export const engineUsage = sqliteTable('engine_usage', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  engine: text().notNull(),
  data: text({ mode: 'json' }).$type<StoredUsage>().notNull(),
}, (table) => [primaryKey({ columns: [table.projectId, table.engine] })])

type StoredUsage = Omit<import('../engines/adapter.ts').UsageEvent, 'type'> & {
  model?: string; role: import('../engines/adapter.ts').Role; timestamp: number
}
