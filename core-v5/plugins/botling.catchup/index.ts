function summary(input: unknown, scope?: { data?: unknown }) {
  const data = scope?.data
  if (input !== null || !data || typeof data !== 'object' ||
      !Object.hasOwn(data, 'bullets') || !('bullets' in data) || !Array.isArray(data.bullets) ||
      data.bullets.length > 24 || !data.bullets.every((item) => typeof item === 'string' && item.trim())) {
    throw new Error('Expected a saved summary')
  }
  return { bullets: data.bullets }
}

export const commands = { 'catchup.summary': summary }
