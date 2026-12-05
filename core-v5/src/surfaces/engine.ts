import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import type { EngineAdapter } from '../engines/adapter.ts'
import { ENGINE_CAPABILITIES } from '../engines/registry.ts'

export type SurfacePilot = true | {
  // The embedder vouches for the submitted adapter's workspace and tool isolation.
  verifiedAdapter: EngineAdapter
  workspaces: ReadonlyMap<string, string>
}

export function pilotEngine(pilot: SurfacePilot | undefined, defaultCwd: string, stateDir: string) {
  const workspaces = new Map<string, { cwd: string; ino: number; dev: number }>()
  if (!pilot || pilot === true) return () => undefined
  const engine = pilot.verifiedAdapter.engine
  if (!Object.hasOwn(ENGINE_CAPABILITIES, engine) || !ENGINE_CAPABILITIES[engine].toolTransport) {
    throw new Error('Surface engine requires a verified MCP transport')
  }
  const privatePaths = [defaultCwd, stateDir].map((path) => realpathSync.native(path))
  const contains = (parent: string, child: string) => {
    const tail = relative(parent, child)
    return !tail || (tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail))
  }
  for (const [projectId, folder] of pilot.workspaces) {
    if (!isAbsolute(folder) || !lstatSync(folder).isDirectory()) throw new Error('Surface workspace must be absolute')
    const cwd = realpathSync.native(folder)
    const { dev, ino } = lstatSync(cwd)
    if ([...privatePaths, ...Array.from(workspaces.values(), (entry) => entry.cwd)].some((other) => {
      const info = lstatSync(other)
      return contains(other, cwd) || contains(cwd, other) || (info.dev === dev && info.ino === ino)
    })) {
      throw new Error('Surface workspace must be separate')
    }
    workspaces.set(projectId, { cwd, ino, dev })
  }
  return (projectId: string) => {
    const entry = workspaces.get(projectId)
    if (!entry) return
    const { cwd, ino, dev } = entry
    try {
      const current = lstatSync(cwd)
      if (current.isDirectory() && current.ino === ino && current.dev === dev && realpathSync.native(cwd) === cwd) {
        return { engine, cwd }
      }
    } catch {
      // A missing or replaced pilot workspace invalidates execution.
    }
  }
}
