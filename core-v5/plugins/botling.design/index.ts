export const commands = {
  design: (input: unknown, scope?: { requestId?: string }) => {
    if (input !== null && !(scope?.requestId && typeof input === 'string')) throw new Error('Unexpected arguments')
    return { slash: 'design', about: 'Make a Claude Design and get its claude.ai link', ...(input && { input }) }
  },
}
