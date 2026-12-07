import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { importRehearsal, linkRehearsalSubBots } from '../scripts/import-rehearsal.ts'
import { startDaemon } from '../src/daemon.ts'
import { openDatabase } from '../src/db/init.ts'
import { projects, rehearsalMessages, rehearsalProjects } from '../src/db/schema.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

function fixture() {
  const root = mkdtempSync('/tmp/core-rehearsal-')
  roots.push(root)
  const state = join(root, 'state')
  const assets = join(root, 'assets')
  const manifest = join(root, 'source.json')
  const sha256 = createHash('sha256').update('attachment bytes').digest('hex')
  mkdirSync(assets)
  writeFileSync(join(assets, sha256), 'attachment bytes')
  const input = {
    format: 'botling-v3-rehearsal-1',
    projects: [{
      id: 'v3:first', name: 'First', archived: { permissionState: 'confirmation-required', settings: { name: 'First' } },
      waitingCount: 1,
      messages: [
        { id: 'b', role: 'user', text: 'first', archived: { view: 'first' },
          attachments: [{ name: 'test.pdf', sha256 }] },
        { id: 'a', role: 'worker', text: 'second', archived: { view: 'second' },
          attachments: [{ name: 'unavailable.pdf', sha256: null }] },
      ],
    }],
  }
  writeFileSync(manifest, JSON.stringify(input))
  return { state, assets, manifest, input, sha256 }
}

function socket(path: string, route: string) {
  return new Promise<{ status?: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ socketPath: path, path: route, headers: { host: 'localhost' } }, async (res) => {
      try {
        let body = ''
        for await (const chunk of res) body += chunk
        resolve({ status: res.statusCode, headers: res.headers, body })
      } catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.end()
  })
}

test('reconciles imported text, ID mapping, archived waiting count and project-scoped attachment hashes', async () => {
  const { state, assets, manifest, input, sha256 } = fixture()
  input.projects.push({
    id: 'v3:other', name: 'Other', archived: { permissionState: 'confirmation-required', settings: { name: 'Other' } },
    waitingCount: 0,
    messages: [{ id: 'c', role: 'user', text: 'other project', archived: { view: 'other' },
      attachments: [{ name: 'other.pdf', sha256 }] }],
  })
  writeFileSync(manifest, JSON.stringify(input))
  const [{ projectId, ids, waitingCount, messageCount }, other] = importRehearsal(manifest, assets, state)
  expect([waitingCount, messageCount]).toEqual([1, 2])
  expect(ids).toEqual([
    { legacyId: 'b', messageId: 1, sha256: [sha256] },
    { legacyId: 'a', messageId: 2, sha256: [null] },
  ])
  const db = openDatabase(join(state, 'core.sqlite'))
  try {
    expect(db.db.select().from(rehearsalMessages).all()).toMatchObject([
      { legacyId: 'b', sourceOrder: 0 }, { legacyId: 'a', sourceOrder: 1 }, { legacyId: 'c', sourceOrder: 0 },
    ])
    expect(db.db.select().from(rehearsalProjects).get()).toMatchObject({
      legacyId: 'v3:first', archived: { permissionState: 'confirmation-required' }, waitingCount: 1,
    })
  } finally { db.close() }
  const daemon = await startDaemon({ stateDir: state, port: 0, coordinatorEngine: 'mock' })
  try {
    const base = `/api/bots/${projectId}`
    const view = await socket(daemon.socketPath, base + '/snapshot')
    expect(JSON.parse(view.body)).toMatchObject({
      messages: [{ id: 1, text: 'first' }, { id: 2, text: 'second' }],
      approvals: [], rehearsal: { waitingCount: 1 },
      attachments: [{ messageId: 1, id: 0, sha256 }, { messageId: 2, id: 0, sha256: null }],
      coordinator: { recent: [] },
    })
    const url = base + '/attachments/1/0'
    const download = await socket(daemon.socketPath, url)
    expect(download).toMatchObject({ status: 200, headers: { 'content-disposition': 'attachment' } })
    expect(createHash('sha256').update(download.body).digest('hex')).toBe(sha256)
    expect((await socket(daemon.socketPath, base + '/attachments/2/0')).status).toBe(404)
    const otherAttachment = `/attachments/${other.ids[0].messageId}/0`
    expect((await socket(daemon.socketPath, `/api/bots/${other.projectId}` + otherAttachment)).status).toBe(200)
    expect((await socket(daemon.socketPath, base + otherAttachment)).status).toBe(404)
    expect((await socket(daemon.socketPath, url.replace(projectId, 'unrelated'))).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${daemon.port}${url}`)).status).toBe(404)
  } finally { await daemon.close() }
})

test('refuses changed bytes, symlinks and an existing target without replacing source or destination', () => {
  const { state, assets, manifest, sha256 } = fixture()
  const file = join(assets, sha256)
  writeFileSync(file, 'changed')
  expect(() => importRehearsal(manifest, assets, state)).toThrow(/hash/)
  expect(existsSync(state)).toBe(false)
  rmSync(file)
  symlinkSync(manifest, file)
  expect(() => importRehearsal(manifest, assets, state)).toThrow()
  expect(existsSync(state)).toBe(false)
  rmSync(file)
  writeFileSync(file, 'attachment bytes')
  mkdirSync(state)
  const sentinel = join(state, 'sentinel')
  writeFileSync(sentinel, 'existing')
  expect(() => importRehearsal(manifest, assets, state)).toThrow()
  expect(readFileSync(sentinel, 'utf8')).toBe('existing')
})

test('duplicate IDs roll back the entire rehearsal and clean up the exclusively created destination', () => {
  const { state, assets, manifest, input } = fixture()
  input.projects[0].messages[1].id = input.projects[0].messages[0].id
  writeFileSync(manifest, JSON.stringify(input))
  expect(() => importRehearsal(manifest, assets, state)).toThrow()
  expect(existsSync(state)).toBe(false)
})

test('links archived workflows and attachment history even when the child preceded its parent', async () => {
  const { state, assets, manifest, input, sha256 } = fixture()
  const [original] = input.projects
  const parent = { ...original, id: 'v3:parent', messages: [] }
  const child = { ...original, archived: { ...original.archived, sourceProfile: { parent: parent.id, workflow: {} } } }
  writeFileSync(manifest, JSON.stringify({ ...input, projects: [child] }))
  expect(() => importRehearsal(manifest, assets, state)).toThrow(/top-level parent/)
  expect(existsSync(state)).toBe(false)
  const discussion = { ...original, id: 'v3:discussion',
    archived: { ...original.archived, sourceProfile: { parent: parent.id, ephemeral: true } } }
  writeFileSync(manifest, JSON.stringify({ ...input, projects: [child, parent, discussion] }))
  const [a, b, room] = importRehearsal(manifest, assets, state, true)
  expect(linkRehearsalSubBots(state)).toBe(2)
  expect(linkRehearsalSubBots(state)).toBe(2)
  const db = openDatabase(join(state, 'core.sqlite'))
  try {
    expect(db.db.select().from(projects).all()).toContainEqual(expect.objectContaining({
      id: a.projectId, parentId: b.projectId, subBotKind: 'workflow',
    }))
    expect(db.db.select().from(projects).all()).toContainEqual(expect.objectContaining({
      id: room.projectId, parentId: b.projectId, subBotKind: 'discussion',
    }))
  } finally { db.close() }
  const daemon = await startDaemon({ stateDir: state, port: null, coordinatorEngine: 'mock' })
  try {
    const path = '/api/bots/' + a.projectId
    const view = JSON.parse((await socket(daemon.socketPath, path + '/snapshot')).body)
    expect(view).toMatchObject({
      project: { parentId: b.projectId }, messages: [{ text: 'first' }, { text: 'second' }],
      coordinator: { recent: [] }, permissions: { reply: false },
    })
    const download = await socket(daemon.socketPath, path + '/attachments/' + a.ids[0].messageId + '/0')
    expect(download.status).toBe(200)
    expect(createHash('sha256').update(download.body).digest('hex')).toBe(sha256)
  } finally { await daemon.close() }
})
