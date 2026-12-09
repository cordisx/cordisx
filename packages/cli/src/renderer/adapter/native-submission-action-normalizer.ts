import type { NativeSubmissionIntent, NormalizedNativeSubmissionAction } from '../native-provider-submission-policy.js'

export interface NativeSubmissionOperationIdentity {
  readonly operationId: string
  readonly operationGeneration: number
}

/** Flattened values available at the audited build-8109 gXr pre-effect point. */
export interface NativeSubmissionOrchestratorDescriptor {
  readonly target: unknown
  readonly thread: unknown
  readonly response: unknown
  readonly followUp: unknown
  readonly followUpThread: unknown
  readonly defaultAction: unknown
  readonly explicitAction: unknown
  readonly edit: unknown
  readonly promptOverride: unknown
  readonly queueText?: unknown
  readonly queueMetadata?: unknown
  readonly continuationAvailable?: boolean
  readonly questionReply?: boolean
  readonly resumeInterrupted?: boolean
  readonly resumeTurnId?: string
  readonly editTurnId?: string
}

function explicitIntent(action: unknown): NativeSubmissionIntent | undefined {
  if (action === undefined) return undefined
  if (action === 'queue') return 'queue'
  if (action === 'steer') return 'steer'
  return 'unknown-submission'
}

function absent(value: unknown): boolean {
  return value === undefined || value === null || value === false
}

function normalizedIntent(descriptor: NativeSubmissionOrchestratorDescriptor): NativeSubmissionIntent {
  if (descriptor.editTurnId !== undefined) {
    return descriptor.target === 'local' && descriptor.response === false && descriptor.promptOverride === false
        && absent(descriptor.edit) && typeof descriptor.thread === 'string' && descriptor.thread !== ''
        && descriptor.followUpThread === descriptor.thread && descriptor.followUp === 'local'
        && typeof descriptor.editTurnId === 'string' && descriptor.editTurnId.length > 0
        && descriptor.editTurnId.length <= 512 && !/[\0\r\n]/u.test(descriptor.editTurnId)
      ? 'edit-retry'
      : 'unknown-submission'
  }
  if (descriptor.resumeInterrupted === true) {
    return descriptor.target === 'local' && descriptor.response === false && descriptor.promptOverride === false
        && absent(descriptor.edit) && descriptor.explicitAction === undefined
        && typeof descriptor.thread === 'string' && descriptor.thread !== ''
        && descriptor.followUp === 'local' && descriptor.followUpThread === descriptor.thread
        && typeof descriptor.resumeTurnId === 'string' && descriptor.resumeTurnId.length > 0
        && descriptor.resumeTurnId.length <= 512 && !/[\0\r\n]/u.test(descriptor.resumeTurnId)
      ? 'resume-interrupted'
      : 'unknown-submission'
  }
  if (typeof descriptor.edit === 'number') return 'edit-retry'
  if (descriptor.edit !== null && descriptor.edit !== undefined) return 'unknown-submission'

  const explicit = explicitIntent(descriptor.explicitAction)
  if (explicit !== undefined) return explicit
  if (descriptor.response === true) return explicitIntent(descriptor.defaultAction) ?? 'unknown-submission'
  if (descriptor.response !== false || descriptor.promptOverride !== false) return 'unknown-submission'

  if (descriptor.target === 'worktree') {
    return absent(descriptor.thread) && absent(descriptor.followUp) && absent(descriptor.followUpThread)
      ? 'ordinary-send'
      : 'unknown-submission'
  }
  if (descriptor.target !== 'local') return 'unknown-submission'

  if (absent(descriptor.followUp)) {
    return absent(descriptor.thread) && absent(descriptor.followUpThread) ? 'ordinary-send' : 'unknown-submission'
  }
  return descriptor.followUp === 'local'
      && typeof descriptor.thread === 'string'
      && descriptor.thread !== ''
      && descriptor.followUpThread === descriptor.thread
    ? 'ordinary-send'
    : 'unknown-submission'
}

/**
 * Normalizes the pre-effect submit-orchestrator state audited in Desktop
 * 26.901.51231. The idle path intentionally ignores the UI default follow-up
 * action because build 8109 uses it only when a response is active.
 */
export function normalizeNativeSubmissionAction(
  identity: NativeSubmissionOperationIdentity,
  descriptor: NativeSubmissionOrchestratorDescriptor,
): NormalizedNativeSubmissionAction {
  const threadId = typeof descriptor.thread === 'string' && descriptor.thread !== ''
    ? descriptor.thread
    : typeof descriptor.followUpThread === 'string' && descriptor.followUpThread !== ''
    ? descriptor.followUpThread
    : undefined
  return {
    ...identity,
    ...(descriptor.editTurnId === undefined ? {} : { editTurnId: descriptor.editTurnId }),
    intent: normalizedIntent(descriptor),
    ...(descriptor.resumeInterrupted === true && descriptor.resumeTurnId !== undefined
      ? { resumeTurnId: descriptor.resumeTurnId }
      : {}),
    ...(descriptor.continuationAvailable === undefined ? {} : {
      continuationAvailable: descriptor.continuationAvailable === true,
    }),
    ...(threadId === undefined ? {} : { threadId }),
  }
}
