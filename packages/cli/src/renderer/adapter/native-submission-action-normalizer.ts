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
  readonly editLastUserTurn?: boolean
  readonly editTurnId?: string
}

// Only structural categories may reach the retained send journal.
export const nativeSubmitIssues = [
  'queue-edit',
  'invalid-edit-state',
  'unknown-explicit-action',
  'unknown-running-action',
  'unknown-response-state',
  'prompt-override',
  'worktree-target-conflict',
  'unsupported-target',
  'followup-target-missing',
  'thread-identity-mismatch',
] as const
export type NativeSubmitIssue = typeof nativeSubmitIssues[number]

function absent(value: unknown): boolean {
  return value === undefined || value === null || value === false
}

function classify(descriptor: NativeSubmissionOrchestratorDescriptor): NativeSubmissionIntent | NativeSubmitIssue {
  if (descriptor.editTurnId !== undefined || descriptor.editLastUserTurn === true) {
    const validTurnId = descriptor.editTurnId === undefined
      || (typeof descriptor.editTurnId === 'string' && descriptor.editTurnId.length > 0
        && descriptor.editTurnId.length <= 512 && !/[\0\r\n]/u.test(descriptor.editTurnId))
    return descriptor.target === 'local' && descriptor.response === false && descriptor.promptOverride === false
        && absent(descriptor.edit) && typeof descriptor.thread === 'string' && descriptor.thread !== ''
        && descriptor.followUpThread === descriptor.thread && descriptor.followUp === 'local'
        && validTurnId
      ? 'edit-retry'
      : 'invalid-edit-state'
  }
  if (descriptor.resumeInterrupted === true) {
    return descriptor.target === 'local' && descriptor.response === false && descriptor.promptOverride === false
        && absent(descriptor.edit) && descriptor.explicitAction === undefined
        && typeof descriptor.thread === 'string' && descriptor.thread !== ''
        && descriptor.followUp === 'local' && descriptor.followUpThread === descriptor.thread
        && typeof descriptor.resumeTurnId === 'string' && descriptor.resumeTurnId.length > 0
        && descriptor.resumeTurnId.length <= 512 && !/[\0\r\n]/u.test(descriptor.resumeTurnId)
      ? 'resume-interrupted'
      : 'invalid-edit-state'
  }
  // The native composer treats any non-null queued-edit position as a queue
  // operation; current Desktop versions may use an object rather than a number.
  if (descriptor.edit !== null && descriptor.edit !== undefined) return 'queue'
  if (descriptor.explicitAction !== undefined) {
    const action = descriptor.explicitAction
    return action === 'queue' || action === 'steer' ? action : 'unknown-explicit-action'
  }
  if (descriptor.response === true) {
    const action = descriptor.defaultAction
    return action === 'queue' || action === 'steer' ? action : 'unknown-running-action'
  }
  if (descriptor.response !== false) return 'unknown-response-state'
  if (descriptor.promptOverride !== false) return 'prompt-override'
  if (descriptor.target === 'worktree') {
    return absent(descriptor.thread) && absent(descriptor.followUp) && absent(descriptor.followUpThread)
      ? 'ordinary-send'
      : 'worktree-target-conflict'
  }
  if (descriptor.target !== 'local') return 'unsupported-target'
  if (absent(descriptor.followUp)) {
    return absent(descriptor.thread) && absent(descriptor.followUpThread) ? 'ordinary-send' : 'followup-target-missing'
  }
  return descriptor.followUp === 'local' && typeof descriptor.thread === 'string' && descriptor.thread !== ''
      && descriptor.followUpThread === descriptor.thread
    ? 'ordinary-send'
    : 'thread-identity-mismatch'
}

export function nativeSubmitIssue(descriptor: NativeSubmissionOrchestratorDescriptor): NativeSubmitIssue | undefined {
  const meaning = classify(descriptor)
  return nativeSubmitIssues.find(issue => issue === meaning)
}

function normalizedIntent(descriptor: NativeSubmissionOrchestratorDescriptor): NativeSubmissionIntent {
  const meaning = classify(descriptor)
  if (meaning === 'queue-edit') return 'edit-retry'
  if (
    meaning === 'ordinary-send' || meaning === 'queue' || meaning === 'steer' || meaning === 'resume-interrupted'
    || meaning === 'edit-retry'
  ) return meaning
  return 'unknown-submission'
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
    ...(descriptor.editLastUserTurn === true ? { editLastUserTurn: true } : {}),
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
