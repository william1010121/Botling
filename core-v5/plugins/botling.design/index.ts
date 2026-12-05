export const commands = {
  design: (input: unknown) => {
    if (input !== null) throw new Error('Expected no arguments')
    return { slash: 'design', about: 'Make a Claude Design and get its claude.ai link' }
  },
}
