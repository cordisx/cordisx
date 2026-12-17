import type { ChannelEventRef, ChannelUserInput } from '@cordisx/channel-runtime'
import type { ChatExecutionSettings } from '../chat-execution-settings.js'
import type { ControlPlaneRuntimeIdV1 } from '../control-plane/contracts.js'
import type { CordisXChannelTaskStatus } from '../platform-contracts.js'
import { resolveChannelDispatchMode } from './channel-conversation-policy.js'
import { eventThread } from './channel-conversation-refs.js'
import type { ChannelConversationJob, ChannelConversationState } from './channel-conversation-store.js'
import type { ChannelCoordinatorCallbackRecord } from './channel-coordinator-records.js'
import type { ChannelMessageContext } from './channel-message-context.js'
import { ChannelTaskOrchestrator } from './channel-task-orchestrator.js'
import { resolveChannelTaskRole } from './channel-task-roles.js'

export function createConsumerCoordinatorOrchestrator(input: {
  readonly store: import('./channel-conversation-store.js').ChannelConversationStore
  readonly controlPlane: () => import('./channel-task-orchestrator.js').ChannelControlPlaneBridge | undefined
  readonly pump: () => void
  readonly feedback: { jobUpdated(id: string): void; completed(id: string): Promise<void> }
  readonly defaultCwd?: () => string | undefined
  readonly report?: (code: string) => void
}): ChannelTaskOrchestrator {
  return new ChannelTaskOrchestrator({
    store: input.store,
    controlPlane: input.controlPlane,
    onCallbackEnqueued: input.pump,
    onRecordFeedbackChange: id => {
      input.feedback.jobUpdated(id)
      void input.feedback.completed(id).catch(() => input.report?.('CHANNEL_FEEDBACK_COMPLETION_UNKNOWN'))
    },
    ...(input.defaultCwd ? { defaultCwd: input.defaultCwd } : {}),
    ...(input.report ? { report: input.report } : {}),
  })
}

export interface ChannelCoordinatorActiveTaskSummary {
  readonly taskId: string
  readonly title: string
  readonly runtime: ControlPlaneRuntimeIdV1
  readonly status: CordisXChannelTaskStatus
  readonly triggeredByName: string
  readonly triggeredByRole: string
  readonly executionTier: string
  readonly replyToMessageId?: string
  readonly summary?: string
}

export interface ChannelCoordinatorSenderContext {
  readonly userId: string
  readonly displayName?: string
  readonly resolvedRole: string
  readonly executionTier: string
  readonly approvalPolicy: string
  readonly allowedRuntimes?: readonly ControlPlaneRuntimeIdV1[]
  readonly allowedProjectIds?: readonly string[]
}

export interface ChannelCoordinatorTurnContext {
  readonly mode: 'coordinator'
  readonly sourceRecordId: string
  readonly currentSender?: ChannelCoordinatorSenderContext
  readonly activeTasks: readonly ChannelCoordinatorActiveTaskSummary[]
  readonly callback?: ChannelCoordinatorCallbackRecord
}

/** Format the Host-injected Coordinator framing, active tasks snapshot, and optional callback wakeup. */
export function formatCoordinatorPromptInstructions(coordinator: ChannelCoordinatorTurnContext): readonly string[] {
  const lines: string[] = [
    '[CordisX Channel Coordinator Mode]',
    'You are the lightweight, non-privileged (read-only) Channel Coordinator for this conversation.',
    'Core responsibilities:',
    '1. Triage quickly and keep turns short so multiple group members never block each other.',
    '2. Context sharing is OPEN and flexible within this group: freely share relevant group context and findings from prior or sibling tasks (you may read any group task via channel_task_read) when answering or briefing new tasks.',
    '3. Answer trivial conversational, status, or context questions directly. Delegate any substantive, long-running, coding, repository, tool-heavy, or privileged work via channel_task_create / channel_task_send so it runs in a first-class independent task session.',
    `4. Always pass sourceRecordId="${coordinator.sourceRecordId}" when calling channel_task_create, channel_task_send, or channel_task_cancel. The Host strictly enforces the triggering user's execution tier and approval policy on spawned tasks; never claim permissions not granted by the Host.`,
    '5. When a spawned task finishes, fails, or needs approval, the Host will automatically wake you with a Host-signed Coordinator Callback.',
    ...(coordinator.currentSender
      ? [
        `Current triggering sender (Host-verified): ${
          JSON.stringify(coordinator.currentSender)
        }. Respect this sender's execution tier and runtime/project restrictions; use channel_task_read for open group context or channel_task_create for a new task under this sender's role.`,
      ]
      : []),
    `Active/recent group tasks snapshot: ${JSON.stringify(coordinator.activeTasks)}`,
  ]
  if (coordinator.callback) {
    const cb = coordinator.callback
    lines.push(
      '[Host-Signed Coordinator Task Callback Wakeup]',
      'This turn was automatically triggered by the Host because a spawned independent task transitioned state. Full output/error/approval details are provided in the [Host Task Callback] message body below.',
      JSON.stringify({
        callbackId: cb.callbackId,
        taskId: cb.taskId,
        event: cb.kind,
        status: cb.status,
        sourceRecordId: cb.sourceRecordId,
        triggeredByName: cb.triggeredByName,
        triggeredByRole: cb.triggeredByRole,
        replyToMessageId: cb.replyToMessageId,
        ...(cb.outputExcerpt ? { hasOutputExcerpt: true } : {}),
        ...(cb.errorMessage ? { hasErrorMessage: true } : {}),
        ...(cb.approvalSummary ? { hasApprovalSummary: true } : {}),
      }),
      cb.replyToMessageId
        ? `Synthesize the outcome clearly and update the channel: when automatic forwarding (autoReply) is off (default), send via channel_send (or the configured Channel CLI) with target.replyTo="${cb.replyToMessageId}" and replyMode="reply"; when autoReply is on and you send manually, call channel_reply_mode with mode="none" first to avoid duplicate delivery. Inspect further with channel_task_read if needed.`
        : 'Synthesize the outcome clearly and update the channel: when automatic forwarding (autoReply) is off (default), send via channel_send (or the configured Channel CLI); when autoReply is on and you send manually, call channel_reply_mode with mode="none" first to avoid duplicate delivery. Inspect further with channel_task_read if needed.',
    )
  }
  return lines
}

/**
 * Prepare Coordinator-mode message, context, and non-privileged read-only creation overrides.
 * Returns inputs untouched when the conversation is in backwards-compatible 'direct' mode.
 */
export function prepareCoordinatorDispatch(input: {
  readonly state: ChannelConversationState
  readonly job: ChannelConversationJob
  readonly event: ChannelEventRef
  readonly message: ChannelUserInput
  readonly context: ChannelMessageContext
  readonly creationOverrides: ChatExecutionSettings | undefined
  readonly orchestrator: ChannelTaskOrchestrator
}): {
  readonly message: ChannelUserInput
  readonly context: ChannelMessageContext
  readonly creationOverrides: ChatExecutionSettings | undefined
} {
  const { state, job, event, orchestrator } = input
  const binding = job.bindingId ? state.bindings[job.bindingId] : undefined
  const callback = job.coordinatorCallbackId
    ? state.coordinatorCallbacks?.[job.coordinatorCallbackId]
    : undefined
  const isCoordinator = Boolean(
    callback
      || binding?.role === 'coordinator'
      || resolveChannelDispatchMode(state.policy, event) === 'coordinator',
  )
  if (!isCoordinator) {
    return {
      message: input.message,
      context: input.context,
      creationOverrides: input.creationOverrides,
    }
  }

  const originChannel = binding?.channel ?? eventThread(event)
  const activeTasks = orchestrator.activeTasksSnapshot(originChannel)
  const currentSender: ChannelCoordinatorSenderContext | undefined = !callback && event.actor?.userId
    ? (() => {
      const role = resolveChannelTaskRole(state.policy, event, input.context.sender.name)
      return {
        userId: role.userId,
        ...(role.displayName ? { displayName: role.displayName } : {}),
        resolvedRole: role.resolvedRole,
        executionTier: role.executionTier,
        approvalPolicy: role.approvalPolicy,
        ...(role.allowedRuntimes ? { allowedRuntimes: role.allowedRuntimes } : {}),
        ...(role.allowedProjectIds ? { allowedProjectIds: role.allowedProjectIds } : {}),
      }
    })()
    : undefined
  const coordinator: ChannelCoordinatorTurnContext = {
    mode: 'coordinator',
    sourceRecordId: callback?.sourceRecordId ?? job.recordId,
    ...(currentSender ? { currentSender } : {}),
    activeTasks,
    ...(callback ? { callback } : {}),
  }

  const message: ChannelUserInput = callback
    ? {
      ...input.message,
      content: [{
        type: 'text',
        text: `[Host Task Callback] Task ${callback.taskId} (${callback.kind} -> ${callback.status})`
          + (callback.outputExcerpt ? `\n\n${callback.outputExcerpt}` : '')
          + (callback.errorMessage ? `\n\nError: ${callback.errorMessage}` : '')
          + (callback.approvalSummary ? `\n\nApproval needed: ${callback.approvalSummary}` : ''),
      }],
    }
    : input.message

  // Coordinator session itself stays lightweight and non-privileged (read-only).
  const creationOverrides: ChatExecutionSettings | undefined = job.autoCreate
    ? {
      ...input.creationOverrides,
      execution: 'read-only',
      approval: 'on-request',
    }
    : input.creationOverrides

  return {
    message,
    context: {
      ...input.context,
      coordinator,
    },
    creationOverrides,
  }
}
