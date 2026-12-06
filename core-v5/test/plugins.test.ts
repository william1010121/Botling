import { z } from 'zod'
import { defineTool } from '../src/mcp/tools.ts'
import { expect, test } from 'vitest'
import { PluginHost } from '../src/plugins/host.ts'

const tools = new Map([['read_note', defineTool('Read a note', ['coordinator'], z.strictObject({}), () => 1)]])

const hooks = new Map([['beforeTurn' as const, () => null]])
const sample = (revision: string) => ({
  pluginId: 'fixture',
  revision,
  ui: { tabs: [{ id: 'notes' }], chatCards: [{ id: 'note' }], pinItems: [{ id: 'pinned' }] },
  mcp: { tools: [{ id: 'read_note' }] },
  commands: [{ id: 'note' }],
  capabilities: ['hooks'],
  hooks: [{ id: 'beforeTurn' }],
})

test('loads all six slots and commits a coherent revision, preserving the old revision on a bad load', async () => {
  const host = new PluginHost()
  const first = sample('1.0.0')
  const firstHandlers = new Map([['note', (input: unknown) => ({ revision: 1, input })]])
  const manifest = host.load(first, firstHandlers, tools, hooks)
  first.ui.tabs[0].id = 'modified'
  firstHandlers.clear()
  expect(host.list()).toEqual([sample('1.0.0')])
  expect(Object.isFrozen(manifest.ui.tabs[0])).toBe(true)
  expect(await host.dispatch('note', 'payload')).toEqual({ revision: 1, input: 'payload' })

  const second = { ...sample('2.0.0'), commands: [{ id: 'note2' }] }
  expect(() => host.load(second, new Map([['unrelated', () => 2]]), tools, hooks)).toThrow('handler missing')
  expect(() => host.activate('fixture', '2.0.0')).toThrow('unavailable')
  expect(await host.dispatch('note', null)).toEqual({ revision: 1, input: null })
  expect(host.list()).toEqual([sample('1.0.0')])

  host.load(second, new Map([['note2', () => 2]]), tools, hooks)
  expect(host.list()).toEqual([second])
  await expect(host.dispatch('note', null)).rejects.toThrow('Unknown')
  expect(await host.dispatch('note2', null)).toBe(2)
  expect(() => host.load(second, new Map([['note2', () => 3]]), tools, hooks)).toThrow('already registered')

  host.activate('fixture', '1.0.0')
  expect(await host.dispatch('note', 'rollback')).toEqual({ revision: 1, input: 'rollback' })
})

test('rejects invalid and conflicting manifests atomically across plugins', async () => {
  const host = new PluginHost()
  const handlers = new Map([['note', () => 1]])
  host.load(sample('1.0.0'), handlers, tools, hooks)
  expect(() => host.load(sample('latest'), handlers, tools, hooks)).toThrow()
  const duplicate = { ...sample('1.0.0'), pluginId: 'other', revision: '2.0.0' }
  expect(() => host.load(duplicate, handlers, tools, hooks)).toThrow('Duplicate')
  expect(host.list()).toEqual([sample('1.0.0')])
  expect(await host.dispatch('note', null)).toBe(1)
  await expect(host.dispatch('__proto__', null)).rejects.toThrow('Unknown')
})
