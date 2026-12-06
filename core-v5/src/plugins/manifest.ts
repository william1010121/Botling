import { parse } from 'semver'
import { z } from 'zod'
import { freezeSurface, manifestSurface } from '../surfaces/declaration.ts'

export const capabilities = z.enum(['records', 'workers', 'events', 'slots', 'surfaces', 'hooks', 'workspace-fs'])
export const hookEvent = z.enum(['beforeTurn', 'afterTurn', 'onUsage'])
export type HookEvent = z.infer<typeof hookEvent>
export const pluginId = z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/).max(128)
const id = pluginId
const slots = z.array(z.strictObject({ id, title: z.string().min(1).max(128).optional() }))
  .max(128).default([])

const path = z.string().max(512).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/)
  .refine((value) => value.split('/').every((part) => part !== '.' && part !== '..'))
const uiSlots = z.array(z.strictObject({
  id, title: z.string().min(1).max(128).optional(),
  entry: path.regex(/\.html$/).optional(), assets: z.array(path).max(32).optional(),
  commands: z.array(id).max(32).optional(),
})).max(128).default([])

const semver = z.string().max(256).refine((value) => {
  const parsed = parse(value)
  return parsed && value === parsed.version + (parsed.build.length ? '+' + parsed.build.join('.') : '')
})
const asset = z.strictObject({ path, file: z.string() })
const slash = z.array(z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  about: z.string().min(1).max(128),
  command: id,
})).max(128).optional()
const contributions = {
  pluginId: id,
  ui: z.strictObject({ tabs: uiSlots, chatCards: uiSlots, pinItems: uiSlots })
    .default(() => ({ tabs: [], chatCards: [], pinItems: [] })),
  mcp: z.strictObject({ tools: slots }).default(() => ({ tools: [] })),
  commands: slots,
  slash,
  surface: manifestSurface.optional(),
  capabilities: z.array(capabilities).max(capabilities.options.length)
    .refine((list) => new Set(list).size === list.length).optional(),
  hooks: z.array(z.strictObject({ id: hookEvent })).max(hookEvent.options.length)
    .refine((list) => new Set(list.map(({ id }) => id)).size === list.length).default([]),
}

export const diskManifestSchema = z.strictObject({
  ...contributions,
  version: semver.max(128),
  entry: path.optional(),
  guides: z.array(path).max(128).default([]),
  skills: z.array(path).max(128).default([]),
})

export const manifestSchema = z.strictObject({
  ...contributions,
  revision: semver,
})
export const activeManifestSchema = manifestSchema.extend({
  version: semver.max(128).optional(),
  guides: z.array(asset).max(128).optional(),
  skills: z.array(asset).max(128).optional(),
})

export type Manifest = z.infer<typeof activeManifestSchema>

export function freezeManifest(manifest: Manifest) {
  const freezeSlots = <T extends { id: string }>(list: T[]) => Object.freeze(list.map((slot) => Object.freeze(slot)))
  const freezeUI = (list: Manifest['ui']['tabs']) => Object.freeze(list.map((slot) => {
    if (slot.assets) Object.freeze(slot.assets)
    if (slot.commands) Object.freeze(slot.commands)
    return Object.freeze(slot)
  }))
  return Object.freeze({
    pluginId: manifest.pluginId,
    revision: manifest.revision,
    ui: Object.freeze({
      tabs: freezeUI(manifest.ui.tabs),
      chatCards: freezeUI(manifest.ui.chatCards),
      pinItems: freezeUI(manifest.ui.pinItems),
    }),
    mcp: Object.freeze({ tools: freezeSlots(manifest.mcp.tools) }),
    commands: freezeSlots(manifest.commands),
    ...manifest.slash && { slash: Object.freeze(manifest.slash.map((entry) => Object.freeze(entry))) },
    ...manifest.capabilities && { capabilities: Object.freeze(manifest.capabilities) },
    ...manifest.surface && { surface: freezeSurface(manifest.surface) },
    hooks: freezeSlots(manifest.hooks),
    ...manifest.version && { version: manifest.version },
    ...manifest.guides && { guides: Object.freeze(manifest.guides.map((asset) => Object.freeze(asset))) },
    ...manifest.skills && { skills: Object.freeze(manifest.skills.map((asset) => Object.freeze(asset))) },
  })
}
