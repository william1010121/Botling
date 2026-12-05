import { readFileSync } from 'node:fs'
import { callSocket } from '../src/http/socket-client.ts'
import { identifier } from '../src/http/input.ts'

const [socketPath, rawProject, ...extra] = process.argv.slice(2)
if (!socketPath || !rawProject || extra.length) throw new Error('Usage: seed-surface-pilot.ts <socket> <project>')
const project = identifier.parse(rawProject)
const root = '/api/bots/' + project
const fixture = JSON.parse(readFileSync(new URL('../fixtures/surface-audit-0205.json', import.meta.url), 'utf8')) as {
  source: string
  observedAt: string
  workstreams: { key: string; dependsOn: string[]; resources: object[] }[]
}

const call = (path: string, data?: object) => callSocket(socketPath, path, JSON.stringify(data), 'Pilot request')
const catalog = await call(root + '/surfaces') as { surfaceId: string; granted: boolean }[]
if (!catalog.some(({ surfaceId, granted }) => surfaceId === 'research-os' && granted)) {
  throw new Error('Grant Research OS to this isolated pilot project first')
}
const ids = new Map<string, string>()
const observedAt = Date.parse(fixture.observedAt)
for (const { key, dependsOn, resources, ...input } of fixture.workstreams) {
  const dependencies = dependsOn.map((dependency) => {
    const id = ids.get(dependency)
    if (!id) throw new Error('Invalid audit dependency')
    return id
  })
  const receipt = await call(root + '/surfaces/emit', {
    requestId: 'audit-0205-' + key, kind: 'create', target: { surfaceId: 'research-os' },
    input: { ...input, dependsOn: dependencies, resources: resources.map((entry) => ({ ...entry, observedAt })),
      source: fixture.source, observedAt },
  }) as { target: { entityId: string } }
  ids.set(key, identifier.parse(receipt.target.entityId))
}
console.log(JSON.stringify(Object.fromEntries(ids)))
