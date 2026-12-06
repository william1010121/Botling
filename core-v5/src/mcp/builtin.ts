import { z } from 'zod'
import { identifier, pilotWorkerInput } from '../http/input.ts'
import type { WorkerManager } from '../workers/manager.ts'
import { defineTool } from './tools.ts'

type WorkerHost = Readonly<Pick<WorkerManager,
  'dispatch' | 'checkpoint' | 'sendMessage' | 'cancel' | 'notifyOwner' | 'list'>>

const workerRef = z.strictObject({ workerId: identifier })
const note = z.string().min(1).max(8_192)

export function builtinTools(workers: WorkerHost) {
  return new Map([
    ['app_handoff', defineTool('Queue a worker for the current project', ['coordinator'], pilotWorkerInput,
      ({ requestId, task, engine, model, effort }, { projectId }) => {
        const result = workers.dispatch(projectId, requestId, task, engine, { model, effort })
        if (!result) throw new Error('Worker request conflicts')
        return { id: result.worker.id, engine: result.worker.engine, status: result.worker.status }
      })],
    ['app_send_message', defineTool('Send a message for a queued worker or its next turn', ['coordinator'],
      workerRef.extend({ text: note }), ({ workerId, text }, { projectId }) => {
        if (!workers.sendMessage(projectId, workerId, text)) throw new Error('Worker inbox unavailable')
        return { workerId, queued: true }
      })],
    ['app_cancel_task', defineTool('Request cancellation of an individual worker', ['coordinator'], workerRef,
      ({ workerId }, { projectId }) => {
        if (!workers.cancel(projectId, workerId)) throw new Error('Worker unavailable')
        return { workerId, cancellationRequested: true }
      })],
    ['app_workers_list', defineTool('List active and recent workers for this project', ['coordinator'],
      z.strictObject({}), (_input, { projectId }) => ({ workers: workers.list(projectId) }))],
    ['app_notify_owner', defineTool('Send a report or question to the project coordinator', ['worker'],
      z.strictObject({ kind: z.enum(['report', 'question']), message: note,
        files: z.array(z.string().min(1).max(4096)).max(8).optional() }),
      ({ kind, message, files }, { projectId, workerId }) => {
        if (!workerId || !workers.notifyOwner(projectId, workerId, kind, message, files)) {
          throw new Error('Worker unavailable')
        }
        return { sent: true }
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
