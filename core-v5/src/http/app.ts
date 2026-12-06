import { readHtml } from '../visuals/store.ts'
import { randomUUID } from 'node:crypto'
import type { SurfaceRuntime } from '../surfaces/runtime.ts'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { CoordinatorTurns } from '../coordinator/turns.ts'
import type { Database } from '../db/init.ts'
import type { EffectBroker } from '../host/broker.ts'
import type { Routines } from '../routines/service.ts'
import { approvals, projects } from '../db/schema.ts'
import { createProject, listProjects, resolveApproval, sendMessage, snapshot } from '../db/store.ts'
import { UnknownPluginCommand, type PluginHost } from '../plugins/host.ts'
import type { WorkerManager } from '../workers/manager.ts'
import { dispatchFrame, frameAsset, frameCall, frameRecord, removeFrameRecord, saveFrameRecord } from './frames.ts'
import { Changes } from './events.ts'
import { engines } from '../engines/adapter.ts'
import {
  approvalInput, decisionInput, identifier, pilotMessageInput, pilotWorkerInput, projectInput, workerInput,
} from './input.ts'
import { canAct, canRead, type AccessVerifier } from './remote/access.ts'
import { downloadAttachment } from './rehearsal.ts'
import { mountRemote } from './remote/assets.ts'
import { body, local, socketOnly, type ApiContext, type Env } from './request.ts'
import { mountRoutines } from './routines.ts'
import { mountPluginHost, pluginError } from './plugin-host.ts'
import { mountSurfaces } from './surfaces.ts'

export function createApp(db: Database, workers: WorkerManager, changes: Changes,
  access?: AccessVerifier, plugins?: PluginHost, coordinator?: CoordinatorTurns, sshUnix = false,
  routines?: Routines, broker?: EffectBroker, surfaces?: SurfaceRuntime) {
  const app = new Hono<Env>()
  app.onError((error, c) => {
    const status = error instanceof HTTPException ? error.status : 500
    return c.json({ error: status }, status)
  })

  mountRemote(app)

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const transport = c.env?.transport
    if (transport === 'loopback' && access) {
      const token = c.req.header('Cf-Access-Jwt-Assertion')
      const principal = token && await access(token)
      if (!principal || principal.kind !== 'remote' || Date.now() >= principal.expiresAt) {
        throw new HTTPException(401)
      }
      c.set('principal', principal)
    } else {
      if (transport !== 'loopback' && transport !== 'socket') throw new HTTPException(401)
      const host = c.req.header('host')
      const origin = c.req.header('origin')
      if (!host || !/^(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/.test(host) ||
        (origin && origin !== `http://${host}`)) throw new HTTPException(403)
      c.set('principal', { kind: 'local', actor: 'local' })
    }
    await next()
  })
  app.use('/api/*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 413 }, 413) }))

  const project = (c: ApiContext) => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) throw new HTTPException(400)
    if (!canRead(c.get('principal'), id.data)) throw new HTTPException(404)
    const row = db.select().from(projects).where(eq(projects.id, id.data)).get()
    if (!row) throw new HTTPException(404)
    return row
  }

  app.get('/api/capabilities', (c) => {
    if (c.env.transport !== 'socket') throw new HTTPException(404)
    return c.json({ desktopProtocol: 1, ...(coordinator && { coordinator: true }), ...(sshUnix && { sshUnix: true }),
      ...(surfaces && { surfaces: true, surfaceDesktop: true }) })
  })

  app.get('/api/bots', (c) => {
    const principal = c.get('principal')
    const ids = principal.kind === 'remote'
      ? principal.grant.projectIds.filter((id) => canRead(principal, id)) : undefined
    return c.json(listProjects(db, ids))
  })

  app.post('/api/bots', async (c) => {
    local(c)
    const input = await body(c, projectInput)
    const result = createProject(db, input)
    if (result.status === 'reserved') return c.json({ error: 'reserved_bot_id' }, 409)
    if (result.status === 'conflict') throw new HTTPException(409)
    changes.publish(result.project.id)
    return c.json(result.project, 201)
  })

  app.get('/api/bots/:id/snapshot', (c) => {
    const row = project(c)
    const cursor = c.req.query('before')
    const before = cursor === undefined ? undefined : Number(cursor)
    if (cursor !== undefined && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(before))) {
      throw new HTTPException(400)
    }
    const principal = c.get('principal')
    return c.json({ ...snapshot(db, row, before, c.env.transport === 'socket'), halted: workers.halted,
      ...(coordinator && { coordinator: coordinator.view(row.id) }),
      permissions: { reply: canAct(principal, row.id, 'reply'), approve: canAct(principal, row.id, 'approve') },
    })
  })

  app.get('/api/bots/:id/html-renders/:render', (c) => {
    socketOnly(c)
    const { id } = project(c)
    const ref = c.req.param('render')
    if (!/^[a-f0-9]{64}$/.test(ref)) throw new HTTPException(404)
    const html = readHtml(db, id, ref)
    if (html === undefined) throw new HTTPException(404)
    return c.body(html, 200, {
      'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment',
      'Content-Security-Policy': "sandbox; default-src 'none'", 'X-Content-Type-Options': 'nosniff',
    })
  })

  app.get('/api/bots/:id/attachments/:message/:attachment', (c) => {
    if (c.env.transport !== 'socket') throw new HTTPException(404)
    const message = c.req.param('message')
    const attachment = c.req.param('attachment')
    const parsed = z.tuple([z.int().positive(), z.int().nonnegative()]).safeParse([Number(message), Number(attachment)])
    if (!/^\d+$/.test(message) || !/^\d+$/.test(attachment) || !parsed.success) throw new HTTPException(400)
    return downloadAttachment(db, project(c).id, ...parsed.data)
  })

  app.get('/api/engines/:engine/models', async (c) => {
    socketOnly(c)
    const engine = z.enum(engines).safeParse(c.req.param('engine'))
    if (!engine.success) throw new HTTPException(400)
    try {
      return c.json(await workers.models(engine.data))
    } catch {
      throw new HTTPException(503)
    }
  })

  const chatMessage = async (c: ApiContext) => {
    const input = await body(c, pilotMessageInput)
    if (input.engine !== undefined) socketOnly(c)
    const { id } = project(c)
    const principal = c.get('principal')
    if (!canAct(principal, id, 'reply')) throw new HTTPException(403)
    if (plugins && broker && principal.kind === 'local' && c.env.transport === 'socket') {
      try {
        const replay = broker.replay(id, { ...input, actor: principal.actor })
        if (replay) return c.json(replay.result)
      } catch (error) { pluginError(error) }
    }
    const name = plugins?.slashName(input.text)
    if (name && plugins?.hasSlash(name) && broker) {
      socketOnly(c)
      try {
        return c.json(await plugins.dispatchSlash(name, id, principal.actor, input.requestId, input.text))
      } catch (error) { pluginError(error) }
    }
    if (input.engine && (!coordinator || !workers.engineFor(input.engine))) throw new HTTPException(409)
    const result = sendMessage(db, id, principal.actor, input.requestId, input.text,
      input.engine ?? coordinator?.engine, input, input.engine !== undefined)
    if (!result) throw new HTTPException(409)
    if (result.created) changes.publish(id)
    coordinator?.schedule(id)
    return c.json(result.message, result.created ? 201 : 200)
  }
  app.post('/api/bots/:id/messages', chatMessage)
  if (surfaces) {
    app.post('/api/bots/:id/surfaces/chat/messages', (c) => { socketOnly(c); return chatMessage(c) })
    mountSurfaces(app, project, surfaces, changes)
  }

  app.post('/api/bots/:id/turns/cancel', async (c) => {
    const { messageId } = await body(c, z.strictObject({ messageId: z.int().positive() }))
    const { id } = project(c)
    if (!canAct(c.get('principal'), id, 'reply')) throw new HTTPException(403)
    if (!coordinator?.cancel(id, messageId)) throw new HTTPException(404)
    return c.json(null)
  })

  app.post('/api/bots/:id/workers', async (c) => {
    local(c)
    const input = c.env.transport === 'socket' ? await body(c, pilotWorkerInput) :
      { ...await body(c, workerInput), model: undefined, effort: undefined }
    const result = workers.dispatch(project(c).id, input.requestId, input.task, input.engine, input)
    if (!result) throw new HTTPException(409)
    const { model, effort, ...worker } = result.worker
    return c.json({ ...worker, ...(model && { model }), ...(effort && { effort }) }, result.created ? 202 : 200)
  })

  app.post('/api/bots/:id/approvals', async (c) => {
    local(c)
    const input = await body(c, approvalInput)
    const projectId = project(c).id
    const card = db.insert(approvals).values({ ...input, projectId, id: randomUUID(), version: 1 })
      .returning().get()
    changes.publish(projectId)
    return c.json(card, 201)
  })

  app.post('/api/approvals/:id', async (c) => {
    const input = await body(c, decisionInput)
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) throw new HTTPException(400)
    const principal = c.get('principal')
    const card = db.select().from(approvals).where(eq(approvals.id, id.data)).get()
    if (!card || !canRead(principal, card.projectId)) throw new HTTPException(404)
    if (!canAct(principal, card.projectId, card.kind)) throw new HTTPException(403)
    if (input.kind !== card.kind) throw new HTTPException(400)
    const result = resolveApproval(db, card, principal.actor, input.version,
      input.kind === 'reply' ? input.text : input.decision)
    if (!result) throw new HTTPException(409)
    if (result.changed) {
      if (input.kind === 'approve') workers.resolveApproval(card.id, input.decision)
      changes.publish(card.projectId)
    }
    return c.json({ version: result.version })
  })

  if (plugins) {
    app.get('/api/plugins/:id/revisions/:rev/assets/*', (c) => {
      socketOnly(c)
      return frameAsset(c, plugins)
    })
    app.post('/api/bots/:id/frame-records', async (c) => {
      socketOnly(c)
      const input = await body(c, frameRecord)
      socketOnly(c)
      saveFrameRecord(db, project(c).id, input)
      changes.publish(project(c).id)
      return c.json(null, 201)
    })
    app.post('/api/bots/:id/frame-records/remove', async (c) => {
      socketOnly(c)
      const input = await body(c, z.strictObject({ id: identifier }))
      socketOnly(c)
      removeFrameRecord(db, project(c).id, input.id)
      changes.publish(project(c).id)
      return c.json(null)
    })
    app.post('/api/plugins/frame-call', async (c) => {
      socketOnly(c)
      const input = await body(c, frameCall)
      socketOnly(c)
      return c.json(await dispatchFrame(db, plugins, input) ?? null)
    })
    app.get('/api/plugins', (c) => {
      local(c)
      return c.json(plugins.list())
    })
    app.post('/api/plugins/reload', async (c) => {
      local(c)
      await body(c, z.strictObject({}))
      local(c)
      try {
        return c.json(await plugins.reload())
      } catch {
        throw new HTTPException(503)
      }
    })
    app.post('/api/plugins/:id/commands/:cmd', async (c) => {
      local(c)
      const input = await body(c, z.json())
      local(c)
      try {
        const result = await plugins.dispatch(c.req.param('cmd'), input, c.req.param('id'))
        return c.json(result ?? null)
      } catch (error) {
        throw new HTTPException(error instanceof UnknownPluginCommand ? 404 : 422)
      }
    })
  }

  if (broker) mountPluginHost(app, project, broker, changes)
  if (routines) mountRoutines(app, project, routines)
  app.get('/api/events', (c) => {
    const includeSurfaces = c.req.query('surfaces') === '1'
    if (includeSurfaces) {
      socketOnly(c)
      if (!surfaces) throw new HTTPException(404)
    }
    return changes.stream(c, c.get('principal'), undefined, includeSurfaces)
  })
  return app
}
