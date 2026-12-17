import type { ChannelEventRef, ChannelThreadRef } from '@cordisx/channel-runtime'
import type { ControlPlaneRuntimeIdV1 } from '../control-plane/contracts.js'
import type {
  ChannelConversationPolicy,
  ChannelPolicyScope,
  ChannelRoleExecutionPolicy,
  ChannelTaskApprovalPolicy,
  ChannelTaskExecutionTier,
} from './channel-conversation-policy.js'
import { sameConversation } from './channel-conversation-refs.js'
import type { ChannelConversationState } from './channel-conversation-store.js'
import type { ChannelCoordinatorTaskRecord } from './channel-coordinator-records.js'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelMemoryAdministrator } from './channel-memory-recall.js'

const SCOPES = ['adapterId', 'accountId', 'tenantId', 'conversationId'] as const

export const EXECUTION_TIER_RANK: Readonly<Record<ChannelTaskExecutionTier, number>> = Object.freeze({
  'read-only': 0,
  'workspace-write': 1,
  'full-access': 2,
})

export interface ChannelResolvedTaskRole {
  readonly userId: string
  readonly displayName?: string
  readonly resolvedRole: string
  readonly isAdmin: boolean
  readonly executionTier: ChannelTaskExecutionTier
  readonly approvalPolicy: ChannelTaskApprovalPolicy
  readonly allowedRuntimes?: readonly ControlPlaneRuntimeIdV1[]
  readonly allowedProjectIds?: readonly string[]
}

export type ChannelTaskSenderResolution =
  | {
    readonly ok: true
    readonly sourceRecordId: string
    readonly event: ChannelEventRef
    readonly role: ChannelResolvedTaskRole
  }
  | {
    readonly ok: false
    readonly code:
      | 'SOURCE_RECORD_NOT_FOUND'
      | 'SOURCE_CHANNEL_MISMATCH'
      | 'SENDER_IDENTITY_UNAVAILABLE'
      | 'CHANNEL_DISPATCH_DENIED'
    readonly message: string
  }

function scopeMatches(scope: ChannelPolicyScope, event: ChannelEventRef): boolean {
  return SCOPES.every(key => scope[key] === undefined || scope[key] === event[key])
}

function userInGroup(
  policy: ChannelConversationPolicy,
  groupId: string,
  event: ChannelEventRef,
): boolean {
  const userId = event.actor?.userId
  if (!userId) return false
  return policy.groups.some(group =>
    group.id === groupId
    && group.members.some(member => member.userId === userId && scopeMatches(member, event))
  )
}

function matchExplicitRolePolicy(
  policy: ChannelConversationPolicy,
  event: ChannelEventRef,
): ChannelRoleExecutionPolicy | undefined {
  const policies = policy.coordinator?.rolePolicies
  if (!policies?.length) return undefined
  const userId = event.actor?.userId
  if (!userId) return undefined

  // 1. Direct userId match wins
  const directUser = policies.find(item => item.userIds?.includes(userId))
  if (directUser) return directUser

  // 2. Group membership match
  const groupMatch = policies.find(item => item.userGroupIds?.some(groupId => userInGroup(policy, groupId, event)))
  if (groupMatch) return groupMatch

  // 3. Explicit default role policy
  return policies.find(item => item.default === true)
}

/**
 * Resolve execution tier and approval policy from Host-verified ChannelEventRef + policy.
 * Never trusts agent-supplied role/userId/displayName arguments.
 */
export function resolveChannelTaskRole(
  policy: ChannelConversationPolicy,
  event: ChannelEventRef,
  displayName?: string,
): ChannelResolvedTaskRole {
  const userId = event.actor?.userId ?? ''
  const isAdmin = channelMemoryAdministrator(policy, event)
  const matched = matchExplicitRolePolicy(policy, event)
  if (matched) {
    return {
      userId,
      ...(displayName ? { displayName } : {}),
      resolvedRole: matched.roleName,
      isAdmin,
      executionTier: matched.executionTier,
      approvalPolicy: matched.approvalPolicy,
      ...(matched.allowedRuntimes ? { allowedRuntimes: matched.allowedRuntimes } : {}),
      ...(matched.allowedProjectIds ? { allowedProjectIds: matched.allowedProjectIds } : {}),
    }
  }
  if (isAdmin) {
    return {
      userId,
      ...(displayName ? { displayName } : {}),
      resolvedRole: 'admin',
      isAdmin: true,
      executionTier: 'workspace-write',
      approvalPolicy: 'on-request',
    }
  }
  return {
    userId,
    ...(displayName ? { displayName } : {}),
    resolvedRole: 'member',
    isAdmin: false,
    executionTier: 'read-only',
    approvalPolicy: 'on-request',
  }
}

/**
 * Resolve triggering sender strictly from Host-persisted state.inputs[sourceRecordId].
 * Verifies same-channel origin and dispatch allowlist.
 */
export function resolveChannelTaskSender(
  state: ChannelConversationState,
  sourceRecordId: string,
  originChannel?: ChannelThreadRef,
): ChannelTaskSenderResolution {
  const record = state.inputs[sourceRecordId]
  if (!record) {
    return {
      ok: false,
      code: 'SOURCE_RECORD_NOT_FOUND',
      message: `No Host-verified channel input found for sourceRecordId "${sourceRecordId}"`,
    }
  }
  const event = record.input.source.event
  if (originChannel && !sameConversation(originChannel, event)) {
    return {
      ok: false,
      code: 'SOURCE_CHANNEL_MISMATCH',
      message: 'sourceRecordId does not belong to the active coordinator channel',
    }
  }
  if (
    !event.actor?.userId
    || event.actor.adapterId !== event.adapterId
    || event.actor.accountId !== event.accountId
    || event.actor.tenantId !== event.tenantId
  ) {
    return {
      ok: false,
      code: 'SENDER_IDENTITY_UNAVAILABLE',
      message: 'Triggering channel message lacks a verified sender identity',
    }
  }
  if (!state.policy.enabled || !channelDispatchAllowed(state, event)) {
    return {
      ok: false,
      code: 'CHANNEL_DISPATCH_DENIED',
      message: 'Triggering sender is not permitted to dispatch tasks in this channel',
    }
  }
  const role = resolveChannelTaskRole(state.policy, event, record.addressing?.senderName)
  return { ok: true, sourceRecordId, event, role }
}

/**
 * Enforce send/steer execution boundary:
 * Only the original triggeredBy user, a Host-verified admin, or a sender whose resolved
 * executionTier >= the task's executionTier may send/steer instructions into an existing task.
 * Lower-privileged senders CANNOT piggyback on a higher-privileged task.
 */
export function canSendToChannelCoordinatorTask(
  sender: ChannelResolvedTaskRole,
  task: Pick<ChannelCoordinatorTaskRecord, 'triggeredBy'>,
): { readonly allowed: true } | {
  readonly allowed: false
  readonly code: 'TASK_EXECUTION_BOUNDARY_DENIED'
  readonly message: string
} {
  if (sender.userId === task.triggeredBy.userId) return { allowed: true }
  if (sender.isAdmin) return { allowed: true }
  if (EXECUTION_TIER_RANK[sender.executionTier] >= EXECUTION_TIER_RANK[task.triggeredBy.executionTier]) {
    return { allowed: true }
  }
  return {
    allowed: false,
    code: 'TASK_EXECUTION_BOUNDARY_DENIED',
    message:
      `Sender role "${sender.resolvedRole}" (${sender.executionTier}) cannot send or steer into a task running with higher privilege "${task.triggeredBy.resolvedRole}" (${task.triggeredBy.executionTier}). To share findings, read the task with channel_task_read; to perform work for this sender, spawn a new task with channel_task_create using the current sender's sourceRecordId.`,
  }
}

export function validateChannelTaskRuntimeAndProject(
  role: ChannelResolvedTaskRole,
  runtimeId: ControlPlaneRuntimeIdV1,
  projectId?: string,
): { readonly allowed: true } | {
  readonly allowed: false
  readonly code: 'TASK_RUNTIME_DENIED' | 'TASK_PROJECT_DENIED'
  readonly message: string
} {
  if (role.allowedRuntimes && role.allowedRuntimes.length > 0 && !role.allowedRuntimes.includes(runtimeId)) {
    return {
      allowed: false,
      code: 'TASK_RUNTIME_DENIED',
      message: `Role "${role.resolvedRole}" is not allowed to use runtime "${runtimeId}". Allowed runtimes: ${
        role.allowedRuntimes.join(', ')
      }.`,
    }
  }
  if (
    projectId
    && role.allowedProjectIds
    && role.allowedProjectIds.length > 0
    && !role.allowedProjectIds.includes(projectId)
  ) {
    return {
      allowed: false,
      code: 'TASK_PROJECT_DENIED',
      message: `Role "${role.resolvedRole}" is not allowed to use project "${projectId}". Allowed projects: ${
        role.allowedProjectIds.join(', ')
      }.`,
    }
  }
  return { allowed: true }
}
