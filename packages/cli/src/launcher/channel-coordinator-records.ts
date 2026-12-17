import type { ChannelThreadRef } from '@cordisx/channel-runtime'
import {
  CONTROL_PLANE_APPROVAL_POLICIES,
  CONTROL_PLANE_EXECUTION_TIERS,
  CONTROL_PLANE_RUNTIMES,
  type ControlPlaneRuntimeIdV1,
} from '../control-plane/contracts.js'
import type { CordisXChannelTaskStatus } from '../platform-contracts.js'
import type { ChannelTaskApprovalPolicy, ChannelTaskExecutionTier } from './channel-conversation-policy.js'
import type { ChannelConversationState } from './channel-conversation-store.js'

export const COORDINATOR_TASK_STATUSES: readonly CordisXChannelTaskStatus[] = [
  'creating',
  'running',
  'awaiting-approval',
  'completed',
  'failed',
  'cancelled',
]

export const ACTIVE_COORDINATOR_TASK_STATUSES = new Set<CordisXChannelTaskStatus>([
  'creating',
  'running',
  'awaiting-approval',
])

export interface ChannelCoordinatorTaskTrigger {
  readonly userId: string
  readonly displayName?: string
  readonly resolvedRole: string
  readonly executionTier: ChannelTaskExecutionTier
  readonly approvalPolicy: ChannelTaskApprovalPolicy
}

export interface ChannelCoordinatorTaskSessionRef {
  readonly providerId: string
  readonly remoteSessionId: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly modelId: string
  readonly cwd: string
}

export interface ChannelCoordinatorTaskRecord {
  readonly taskId: string
  readonly operationId: string
  readonly coordinatorSessionId: string
  readonly bindingId: string
  readonly originChannel: ChannelThreadRef
  readonly sourceRecordId: string
  readonly replyToMessageId?: string
  readonly triggeredBy: ChannelCoordinatorTaskTrigger
  readonly sessionRef: ChannelCoordinatorTaskSessionRef
  title: string
  status: CordisXChannelTaskStatus
  summary?: string
  lastTurnId?: string
  directReply?: boolean
  readonly createdAt: string
  updatedAt: string
  completedAt?: string
  archived?: boolean
}

export type ChannelCoordinatorCallbackKind =
  | 'turn.completed'
  | 'turn.failed'
  | 'turn.interrupted'
  | 'approval.required'

export interface ChannelCoordinatorCallbackRecord {
  readonly callbackId: string
  readonly taskId: string
  readonly coordinatorSessionId: string
  readonly bindingId: string
  readonly sourceRecordId: string
  readonly kind: ChannelCoordinatorCallbackKind
  readonly turnId?: string
  readonly status: CordisXChannelTaskStatus
  readonly triggeredByName?: string
  readonly triggeredByRole: string
  readonly replyToMessageId?: string
  readonly outputExcerpt?: string
  readonly errorMessage?: string
  readonly approvalSummary?: string
  readonly createdAt: string
  state: 'pending' | 'dispatched' | 'completed'
  dispatchedJobId?: string
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validThreadRef(value: unknown): value is ChannelThreadRef {
  const row = asObject(value)
  return Boolean(
    row
      && nonEmptyString(row.adapterId)
      && nonEmptyString(row.accountId)
      && nonEmptyString(row.tenantId)
      && nonEmptyString(row.conversationId)
      && (row.kind === 'direct' || row.kind === 'group'),
  )
}

export function parseChannelCoordinatorTasks(
  raw: unknown,
): Record<string, ChannelCoordinatorTaskRecord> {
  const map = asObject(raw)
  if (!map) throw new Error('INVALID_CONVERSATION_STORE')
  const parsed: Record<string, ChannelCoordinatorTaskRecord> = {}
  for (const [key, value] of Object.entries(map)) {
    const row = asObject(value)
    const triggeredBy = asObject(row?.triggeredBy)
    const sessionRef = asObject(row?.sessionRef)
    if (
      !row
      || row.taskId !== key
      || !nonEmptyString(row.taskId)
      || !nonEmptyString(row.operationId)
      || !nonEmptyString(row.coordinatorSessionId)
      || !nonEmptyString(row.bindingId)
      || !validThreadRef(row.originChannel)
      || !nonEmptyString(row.sourceRecordId)
      || (row.replyToMessageId !== undefined && typeof row.replyToMessageId !== 'string')
      || !triggeredBy
      || !nonEmptyString(triggeredBy.userId)
      || (triggeredBy.displayName !== undefined && typeof triggeredBy.displayName !== 'string')
      || !nonEmptyString(triggeredBy.resolvedRole)
      || !(CONTROL_PLANE_EXECUTION_TIERS as readonly unknown[]).includes(triggeredBy.executionTier)
      || !(CONTROL_PLANE_APPROVAL_POLICIES as readonly unknown[]).includes(triggeredBy.approvalPolicy)
      || !sessionRef
      || !nonEmptyString(sessionRef.providerId)
      || !nonEmptyString(sessionRef.remoteSessionId)
      || !(CONTROL_PLANE_RUNTIMES as readonly unknown[]).includes(sessionRef.runtimeId)
      || !nonEmptyString(sessionRef.modelId)
      || !nonEmptyString(sessionRef.cwd)
      || !nonEmptyString(row.title)
      || !(COORDINATOR_TASK_STATUSES as readonly unknown[]).includes(row.status)
      || (row.summary !== undefined && typeof row.summary !== 'string')
      || (row.lastTurnId !== undefined && typeof row.lastTurnId !== 'string')
      || (row.directReply !== undefined && typeof row.directReply !== 'boolean')
      || !nonEmptyString(row.createdAt)
      || !nonEmptyString(row.updatedAt)
      || (row.completedAt !== undefined && typeof row.completedAt !== 'string')
      || (row.archived !== undefined && typeof row.archived !== 'boolean')
    ) {
      throw new Error('INVALID_CONVERSATION_STORE')
    }
    parsed[key] = row as unknown as ChannelCoordinatorTaskRecord
  }
  return parsed
}

export function parseChannelCoordinatorCallbacks(
  raw: unknown,
): Record<string, ChannelCoordinatorCallbackRecord> {
  const map = asObject(raw)
  if (!map) throw new Error('INVALID_CONVERSATION_STORE')
  const parsed: Record<string, ChannelCoordinatorCallbackRecord> = {}
  const validKinds = ['turn.completed', 'turn.failed', 'turn.interrupted', 'approval.required']
  const validStates = ['pending', 'dispatched', 'completed']
  for (const [key, value] of Object.entries(map)) {
    const row = asObject(value)
    if (
      !row
      || row.callbackId !== key
      || !nonEmptyString(row.callbackId)
      || !nonEmptyString(row.taskId)
      || !nonEmptyString(row.coordinatorSessionId)
      || !nonEmptyString(row.bindingId)
      || !nonEmptyString(row.sourceRecordId)
      || !validKinds.includes(String(row.kind))
      || !(COORDINATOR_TASK_STATUSES as readonly unknown[]).includes(row.status)
      || !nonEmptyString(row.triggeredByRole)
      || !nonEmptyString(row.createdAt)
      || !validStates.includes(String(row.state))
    ) {
      throw new Error('INVALID_CONVERSATION_STORE')
    }
    parsed[key] = row as unknown as ChannelCoordinatorCallbackRecord
  }
  return parsed
}

/** True when any spawned coordinator task for this sourceRecordId is still active (keeps OnIt reaction alive). */
export function channelCoordinatorTasksActiveForRecord(
  state: ChannelConversationState,
  recordId: string,
): boolean {
  return Object.values(state.coordinatorTasks ?? {}).some(task =>
    task.sourceRecordId === recordId && !task.archived && ACTIVE_COORDINATOR_TASK_STATUSES.has(task.status)
  )
}
