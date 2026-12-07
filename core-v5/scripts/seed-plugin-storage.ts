// Only keys and fields that the installed plugins use as bot references are rewritten.
const keyed = new Map([
  ['design-duel', new Set(['current'])],
  ['reading-coach', new Set(['current', 'coach', 'coachName'])],
])
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function remapPluginStorage(plugin: string, source: unknown, mapping: ReadonlyMap<string, string>) {
  if (!record(source)) throw new Error('Plugin storage must be a JSON object')
  let skipped = 0
  const output = new Map<string, unknown>()
  for (const [key, raw] of Object.entries(source)) {
    const [kind, id, ...rest] = key.split(':')
    let nextKey = key
    let value = raw
    if (id !== undefined && keyed.get(plugin)?.has(kind!)) {
      const mapped = mapping.get(id)
      if (!mapped) { skipped++; continue }
      nextKey = [kind, mapped, ...rest].join(':')
    }
    if (plugin === 'progress-tab' && (key === 'marked' || key === 'marked.newmodel') && typeof raw === 'string') {
      value = mapping.get(raw)
      if (!value) { skipped++; continue }
    }
    const field = plugin === 'design-duel' && (kind === 'card' || kind === 'task') ? 'botId'
      : plugin === 'reading-coach' && kind === 'coach' ? 'project' : null
    if (field && record(raw) && Object.hasOwn(raw, field)) {
      const id = raw[field]
      const mapped = typeof id === 'string' ? mapping.get(id) : undefined
      if (!mapped) { skipped++; continue }
      value = { ...raw, [field]: mapped }
    }
    if (output.has(nextKey)) throw new Error('Plugin storage keys collide after import')
    output.set(nextKey, value)
  }
  return { storage: Object.fromEntries(output), skipped }
}
