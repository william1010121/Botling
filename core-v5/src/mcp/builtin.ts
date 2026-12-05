import { z } from 'zod'
import { identifier, workerInput } from '../http/input.ts'
import type { WorkerManager } from '../workers/manager.ts'
import { defineTool } from './tools.ts'

type WorkerHost = Readonly<Pick<WorkerManager, 'dispatch' | 'checkpoint'>>

export function builtinTools(workers: WorkerHost) {
  return new Map([
    ['app_handoff', defineTool('Queue a worker for the current project', ['coordinator'], workerInput,
      ({ requestId, task, engine }, { projectId }) => {
        const result = workers.dispatch(projectId, requestId, task, engine)
        if (!result) throw new Error('Worker request conflicts')
        return { id: result.worker.id, engine: result.worker.engine, status: result.worker.status }
      })],
    ['app_task_checkpoint', defineTool('Save progress for the current worker', ['worker'],
      z.strictObject({ requestId: identifier, text: z.string().min(1).max(8_192) }),
      ({ requestId, text }, { projectId, workerId }) => {
        if (!workerId || !workers.checkpoint(projectId, workerId, requestId, text)) {
          throw new Error('Worker checkpoint unavailable')
        }
        return { saved: true }
      })],
  ])
}
