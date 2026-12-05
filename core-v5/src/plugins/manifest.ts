import { parse } from 'semver'
import { z } from 'zod'

export const pluginId = z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/).max(128)
const id = pluginId
const slots = z.array(z.strictObject({ id, title: z.string().min(1).max(128).optional() }))
  .max(128).default([])

const semver = z.string().max(256).refine((value) => {
  const parsed = parse(value)
  return parsed && value === parsed.version + (parsed.build.length ? '+' + parsed.build.join('.') : '')
})
const path = z.string().max(512).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/)
  .refine((value) => value.split('/').every((part) => part !== '.' && part !== '..'))
const asset = z.strictObject({ path, file: z.string() })
const contributions = {
  pluginId: id,
  ui: z.strictObject({ tabs: slots, chatCards: slots, pinItems: slots })
    .default(() => ({ tabs: [], chatCards: [], pinItems: [] })),
  mcp: z.strictObject({ tools: slots }).default(() => ({ tools: [] })),
  commands: slots,
  hooks: slots,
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
  const freezeSlots = (list: Manifest['commands']) => Object.freeze(list.map((slot) => Object.freeze(slot)))
  return Object.freeze({
    pluginId: manifest.pluginId,
    revision: manifest.revision,
    ui: Object.freeze({
      tabs: freezeSlots(manifest.ui.tabs),
      chatCards: freezeSlots(manifest.ui.chatCards),
      pinItems: freezeSlots(manifest.ui.pinItems),
    }),
    mcp: Object.freeze({ tools: freezeSlots(manifest.mcp.tools) }),
    commands: freezeSlots(manifest.commands),
    hooks: freezeSlots(manifest.hooks),
    ...manifest.version && { version: manifest.version },
    ...manifest.guides && { guides: Object.freeze(manifest.guides.map((asset) => Object.freeze(asset))) },
    ...manifest.skills && { skills: Object.freeze(manifest.skills.map((asset) => Object.freeze(asset))) },
  })
}
