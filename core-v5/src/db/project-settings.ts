import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from './init.ts'
import { projects, rehearsalProjects } from './schema.ts'
import { permissionModes } from '../engines/adapter.ts'

const importedProfile = z.object({ sourceProfile: z.object({ folder: z.string() }) })

export function canonicalDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error('Expected an absolute directory')
  const real = realpathSync.native(path)
  if (!statSync(real).isDirectory()) throw new Error('Expected an existing directory')
  return real
}

export function executionSettings(db: Database, projectId: string, fallback = process.cwd()) {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get()
  if (!project) throw new Error('Project unavailable')
  let cwd = project.cwd
  if (cwd !== null) {
    if (canonicalDirectory(cwd) !== cwd) throw new Error('Project directory changed')
  } else {
    const rehearsal = db.select({ archived: rehearsalProjects.archived }).from(rehearsalProjects)
      .where(eq(rehearsalProjects.projectId, projectId)).get()
    const profile = importedProfile.safeParse(rehearsal?.archived)
    const folder = profile.success ? profile.data.sourceProfile.folder : undefined
    cwd = canonicalDirectory(folder?.startsWith('file://') ? importedDirectory(folder) : folder ?? fallback)
  }
  return { cwd, permissionMode: z.enum(permissionModes).parse(project.permissionMode) }
}

function importedDirectory(folder: string) {
  try {
    return fileURLToPath(folder, { windows: false })
  } catch {
    throw new Error('Invalid imported project directory URL')
  }
}
