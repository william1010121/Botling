import rules from './rules.json'

export const commands = {
  'orchestration.rules': (input: unknown) => {
    if (input !== null) throw new Error('Expected no arguments')
    return rules
  },
}
