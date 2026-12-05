const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function own(value: ReturnType<typeof record>, key: string) {
  return value && Object.hasOwn(value, key) ? value[key] : undefined
}

function serviceNames(kernel: ReturnType<typeof record>, group: string) {
  const value = own(record(own(kernel, group)), 'services')
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((name): name is string => typeof name === 'string' && name.length > 0)) {
    throw new Error('Expected a list of service names')
  }
  return [...new Set(value)].sort()
}

function graph(input: unknown) {
  const manifests = own(record(input), 'manifests')
  if (!Array.isArray(manifests) || manifests.length === 0) throw new Error('Expected package manifests')
  const packages = new Map<string, { version: string | null; included: boolean }>()
  const providers = new Map<string, string[]>()
  const projects = manifests.map((value: unknown) => {
    const manifest = record(value)
    const name = own(manifest, 'name')
    const version = own(manifest, 'version')
    if (typeof name !== 'string' || !name.trim() || packages.has(name) ||
      (version !== undefined && typeof version !== 'string')) throw new Error('Invalid or duplicate package identity')
    packages.set(name, { version: version ?? null, included: true })
    const kernel = record(own(manifest, 'botling') ?? own(manifest, 'ccb'))
    const declarations = own(kernel, 'kernel') === 1 ? kernel : undefined
    for (const service of serviceNames(declarations, 'provides')) {
      const names = providers.get(service) ?? []
      names.push(name)
      providers.set(service, names)
    }
    return { name, manifest, declarations }
  })

  const edges = []
  const missing = []
  for (const { name, manifest, declarations } of projects) {
    // npm's optional dependencies override entries with the same name in dependencies.
    const optional = record(own(manifest, 'optionalDependencies'))
    for (const kind of groups) {
      const value = own(manifest, kind)
      if (value === undefined) continue
      const dependencies = record(value)
      if (!dependencies) throw new Error('Expected a dependency map')
      for (const [to, specifier] of Object.entries(dependencies)) {
        if (!to.trim() || typeof specifier !== 'string') throw new Error('Invalid dependency declaration')
        if (kind === 'dependencies' && own(optional, to) !== undefined) continue
        if (!packages.has(to)) packages.set(to, { version: null, included: false })
        edges.push({ from: name, to, kind, specifier })
      }
    }

    const required = new Set(serviceNames(declarations, 'requires'))
    const used = serviceNames(declarations, 'uses').filter((service) => !required.has(service))
    for (const [kind, services] of [['requires', required], ['uses', used]] as const) {
      for (const service of services) {
        const targets = (providers.get(service) ?? []).filter((provider) => provider !== name).sort()
        for (const to of targets) edges.push({ from: name, to, kind, service })
        if (kind === 'requires' && targets.length === 0) missing.push({ from: name, service })
      }
    }
  }
  const nodes = [...packages].map(([id, metadata]) => ({ id, ...metadata })).sort((a, b) => a.id.localeCompare(b.id))
  return { tab: 'deps.graph', nodes, edges, missing }
}

export const commands = { 'deps.graph': graph }
export const tools = {
  'deps.graph': {
    description: 'Build a graph from project package.json objects. Include workspace package manifests to resolve ' +
      'internal nodes and Botling service providers. External package nodes show declared dependencies.',
    roles: ['coordinator', 'worker'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['manifests'],
      properties: { manifests: { type: 'array', minItems: 1, items: { type: 'object' } } },
    },
    invoke: graph,
  },
}
