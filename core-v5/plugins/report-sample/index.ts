import { render } from './render.ts'

export const commands = { 'report.render': render }
export const tools = {
  'report.render': {
    description: 'Prepare a report preview from a title',
    roles: ['coordinator'],
    inputSchema: {
      type: 'object',
      required: ['title'],
      additionalProperties: false,
      properties: { title: { type: 'string', minLength: 1, maxLength: 120 } },
    },
    invoke: render,
  },
}
