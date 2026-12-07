// Run on a staging copy before starting the adapter. Uses import-rehearsal's mapping JSON.
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { readRehearsalFile } from './import-rehearsal.ts'

const mapping = z.array(z.object({
  legacyId: z.string().min(1).max(200),
  projectId: z.string().regex(/^v3-[0-9a-f]{48}$/),
})).min(1)
const waiting = z.array(z.string())
const maxBytes = 64 * 1024 * 1024

function stagedJson(file: string): unknown {
  return JSON.parse(readRehearsalFile(file, maxBytes).toString('utf8'))
}

export function importNoteProfile(source: string, importMap: string, profile: string) {
  const entries = mapping.parse(stagedJson(importMap))
  const ids = new Map(entries.map(({ legacyId, projectId }) => [legacyId, projectId]))
  if (entries.length !== ids.size || new Set(ids.values()).size !== entries.length) {
    throw new Error('The Note import mapping must be one-to-one')
  }
  const old = z.record(z.string(), z.json()).parse(stagedJson(source))
  const data = new Map<string, unknown>()
  let views = 0
  let margins = 0
  for (const [legacyId, projectId] of ids) {
    for (const namespace of ['view', 'margin'] as const) {
      const key = `${namespace}:${legacyId}`
      if (!Object.hasOwn(old, key)) continue
      data.set(`${namespace}:${projectId}`, old[key])
      if (namespace === 'view') views++
      else margins++
    }
  }
  const index = Object.hasOwn(old, 'margin:bots') ? waiting.parse(old['margin:bots']) : []
  const pending = [...new Set(index.flatMap((id) => {
    const mapped = ids.get(id)
    return mapped && data.has(`margin:${mapped}`) ? [mapped] : []
  }))]
  data.set('margin:bots', pending)
  const root = resolve(profile)
  let dir = root
  for (const part of ['v5-adapter', 'plugin-data', 'botling.note']) {
    privateFolder(dir)
    dir = join(dir, part)
    try { mkdirSync(dir, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  privateFolder(dir)
  const target = join(dir, 'storage.json')
  const stage = join(dir, `.storage-${randomUUID()}`)
  const text = JSON.stringify(Object.fromEntries(data))
  if (Buffer.byteLength(text) > maxBytes) throw new Error('The remapped Note profile is too large')
  writeFileSync(stage, text, { flag: 'wx', mode: 0o600 })
  try {
    // Exclusive publication, even if another invocation has just created the destination.
    linkSync(stage, target)
  } finally { rmSync(stage) }
  return { target, views, margins, pending: pending.length }
}

function privateFolder(path: string) {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error('The staging profile must be a private, real directory')
  }
}

if (import.meta.main) {
  const [source, mapping, profile, extra] = process.argv.slice(2)
  if (!source || !mapping || !profile || extra) {
    throw new Error('Use import-note-profile.ts <staged-note-storage.json> <import-mapping.json> <staging-app-data-dir>')
  }
  console.log(JSON.stringify(importNoteProfile(source, mapping, profile)))
}
