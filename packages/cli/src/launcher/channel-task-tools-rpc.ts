import type { ControlPlaneReasoningEffortV1, ControlPlaneRuntimeIdV1 } from '../control-plane/contracts.js'
import type { CordisXChannelTaskStatus } from '../platform-contracts.js'
import type { ChannelConversationConsumer } from './channel-conversation-consumer.js'
import { resolveChannelDispatchMode } from './channel-conversation-policy.js'
import { sameConversation } from './channel-conversation-refs.js'
import { COORDINATOR_TASK_STATUSES } from './channel-coordinator-records.js'
import { text } from './channel-conversation-tool-values.js'
import type { ChannelCoordinatorCallerScope } from './channel-task-orchestrator.js'

export const CHANNEL_COORDINATOR_TASK_OPERATIONS = new Set([
  'task-create',
  'task-list',
  'task-status',
  'task-read',
  'task-send',
  'task-cancel',
])

function resolveCoordinatorScope(
  consumer: ChannelConversationConsumer,
  metadata: unknown,
): { readonly ok: true; readonly scope: ChannelCoordinatorCallerScope } | {
  readonly ok: false
  readonly response: { readonly status: 'rejected'; readonly code: string; readonly message: string }
} {
  const caller = consumer.agentAccess.caller(metadata)
  if (!caller) {
    return {
      ok: false,
      response: {
        status: 'rejected',
        code: 'CHANNEL_CONTEXT_UNAVAILABLE',
        message: 'channel_task_* tools require an active Host-verified Channel Coordinator turn',
      },
    }
  }
  const state = consumer.profileLogicalOwner().store.snapshot()
  const binding = Object.values(state.bindings).find(item =>
    item.state === 'active'
    && item.sessionId === caller.threadId
    && sameConversation(item.channel, caller.source)
  )
  const isCoordinator = binding?.role === 'coordinator'
    || resolveChannelDispatchMode(state.policy, caller.source) === 'coordinator'
  if (!binding || !isCoordinator) {
    return {
      ok: false,
      response: {
        status: 'rejected',
        code: 'COORDINATOR_MODE_REQUIRED',
        message: 'channel_task_* tools are only available to active Channel Coordinator sessions',
      },
    }
  }

  // Locate the current turn's Host-verified input recordId (if any) as default sourceRecordId.
  const activeJob = Object.values(state.jobs).find(job =>
    job.sessionId === caller.threadId
    && ['dispatching', 'running'].includes(job.state)
    && (!caller.turnId || job.turnId === caller.turnId)
  )
  const matchedInput = activeJob?.recordId
    ?? Object.values(state.inputs).find(record =>
      sameConversation(binding.channel, record.input.source.event)
      && record.input.source.event.messageId !== undefined
      && record.input.source.event.messageId === caller.source.messageId
      && record.input.source.event.actor?.userId === caller.source.actor?.userId
    )?.recordId

  return {
    ok: true,
    scope: {
      coordinatorSessionId: caller.threadId,
      bindingId: binding.id,
      originChannel: binding.channel,
      ...(matchedInput ? { currentRecordId: matchedInput } : {}),
    },
  }
}

class InvalidCoordinatorToolFieldError extends Error {
  constructor(message: string) {
    super(message)
  }
}

function rejectUnknownFields(input: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(input).find(key => !allowed.includes(key))
  if (unknown !== undefined) {
    throw new InvalidCoordinatorToolFieldError(`Unknown field "${unknown}"`)
  }
}

function requiredText(input: Record<string, unknown>, field: string, max = 512): string {
  try {
    return text(input[field], max)
  } catch {
    throw new InvalidCoordinatorToolFieldError(`Invalid or missing field "${field}"`)
  }
}

function optionalText(input: Record<string, unknown>, field: string, max = 512): string | undefined {
  if (input[field] === undefined) return undefined
  return requiredText(input, field, max)
}

export async function handleChannelCoordinatorTaskTool(
  consumer: ChannelConversationConsumer | undefined,
  operation: string,
  input: Record<string, unknown>,
  metadata: unknown,
): Promise<unknown> {
  if (!consumer) {
    return { status: 'unavailable', code: 'CHANNEL_CONSUMER_UNAVAILABLE' }
  }
  const resolved = resolveCoordinatorScope(consumer, metadata)
  if (!resolved.ok) return resolved.response
  const scope = resolved.scope

  try {
    switch (operation) {
      case 'task-create': {
        rejectUnknownFields(input, [
          'operationId',
          'sourceRecordId',
          'title',
          'prompt',
          'runtime',
          'providerId',
          'model',
          'cwd',
          'effort',
          'projectId',
        ])
        const sourceRecordId = optionalText(input, 'sourceRecordId', 256)
        const runtime = optionalText(input, 'runtime', 64) as ControlPlaneRuntimeIdV1 | undefined
        const providerId = optionalText(input, 'providerId', 128)
        const model = optionalText(input, 'model', 256)
        const cwd = optionalText(input, 'cwd', 1024)
        const effort = optionalText(input, 'effort', 32) as ControlPlaneReasoningEffortV1 | undefined
        const projectId = optionalText(input, 'projectId', 256)
        return await consumer.coordinatorTasks.createTask(scope, {
          operationId: requiredText(input, 'operationId', 256),
          ...(sourceRecordId ? { sourceRecordId } : {}),
          title: requiredText(input, 'title', 200),
          prompt: requiredText(input, 'prompt', 32_000),
          ...(runtime ? { runtime } : {}),
          ...(providerId ? { providerId } : {}),
          ...(model ? { model } : {}),
          ...(cwd ? { cwd } : {}),
          ...(effort ? { effort } : {}),
          ...(projectId ? { projectId } : {}),
        })
      }
      case 'task-list': {
        rejectUnknownFields(input, ['status', 'limit'])
        const status = optionalText(input, 'status', 32) as CordisXChannelTaskStatus | undefined
        if (status !== undefined && !COORDINATOR_TASK_STATUSES.includes(status)) {
          throw new InvalidCoordinatorToolFieldError('Invalid field "status"')
        }
        const limit = input.limit === undefined ? undefined : Number(input.limit)
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
          throw new InvalidCoordinatorToolFieldError('Invalid field "limit"')
        }
        return consumer.coordinatorTasks.listTasks(scope, {
          ...(status ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
      }
      case 'task-status': {
        rejectUnknownFields(input, ['taskId'])
        return await consumer.coordinatorTasks.getTaskStatus(scope, requiredText(input, 'taskId', 256))
      }
      case 'task-read': {
        rejectUnknownFields(input, ['taskId', 'tailTurns'])
        const tailTurns = input.tailTurns === undefined ? undefined : Number(input.tailTurns)
        if (tailTurns !== undefined && (!Number.isInteger(tailTurns) || tailTurns < 1 || tailTurns > 20)) {
          throw new InvalidCoordinatorToolFieldError('Invalid field "tailTurns"')
        }
        return await consumer.coordinatorTasks.readTask(scope, requiredText(input, 'taskId', 256), tailTurns)
      }
      case 'task-send': {
        rejectUnknownFields(input, ['operationId', 'taskId', 'sourceRecordId', 'message', 'mode'])
        const mode = optionalText(input, 'mode', 16)
        if (mode !== undefined && mode !== 'send' && mode !== 'steer') {
          throw new InvalidCoordinatorToolFieldError('Invalid field "mode"')
        }
        const sourceRecordId = optionalText(input, 'sourceRecordId', 256)
        return await consumer.coordinatorTasks.sendToTask(scope, {
          operationId: requiredText(input, 'operationId', 256),
          taskId: requiredText(input, 'taskId', 256),
          ...(sourceRecordId ? { sourceRecordId } : {}),
          message: requiredText(input, 'message', 32_000),
          ...(mode ? { mode } : {}),
        })
      }
      case 'task-cancel': {
        rejectUnknownFields(input, ['operationId', 'taskId', 'sourceRecordId'])
        const operationId = optionalText(input, 'operationId', 256)
        const sourceRecordId = optionalText(input, 'sourceRecordId', 256)
        return await consumer.coordinatorTasks.cancelTask(scope, {
          ...(operationId ? { operationId } : {}),
          taskId: requiredText(input, 'taskId', 256),
          ...(sourceRecordId ? { sourceRecordId } : {}),
        })
      }
      default:
        throw new InvalidCoordinatorToolFieldError(`Unsupported operation "${operation}"`)
    }
  } catch (error) {
    if (error instanceof InvalidCoordinatorToolFieldError) {
      return { status: 'rejected', code: 'INVALID_REQUEST', message: error.message }
    }
    throw error
  }
}
