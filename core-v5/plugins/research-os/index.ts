export const tools = {
  'research.observe': {
    description: 'Record a progress observation against the current workstream version and attached evidence.',
    roles: ['worker'],
    inputSchema: {
      type: 'object', additionalProperties: false,
      required: ['requestId', 'expectedVersion', 'input'],
      properties: {
        requestId: { type: 'string' }, expectedVersion: { type: 'integer', minimum: 1 },
        input: { type: 'object', additionalProperties: false,
          required: ['runId', 'cohort', 'metric', 'sourceSeq', 'observedAt', 'done', 'total', 'evidence'],
          properties: {
            runId: { type: 'string' }, cohort: { type: 'string' }, metric: { type: 'string' },
            sourceSeq: { type: 'integer' }, observedAt: { type: 'integer' },
            done: { type: 'integer' }, total: { type: 'integer' },
            evidence: { type: 'object', additionalProperties: false, required: ['surfaceId', 'entityId'],
              properties: { surfaceId: { type: 'string' }, entityId: { type: 'string' }, version: { type: 'integer' } } },
          },
        },
      },
    },
    invoke: (input: unknown) => ({ hostEffects: [input] }),
  },
}
