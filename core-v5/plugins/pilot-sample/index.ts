export const commands = {
  'pilot-sample.inspect': (input: unknown, scope?: { projectId: string; instance?: string }) => {
    if (input !== null) throw new Error('Expected null')
    return { projectId: scope?.projectId ?? null, instance: scope?.instance ?? null }
  },
}
