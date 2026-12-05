const dependencies = [
  { name: 'esbuild', purpose: 'Plugin bundling' },
  { name: 'semver', purpose: 'Version validation' },
  { name: 'zod', purpose: 'Manifest validation' },
]

function describe(input: unknown) {
  if (input === null) return { tab: 'deps.inventory', dependencies }
  if (typeof input !== 'string') throw new Error('Expected a dependency name')
  const query = input.toLowerCase()
  return {
    tab: 'deps.inventory',
    dependencies: dependencies.filter(({ name }) => name.includes(query)),
  }
}

export const commands = { 'deps.describe': describe }
