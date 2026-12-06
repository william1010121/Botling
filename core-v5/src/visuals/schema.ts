import { index, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const htmlRenders = sqliteTable('html_renders', {
  projectId: text('project_id').notNull(),
  id: text().notNull(),
  kind: text({ enum: ['chat', 'thread'] }).notNull(),
  target: text().notNull(),
  title: text().notNull(),
  html: text().notNull(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.id] }),
  index('html_renders_target').on(table.projectId, table.kind, table.target),
])
