import { and, desc, eq, isNull, lte, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../db/init.ts'
import { approvals, projects } from '../db/schema.ts'
import { createProject, projectOverview } from '../db/store.ts'
import { surfaceDecisions, surfaceDeliveries, surfaceEvents } from '../db/surface-schema.ts'
import { identifier, projectInput } from '../http/input.ts'
import type { PluginHost } from '../plugins/host.ts'
import { defineTool, pluginAdminTools } from './tools.ts'

type Plugins = Readonly<Pick<PluginHost, 'list' | 'reload'>>

function pendingOverview(db: Database, projectId?: string) {
  const scope = and(eq(projects.role, 'project'), projectId === undefined ? undefined : eq(projects.id, projectId))
  return db.transaction((tx) => ({
    events: tx.select({
      projectId: surfaceEvents.projectId, surfaceId: surfaceEvents.surfaceId, entityId: surfaceEvents.entityId,
      eventId: surfaceEvents.eventId, priority: surfaceEvents.priority, kind: surfaceEvents.kind,
      count: surfaceDeliveries.count, deliveredAt: surfaceDeliveries.deliveredAt,
    }).from(surfaceDeliveries).innerJoin(surfaceEvents, eq(surfaceEvents.seq, surfaceDeliveries.seq))
      .innerJoin(projects, eq(projects.id, surfaceDeliveries.projectId))
      .where(and(scope, lte(surfaceEvents.priority, 2), ne(surfaceEvents.kind, 'decision-resolved'),
        sql`NOT (${surfaceEvents.kind} = 'blocker' AND json_extract(${surfaceEvents.payload}, '$.state') = 'cleared')`))
      .orderBy(surfaceEvents.priority, desc(surfaceEvents.seq)).limit(50).all(),
    decisions: tx.select({
      id: surfaceDecisions.id, projectId: surfaceDecisions.projectId, surfaceId: surfaceDecisions.surfaceId,
      entityId: surfaceDecisions.entityId, gate: surfaceDecisions.gate, dueAt: surfaceDecisions.dueAt,
    }).from(surfaceDecisions).innerJoin(projects, eq(projects.id, surfaceDecisions.projectId))
      .where(and(scope, eq(surfaceDecisions.status, 'pending')))
      .orderBy(desc(surfaceDecisions.requestedAt), surfaceDecisions.id).limit(50).all(),
    approvals: tx.select({
      id: approvals.id, projectId: approvals.projectId, kind: approvals.kind, version: approvals.version,
    }).from(approvals).innerJoin(projects, eq(projects.id, approvals.projectId))
      .where(and(scope, isNull(approvals.response))).orderBy(approvals.id).limit(50).all(),
  }))
}

export function systemTools(db: Database, plugins: Plugins, changed: (projectId: string) => void) {
  const main = new Map([
    ['app_projects_overview', defineTool('List project status, active worker counts and pending approval counts',
      ['coordinator'], z.strictObject({ after: identifier.optional() }), ({ after }) => projectOverview(db, after))],
    ['app_pending_overview', defineTool('Show up to 50 each of P0–P2 events, pending decisions and pending approvals',
      ['coordinator'], z.strictObject({ projectId: identifier.optional() }),
      ({ projectId }) => pendingOverview(db, projectId))],
    ['app_create_project', defineTool('Create a project', ['coordinator'], projectInput, (input) => {
      const result = createProject(db, input)
      if (result.status !== 'created') return result
      changed(result.project.id)
      return { status: result.status, project: { id: result.project.id, name: result.project.name } }
    })],
  ])
  const maintainer = new Map([
    [pluginAdminTools.status, defineTool('List active plugin revisions', ['coordinator'], z.strictObject({}),
      () => plugins.list().map(({ pluginId, revision, version }) => ({ pluginId, revision, version })))],
    [pluginAdminTools.reload, defineTool('Reload installed plugin revisions', ['coordinator'], z.strictObject({}),
      (_input, _context, live) => plugins.reload(() => live?.() === true))],
  ])
  return { main, maintainer }
}
