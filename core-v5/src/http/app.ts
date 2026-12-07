import { canonicalDirectory, executionSettings } from '../db/project-settings.ts'
import { mountAttachments } from './attachments.ts'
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
import { createProject, listProjects, resolveApproval, sendMessage, setMessageMeta, snapshot } from '../db/store.ts'
import { UnknownPluginCommand, type PluginHost } from '../plugins/host.ts'
import type { WorkerManager } from '../workers/manager.ts'
import { dispatchFrame, frameAsset, frameCall, frameRecord, removeFrameRecord, saveFrameRecord } from './frames.ts'
import { Changes } from './events.ts'
import { engines } from '../engines/adapter.ts'
import {
  approvalInput, decisionInput, identifier, messageMetaInput, pilotMessageInput, pilotWorkerInput,
  projectInput, projectPatchInput, projectSettingsInput, workerInput,
} from './input.ts'
import { canAct, canRead, type AccessVerifier } from './remote/access.ts'
import { mountRemote } from './remote/assets.ts'
import { body, local, socketOnly, type Api, type ApiContext, type Env, type ProjectLookup } from './request.ts'
import { mountSubBots } from './sub-bots.ts'
import { mountRoutines } from './routines.ts'
import { mountPluginHost, pluginError } from './plugin-host.ts'
import { mountSurfaces } from './surfaces.ts'

export function createApp(db: Database, workers: WorkerManager, changes: Changes,
  access?: AccessVerifier, plugins?: PluginHost, coordinator?: CoordinatorTurns, sshUnix = false,
  routines?: Routines, broker?: EffectBroker, surfaces?: SurfaceRuntime, cwd?: string,
  mountDesktopNotes?: (app: Api, project: ProjectLookup) => void) {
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

  const project = (c: ApiContext) => {
    const id = identifier.safeParse(c.req.param('id'))
    if (!id.success) throw new HTTPException(400)
    if (!canRead(c.get('principal'), id.data)) throw new HTTPException(404)
    const row = db.select().from(projects).where(eq(projects.id, id.data)).get()
    if (!row || row.closed) throw new HTTPException(404)
    if (row.subBotKind === 'workflow' && c.req.method !== 'GET') throw new HTTPException(403)
    return row
  }

  mountDesktopNotes?.(app, project)
  mountAttachments(app, db, project)
  app.use('/api/*', bodyLimit({ maxSize: 64 * 1024 }))

  mountSubBots(app, db, changes, workers, coordinator)

  app.get('/api/capabilities', (c) => {
    if (c.env.transport !== 'socket') throw new HTTPException(404)
    return c.json({ desktopProtocol: 1, ...(coordinator && { coordinator: true, liveSteps: true }),
      ...(sshUnix && { sshUnix: true }), ...(surfaces && { surfaces: true, surfaceDesktop: true }),
      messageTime: true, messageMeta: true })
  })

  app.get('/api/bots', (c) => {
    const principal = c.get('principal')
    const ids = principal.kind === 'remote'
      ? principal.grant.projectIds.filter((id) => canRead(principal, id)) : undefined
    return c.json(listProjects(db, ids, c.env.transport === 'socket'))
  })

  app.post('/api/bots', async (c) => {
    local(c)
    const input = await body(c, projectSettingsInput)
    const hasSettings = Object.keys(input).some((key) => !Object.hasOwn(projectInput.shape, key))
    if (hasSettings) socketOnly(c)
    validateWorkerDefaults(input, workers)
    const result = createProject(db, validateProjectSettings(input))
    if (result.status === 'reserved') return c.json({ error: 'reserved_bot_id' }, 409)
    if (result.status === 'conflict') throw new HTTPException(409)
    changes.publish(result.project.id)
    return c.json(hasSettings ? result.project : { id: result.project.id, name: result.project.name }, 201)
  })

  app.patch('/api/bots/:id', async (c) => {
    socketOnly(c)
    const input = await body(c, projectPatchInput)
    const row = project(c)
    if (row.role !== 'project') throw new HTTPException(404)
    const patch = validateProjectSettings(input)
    validateWorkerDefaults({ ...row, ...patch }, workers)
    const updated = db.update(projects).set(patch).where(eq(projects.id, row.id)).returning().get()
    changes.publish(row.id)
    return c.json(updated)
  })

  app.get('/api/bots/:id/execution-folder', (c) => {
    socketOnly(c)
    const { id } = project(c)
    try { return c.json({ folder: executionSettings(db, id, cwd).cwd }) }
    catch { throw new HTTPException(409) }
  })

  app.get('/api/bots/:id/snapshot', (c) => {
    const row = project(c)
    const before = messageCursor(c.req.query('before'), /^[1-9]\d*$/)
    const after = messageCursor(c.req.query('after'), /^(0|[1-9]\d*)$/)
    if (before !== undefined && after !== undefined) throw new HTTPException(400)
    const principal = c.get('principal')
    const socket = c.env.transport === 'socket'
    const workerLive = socket ? workers.live(row.id) : []
    return c.json({ ...snapshot(db, row, before, socket, after), halted: workers.isHalted(row.id),
      ...(workerLive.length && { workerLive }),
      ...(coordinator && { coordinator: coordinator.view(row.id, socket) }),
      permissions: { reply: row.subBotKind !== 'workflow' && canAct(principal, row.id, 'reply'),
        approve: canAct(principal, row.id, 'approve') },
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
    if (input.engine !== undefined || input.attachmentIds?.length || input.text.length > 8_192) socketOnly(c)
    const { id, coordinatorEngine } = project(c)
    const principal = c.get('principal')
    if (!canAct(principal, id, 'reply')) throw new HTTPException(403)
    if (!input.attachmentIds?.length && plugins && broker &&
      principal.kind === 'local' && c.env.transport === 'socket') {
      try {
        const replay = broker.replay(id, { ...input, actor: principal.actor })
        if (replay) return c.json(replay.result)
      } catch (error) { pluginError(error) }
    }
    const name = plugins?.slashName(input.text)
    if (!input.attachmentIds?.length && name && plugins?.hasSlash(name) && broker) {
      socketOnly(c)
      try {
        return c.json(await plugins.dispatchSlash(name, id, principal.actor, input.requestId, input.text))
      } catch (error) { pluginError(error) }
    }
    if (input.engine && (!coordinator || !workers.engineFor(input.engine))) throw new HTTPException(409)
    const result = sendMessage(db, id, principal.actor, input.requestId, input.text,
      input.engine ?? coordinatorEngine ?? coordinator?.engine, input, input.engine !== undefined, input.attachmentIds)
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

  app.post('/api/bots/:id/messages/:messageId/meta', async (c) => {
    socketOnly(c)
    const input = await body(c, messageMetaInput)
    const messageId = messageCursor(c.req.param('messageId'), /^[1-9]\d*$/)
    const { id } = project(c)
    if (!canAct(c.get('principal'), id, 'reply')) throw new HTTPException(403)
    const result = setMessageMeta(db, id, messageId!, input.key, input.value, input.version)
    if (result === 'missing') throw new HTTPException(404)
    if (result === 'invalid') throw new HTTPException(400)
    if (!result) throw new HTTPException(409)
    if (result.changed) changes.publish(id)
    return c.json({ version: result.version })
  })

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
    const { model, effort, requestedChoice: _requestedChoice, ...worker } = result.worker
    return c.json({ ...worker, ...(model && { model }), ...(effort && { effort }) }, result.created ? 202 : 200)
  })

  app.post('/api/bots/:id/workers/:workerId/messages', async (c) => {
    socketOnly(c)
    const { text } = await body(c, z.strictObject({ text: z.string().trim().min(1).max(8192)
      .refine(value => !/[\u0000\uD800-\uDFFF]/u.test(value)) }))
    const workerId = identifier.safeParse(c.req.param('workerId'))
    if (!workerId.success) throw new HTTPException(400)
    if (!workers.sendMessage(project(c).id, workerId.data, text)) throw new HTTPException(409)
    return c.json({ queued: true })
  })

  app.post('/api/bots/:id/workers/:workerId/cancel', (c) => {
    socketOnly(c)
    const workerId = identifier.safeParse(c.req.param('workerId'))
    if (!workerId.success) throw new HTTPException(400)
    if (!workers.cancel(project(c).id, workerId.data)) throw new HTTPException(404)
    return c.json(null)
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
    const live = c.req.query('live') === '1'
    if (live) socketOnly(c)
    return changes.stream(c, c.get('principal'), undefined, includeSurfaces, live)
  })
  return app
}

function messageCursor(value: string | undefined, pattern: RegExp) {
  if (value === undefined) return undefined
  if (!pattern.test(value) || !Number.isSafeInteger(Number(value))) throw new HTTPException(400)
  return Number(value)
}

function validateWorkerDefaults(input: z.infer<typeof projectPatchInput>, workers: WorkerManager) {
  if (!input.defaultWorkerEngine && !input.defaultWorkerModel && !input.defaultWorkerEffort) return
  const engine = workers.engineFor(input.defaultWorkerEngine ?? undefined)
  if (!engine || (engine === 'mock' && (input.defaultWorkerModel || input.defaultWorkerEffort)) ||
    (engine !== 'claude' && input.defaultWorkerEffort === 'max')) throw new HTTPException(400)
}

function validateProjectSettings<T extends z.infer<typeof projectPatchInput>>(input: T) {
  if (typeof input.cwd !== 'string') return input
  try {
    return { ...input, cwd: canonicalDirectory(input.cwd) }
  } catch {
    throw new HTTPException(400)
  }
}
