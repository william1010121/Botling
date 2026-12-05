import { noteTree } from './note-cells.ts'

function outline(input: unknown) {
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 ||
      !Object.hasOwn(input, 'markdown') || !('markdown' in input) ||
      typeof input.markdown !== 'string' || input.markdown.length > 8_192) {
    throw new Error('Expected bounded Markdown')
  }
  const markdown = input.markdown.replace(/\r\n?/g, '\n')
  return noteTree(markdown).items
}

export const commands = { 'note.outline': outline }
export const tools = {
  'note.outline': {
    description: 'Read the cells and routes in supplied Botling Note Markdown.',
    roles: ['coordinator', 'worker'],
    inputSchema: { type: 'object', required: ['markdown'], additionalProperties: false,
      properties: { markdown: { type: 'string', maxLength: 8_192 } } },
    invoke: outline,
  },
}
