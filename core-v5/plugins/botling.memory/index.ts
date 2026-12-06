const directory = '.bot/plugins/botling.memory/'
const file = directory + 'memory.md'
const workspaceRequirement = 'The project folder must already contain ' + directory + ' for the workspace target.'
const key = 'memory'
const maxBytes = 8192
const maxLines = 150
const maxPromptCharacters = 2048

type Target = 'records' | 'workspace'
type Write = { target?: Target; markdown: string; version?: number; expectedSha256?: string | null }

const targetProperty = { type: 'string', enum: ['records', 'workspace'], default: 'records' }

function targetOf(input: unknown): Target {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a memory request')
  if (!('target' in input) || input.target === 'records') return 'records'
  if (input.target === 'workspace') return 'workspace'
  throw new Error('Unknown memory target')
}

function read(input: unknown) {
  const target = targetOf(input)
  if (Object.keys(input as object).some((field) => field !== 'target')) throw new Error('Unexpected memory field')
  return { hostEffects: [target === 'workspace' ? { op: 'fs.read', path: file } : { op: 'records.get', key }] }
}

function write(input: unknown) {
  const target = targetOf(input)
  const { markdown, version, expectedSha256 } = input as Write
  // JSON.stringify escapes lone surrogates and control characters before counting UTF-8 bytes.
  if (typeof markdown !== 'string' || markdown.length > maxBytes ||
      encodeURI(JSON.stringify(markdown)).replace(/%[0-9A-F]{2}/g, 'x').length > maxBytes) {
    throw new Error('Memory must fit in 8 KiB of JSON-encoded UTF-8')
  }
  const fields = new Set(['target', 'markdown', target === 'records' ? 'version' : 'expectedSha256'])
  if (Object.keys(input as object).some((field) => !fields.has(field))) throw new Error('Unexpected memory field')
  if (target === 'workspace') {
    if (expectedSha256 !== null && (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256))) {
      throw new Error('Use the hash returned by memory_read, or null for a new file')
    }
    return { hostEffects: [{ op: 'fs.write', path: file, content: markdown, expectedSha256 }] }
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Use the version returned by memory_read, or 0 for a new record')
  }
  return { hostEffects: [{ op: 'records.put', key, value: markdown, version }] }
}

export const commands = { memory_read: read, memory_write: write }
export const tools = {
  memory_read: {
    description: 'Read project memory and its update version. Use target workspace for memory injected into turns. ' +
      workspaceRequirement,
    roles: ['coordinator'],
    inputSchema: { type: 'object', additionalProperties: false, properties: { target: targetProperty } },
    invoke: read,
  },
  memory_write: {
    description: 'Replace project memory. For records, pass version (0 if absent). ' +
      'For workspace, pass expectedSha256 (null if absent). ' + workspaceRequirement,
    roles: ['coordinator'],
    inputSchema: {
      type: 'object', required: ['markdown'], additionalProperties: false,
      properties: {
        target: targetProperty,
        markdown: { type: 'string', maxLength: maxBytes },
        version: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
        expectedSha256: { type: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
      },
    },
    invoke: write,
  },
}

export const hooks = {
  beforeTurn(_input: unknown, effects?: readonly unknown[]) {
    if (!effects) return { hostEffects: [{ op: 'fs.read', path: file }] }
    const [result] = effects
    if (!result || typeof result !== 'object' || !('content' in result) || typeof result.content !== 'string') return
    const content = result.content.trim()
    if (!content) return
    const lines = content.split(/\r\n?|\n/)
    const characters = Array.from(lines.slice(0, maxLines).join('\n'))
    const excerpt = characters.slice(0, maxPromptCharacters).join('').trimEnd()
    const clipped = lines.length > maxLines || characters.length > maxPromptCharacters
    return { systemAppend: [
      'Project memory',
      excerpt,
      ...(clipped ? ['[Memory excerpt truncated. Use memory_read with target workspace to read and condense it.]'] : []),
    ].join('\n\n') }
  },
}
