import { short } from './pin-label.ts'

function pin(input: unknown, scope?: { data?: unknown }) {
  const data = scope?.data
  if (input !== null || !data || typeof data !== 'object' ||
      !Object.hasOwn(data, 'text') || !('text' in data) || typeof data.text !== 'string' || !data.text.trim()) {
    throw new Error('Expected a saved pin')
  }
  return { label: short(data.text), text: data.text }
}

export const commands = { 'board.pin': pin }
