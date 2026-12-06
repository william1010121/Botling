import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

try {
  const { bundle, request } = JSON.parse(readFileSync(0, 'utf8'))
  // Only JavaScript values cross into the context. Keep process, imports and host callbacks outside it.
  const context = createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
  })
  runInContext(bundle, context, { timeout: 1500 })
  const describe = (plugin) => {
    const describeEntries = (value, describeEntry) => Object.entries(value ?? {}).map(([id, handler]) => {
      return [id, describeEntry(handler)]
    })
    return {
      hooks: describeEntries(plugin.hooks, (handler) => typeof handler === 'function'),
      commands: describeEntries(plugin.commands, (handler) => typeof handler === 'function'),
      tools: describeEntries(plugin.tools, (tool) => ({
        description: tool.description, roles: tool.roles, inputSchema: tool.inputSchema,
        callable: typeof tool.invoke === 'function',
      })),
    }
  }
  const invoke = async (plugin, request) => {
    if (request.kind === 'describe') return describe(plugin)
    const entries = request.kind === 'command' ? plugin.commands : request.kind === 'hook' ? plugin.hooks : plugin.tools
    if (!entries || !Object.hasOwn(entries, request.id)) throw new Error('Missing handler')
    const handler = entries[request.id]
    if (request.kind === 'command') return handler(request.input, request.scope && Object.freeze(request.scope))
    if (request.kind === 'hook') return handler(request.input, request.effects)
    return handler.invoke(request.input, request.context)
  }
  runInContext(`
    const { describe, invoke } = { describe: (${describe}), invoke: (${invoke}) }
    let reply
    invoke(botlingPlugin, JSON.parse(${JSON.stringify(JSON.stringify(request))})).then(
      value => { reply = JSON.stringify({ value: value ?? null }) },
      () => {},
    )
  `, context, { timeout: 1500 })
  const result = runInContext('reply', context, { timeout: 1500 })
  if (typeof result !== 'string') throw new Error('Plugin did not return JSON')
  process.stdout.write(result)
} catch {
  process.exitCode = 1
}
