import { valid } from 'semver'
import { z } from 'zod'

const id = z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/).max(128)
const slots = z.array(z.strictObject({ id, title: z.string().min(1).max(128).optional() }))
  .max(128).default([])

export const manifestSchema = z.strictObject({
  pluginId: id,
  revision: z.string().max(128).refine((value) => valid(value) === value),
  ui: z.strictObject({ tabs: slots, chatCards: slots, pinItems: slots })
    .default(() => ({ tabs: [], chatCards: [], pinItems: [] })),
  mcp: z.strictObject({ tools: slots }).default(() => ({ tools: [] })),
  commands: slots,
  hooks: slots,
})

type Manifest = z.infer<typeof manifestSchema>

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
  })
}
