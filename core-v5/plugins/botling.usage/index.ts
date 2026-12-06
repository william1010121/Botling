const measurements = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
  'contextUsed', 'contextLimit'] as const

type Reading = Partial<Record<typeof measurements[number], number>>
type Usage = Reading & { engine: string; timestamp: number }

function list(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a usage request')
  if (Object.keys(input).some((field) => field !== 'before')) throw new Error('Unexpected usage field')
  const before = 'before' in input ? input.before : undefined
  if (before !== undefined && (typeof before !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(before))) {
    throw new Error('Invalid usage cursor')
  }
  return { hostEffects: [{ op: 'records.list', before }] }
}

export const commands = { usage_list: list }

export const hooks = {
  onUsage({ engine, timestamp, ...usage }: Usage) {
    if (typeof engine !== 'string' || !/^[a-z][a-z0-9_-]{0,15}$/.test(engine) ||
        !Number.isSafeInteger(timestamp) || timestamp < 0) return
    const values = measurements.map((field) => {
      const value = usage[field]
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value.toString(36) : ''
    })
    if (!values.some(Boolean)) return
    const time = timestamp.toString(36).padStart(11, '0')
    const nonce = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString(36)
    // List effects return keys only. Keep the reading in its sortable key so a page needs one frame call.
    const key = [time, engine, nonce, ...values].join(':')
    return { hostEffects: [{ op: 'records.put', key, version: 0, value: null }] }
  },
}
