import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { CoordinatorTurns } from './coordinator/turns.ts'
import { openDatabase, tryLockState } from './db/init.ts'
import { canonicalDirectory } from './db/project-settings.ts'
import { projects } from './db/schema.ts'
import { seedSystemBots } from './db/store.ts'
import { engines as engineNames, type Engine, type EngineAdapter } from './engines/adapter.ts'
import { engineRegistry } from './engines/registry.ts'
import { EffectBroker } from './host/broker.ts'
import { TurnHooks } from './host/hooks.ts'
import { subBotTool } from './http/sub-bots.ts'
import { createApp } from './http/app.ts'
import { Changes } from './http/events.ts'
import { identifier } from './http/input.ts'
import { checkPrivateDirectory, closeListener, listen, prepareSocket, socketInUse } from './http/listen.ts'
import { accessConfig, cloudflareAccess, type AccessVerifier } from './http/remote/access.ts'
import { mountNotes, type NotesFactory } from './http/notes.ts'
import { builtinTools } from './mcp/builtin.ts'
import { ToolRejection } from './mcp/tools.ts'
import { BotlingMcp } from './mcp/server.ts'
import { systemTools } from './mcp/system.ts'
import { pluginCli } from './plugins/cli.ts'
import { PluginHost } from './plugins/host.ts'
import type { PluginRoots } from './plugins/resolve.ts'
import { routineTool } from './mcp/routines.ts'
import { Routines } from './routines/service.ts'
import { HtmlPreview } from './visuals/preview.ts'
import { visualTools } from './visuals/tools.ts'
import { WorkerManager } from './workers/manager.ts'
import { pilotEngine, type SurfacePilot } from './surfaces/engine.ts'
import { surfaceWorkerScope, SurfaceRegistry } from './surfaces/registry.ts'
import { SurfaceRuntime } from './surfaces/runtime.ts'
import { bindSurfaceWorker, chatSurfaceTools } from './surfaces/tools.ts'

type Options = {
  stateDir: string
  notes?: NotesFactory
  port: number | null
  sshUnix?: boolean
  engine?: EngineAdapter
  engines?: readonly EngineAdapter[]
  defaultEngine?: Engine
  coordinatorEngine?: Engine
  workerConcurrency?: { maxConcurrency?: number; perProjectConcurrency?: number }
  cwd?: string
  access?: AccessVerifier
  watchEnabled?: boolean
  watchWorkspaces?: ReadonlyMap<string, string>
  watchRequireProjectCwd?: boolean
  pauseRoutinesOnStart?: boolean
  pluginRoots?: PluginRoots
  surfacePilot?: SurfacePilot
}

export async function startDaemon({ stateDir, ...options }: Options) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const socketPath = join(stateDir, 'botling.sock')
  const claimSocket = await prepareSocket(socketPath)
  checkPrivateDirectory(dirname(socketPath))
  const releaseState = tryLockState(join(stateDir, '.startup.sqlite'))
  if (!releaseState) throw socketInUse()
  try {
    claimSocket()
    const daemon = await runDaemon(join(stateDir, 'core.sqlite'), socketPath, options)
    let closed: Promise<void> | undefined
    return { ...daemon, close: () => closed ??= daemon.close().finally(releaseState) }
  } catch (error) {
    releaseState()
    throw error
  }
}

async function runDaemon(databasePath: string, socketPath: string,
  { port, sshUnix, engine, engines = [], defaultEngine = engine?.engine, coordinatorEngine, cwd, access,
    pluginRoots, watchEnabled, watchWorkspaces, watchRequireProjectCwd, pauseRoutinesOnStart,
    surfacePilot, workerConcurrency, notes: createNotes }: Omit<Options, 'stateDir'>) {
  const pilot = sshUnix ? undefined : surfacePilot
  const scopedEngine = pilotEngine(pilot, cwd ?? process.cwd(), dirname(databasePath))
  const database = openDatabase(databasePath)
  const changes = new Changes()
  const preview = new HtmlPreview()
  const notes = createNotes?.({
    stateDir: dirname(databasePath),
    bots: () => database.db.select().from(projects).all(),
    changed: changes.publishNote,
    reject: (message, current) => { throw new ToolRejection(message, current) },
  })
  let pluginsReady = false
  const plugins = new PluginHost(() => {
    if (pluginsReady) broker.discardInactiveGrants()
    workers.refreshPluginAuthority()
    changes.publish()
  })
  const mcp = new BotlingMcp(() => new Map([...tools, ...plugins.tools(), ...(notes?.tools ?? [])]))
  const registry = engineRegistry([...engines, ...(engine ? [engine] : [])])
  const surfaceAdapter = pilot && pilot !== true ? pilot.verifiedAdapter : undefined
  const workers = new WorkerManager(database.db, registry, changes.publish, {
    ...workerConcurrency, cwd, defaultEngine: defaultEngine ?? coordinatorEngine, mcp, ownerEngine: coordinatorEngine,
    hooks: () => hooks,
    wakeOwner: (projectId) => coordinator && coordinator.schedule(projectId),
    surface: (owner) => surfaces && bindSurfaceWorker(surfaces, owner, (thread) =>
      visualTools(database.db, preview, changes.publishSurface, thread)), surfaceAdapter,
    surfaceChanged: changes.publishSurface })
  const broker = new EffectBroker(database.db, workers, changes, (identity) => plugins.current(identity))
  plugins.setBroker(broker)
  const hooks = new TurnHooks(plugins, broker, database.db, changes.publish)
  const surfaces = pilot && new SurfaceRuntime(database.db, new SurfaceRegistry(database.db, plugins, broker),
    changes, workers, { engine: scopedEngine })
  workers.setPluginAuthority((owner) => owner.executionScope === surfaceWorkerScope
    ? !!surfaces?.workerBinding(owner) : broker.workerAllowed(owner))
  const tools = new Map([
    ...builtinTools(workers), ...(notes?.tools ?? []), ...visualTools(database.db, preview, changes.publish),
  ])
  if (surfaces) for (const [id, tool] of chatSurfaceTools(surfaces)) tools.set(id, tool)
  let closed: Promise<void> | undefined
  const system = systemTools(database.db, plugins, changes.publish)
  const botRole = (id: string) => database.db.select({ role: projects.role }).from(projects)
    .where(eq(projects.id, id)).get()?.role
  function coordinatorMcp(projectId: string, live = () => true, messageId?: number) {
    const role = botRole(projectId)
    if (role !== 'project' && role !== 'main' && role !== 'maintainer') throw new Error('MCP scope unavailable')
    const scopedTools = role === 'main' ? system.main : role === 'maintainer' ? system.maintainer : undefined
    if (scopedTools && projectId !== role) throw new Error('MCP scope unavailable')
    return mcp.issue({ role: 'coordinator', projectId, messageId },
      () => !closed && live() && botRole(projectId) === role,
      scopedTools && (() => new Map([...scopedTools, ...(notes?.tools ?? [])])))
  }
  const coordinator = coordinatorEngine && new CoordinatorTurns(database.db, registry, changes.publish, {
    engine: coordinatorEngine, hooks, cwd: cwd ?? process.cwd(), grant: coordinatorMcp,
    approve: (project, input) => workers.approve(project, input), live: changes.publishLive,
  })
  if (coordinator) tools.set('app_create_sub_bot', subBotTool(database.db, changes, workers, coordinator))
  const routines = new Routines(database.db, changes.publish, {
    coordinator, cwd: cwd ?? process.cwd(), watchEnabled, watchWorkspaces, watchRequireProjectCwd,
  })
  tools.set('app_routines', routineTool(routines))
  const app = createApp(database.db, workers, changes, access, plugins, coordinator,
    sshUnix && port === null, routines, broker, surfaces, cwd,
    notes && ((app, project) => mountNotes(app, project, notes)))
  const servers: Awaited<ReturnType<typeof listen>>[] = []
  function close() {
    return closed ??= (async () => {
      mcp.close()
      notes?.close()
      surfaces?.close()
      try {
        const results = await Promise.allSettled([
          ...servers.map(closeListener), coordinator?.close(), workers.close(),
          routines.close(), preview.close(),
        ])
        await hooks.close()
        await plugins.close()
        const failure = results.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        database.close()
      }
    })()
  }
  try {
    if (pauseRoutinesOnStart) routines.pauseBeforeStart()
    seedSystemBots(database.db)
    const stateDir = dirname(databasePath)
    const warn = () => console.error('Plugin reload rejected one or more candidates')
    const { rejected } = await plugins.start({
      builtin: fileURLToPath(new URL('../plugins', import.meta.url)),
      installed: join(stateDir, 'plugins'),
      ...pluginRoots,
    }, stateDir, warn)
    if (rejected.length) warn()
    pluginsReady = true
    broker.discardInactiveGrants()
    let productPort: number | null = null
    if (port !== null) {
      const http = await listen(app.fetch, { port })
      servers.push(http)
      const address = http.address()
      if (!address || typeof address === 'string') throw new Error('Loopback listener unavailable')
      productPort = address.port
    }
    const toolsHttp = await listen((request) => new URL(request.url).pathname === '/mcp'
      ? mcp.handle(request) : new Response(null, { status: 404 }), { port: 0 })
    servers.push(toolsHttp)
    const toolsAddress = toolsHttp.address()
    if (!toolsAddress || typeof toolsAddress === 'string') throw new Error('MCP listener unavailable')
    mcp.listen(toolsAddress.port)
    surfaces?.start()
    coordinator?.recover()
    workers.recover()
    servers.push(await listen(app.fetch, { path: socketPath }))
    routines.start()
    return { socketPath, port: productPort, plugins, coordinatorMcp, close }
  } catch (error) {
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], startupMessage(error))
    }
    throw error
  }
}

function startupMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown startup error'
}

function accessFromEnv() {
  const rawAccess = process.env.BOTLING_ACCESS_JSON
  if (rawAccess === undefined) return undefined
  let config: ReturnType<typeof accessConfig.parse>
  try {
    config = accessConfig.parse(JSON.parse(rawAccess))
  } catch {
    throw new Error('Invalid BOTLING_ACCESS_JSON configuration')
  }
  return cloudflareAccess(config)
}

function watchWorkspacesFromEnv(requireProjectCwd: boolean) {
  const raw = process.env.BOTLING_WATCH_PROJECTS_JSON
  if (raw === undefined) return
  let config: Record<string, unknown>
  try {
    config = z.record(identifier, z.unknown()).parse(JSON.parse(raw))
  } catch {
    throw new Error('Invalid BOTLING_WATCH_PROJECTS_JSON configuration')
  }
  const workspaces = new Map<string, string>()
  const workspacePath = z.string().max(4096).refine(isAbsolute)
  for (const [id, folder] of Object.entries(config)) {
    const parsed = workspacePath.safeParse(folder)
    const skip = (reason: string) => console.error(`Core v5 watch skipped for ${id}: ${reason}`)
    if (!parsed.success) {
      skip('expected an absolute workspace path')
      continue
    }
    let path: string
    try {
      path = canonicalDirectory(parsed.data)
    } catch {
      skip('workspace is unavailable or not a directory')
      continue
    }
    if (requireProjectCwd && path !== parsed.data) {
      skip('workspace path is not canonical')
      continue
    }
    workspaces.set(id, path)
  }
  return workspaces
}

export async function runCli(notes?: NotesFactory) {
  try {
    process.umask(0o077)
    const stateDir = process.env.BOTLING_STATE_DIR ?? join(homedir(), '.botling-core-v5')
    if (process.argv[2] === 'plugin') {
      const result = await pluginCli(join(stateDir, 'botling.sock'), process.argv.slice(3))
      process.stdout.write(result + (result.endsWith('\n') ? '' : '\n'))
    } else {
      const sshUnix = process.argv[2] === '--ssh'
      const desktop = sshUnix || process.argv[2] === '--desktop'
      if (desktop && !process.env.BOTLING_STATE_DIR) throw new Error('Desktop mode requires a state directory')
      const port = desktop ? null : Number(process.env.BOTLING_PORT ?? '4177')
      const access = desktop ? undefined : accessFromEnv()
      const selected = process.env.BOTLING_COORDINATOR_ENGINE ?? 'mock'
      const coordinatorEngine = desktop ? engineNames.find((name) => name === selected) : undefined
      if (desktop && !coordinatorEngine) throw new Error('Unknown desktop coordinator engine')
      const watchRequireProjectCwd = process.env.BOTLING_WATCH_REQUIRE_PROJECT_CWD === '1'
      const watchWorkspaces = watchWorkspacesFromEnv(watchRequireProjectCwd)
      let stopping = false
      let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
      const close = () => {
        stopping = true
        if (desktop && !sshUnix) process.stdin.pause()
        void daemon?.close().catch(() => { process.exitCode = 1 })
      }
      process.once('SIGTERM', close)
      process.once('SIGINT', close)
      if (desktop && !sshUnix) {
        process.stdin.once('end', close)
        process.stdin.resume()
      }
      daemon = await startDaemon({
        stateDir, port, sshUnix, access, coordinatorEngine, notes,
        watchEnabled: process.env.BOTLING_ENABLE_WATCH === '1',
        cwd: process.env.BOTLING_WORKSPACE, watchWorkspaces,
        watchRequireProjectCwd, pauseRoutinesOnStart: process.env.BOTLING_PAUSE_ROUTINES_ON_START === '1',
        surfacePilot: desktop && !sshUnix && process.env.BOTLING_ENABLE_SURFACES === '1' ? true : undefined,
        pluginRoots: { dev: process.env.BOTLING_PLUGIN_DEV_DIR },
      }).catch((error) => {
        close()
        throw error
      })
      if (stopping) close()
      else console.log(daemon.port === null ? 'Botling core listening on Unix socket'
        : `Botling core listening on 127.0.0.1:${daemon.port}`)
    }
  } catch (error) {
    console.error('Botling core command failed:', JSON.stringify(startupMessage(error)))
    process.exitCode = 1
  }
}

if (import.meta.main) await runCli()
