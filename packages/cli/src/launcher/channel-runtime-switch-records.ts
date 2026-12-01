import { type ChannelTaskPatch, parseChannelTaskPatch } from './channel-task-config.js'

export type ChannelRuntimeSwitchState = 'queued' | 'dispatching' | 'applied' | 'failed' | 'unknown'
export type ChannelRuntimeSwitchReactionPhase = 'received' | 'switching' | 'applied' | 'failed' | 'unknown'

export interface ChannelRuntimeSwitchReaction {
  attempted: boolean
  generation: string
  receipt?: { reactionId: string; emojiType?: string; removed?: boolean }
  removalAttempted?: boolean
}

/** The source is resolved from the persisted input and cannot be supplied by an Agent. */
export interface ChannelRuntimeSwitchRecord {
  readonly id: string
  readonly recordId: string
  readonly sourceBindingId: string
  readonly sourceSessionId: string
  readonly sourceBindingFingerprint: string
  readonly sourceEventFingerprint: string
  readonly sourceTaskSettingsFingerprint: string
  readonly policyRevision: number
  readonly taskConfigRevision: number
  readonly requestKind: 'command' | 'agent'
  readonly selection: ChannelTaskPatch
  readonly createdAt: number
  readonly summary?: string
  state: ChannelRuntimeSwitchState
  code?: string
  targetSessionId?: string
  targetTurnId?: string
  bindingCommitted?: true
  noticeAttemptedFor?: 'applied' | 'failed' | 'unknown'
  reactions?: Partial<Record<ChannelRuntimeSwitchReactionPhase, ChannelRuntimeSwitchReaction>>
  feedbackRemovals?: string[]
}

const phases = ['received', 'switching', 'applied', 'failed', 'unknown'] as const
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown, maximum = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum && !value.includes('\0')

/** Reject corrupt or partially downgraded switch records before consuming any Channel work. */
export function parseChannelRuntimeSwitches(value: unknown): Record<string, ChannelRuntimeSwitchRecord> {
  if (!object(value)) throw new Error('INVALID_RUNTIME_SWITCH_STORE')
  const result: Record<string, ChannelRuntimeSwitchRecord> = Object.create(null) as Record<
    string,
    ChannelRuntimeSwitchRecord
  >
  for (const [id, raw] of Object.entries(value)) {
    if (
      !text(id, 1024) || !object(raw) || raw.id !== id
      || !text(raw.recordId, 1024) || !text(raw.sourceBindingId, 1024) || !text(raw.sourceSessionId)
      || typeof raw.sourceBindingFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.sourceBindingFingerprint)
      || typeof raw.sourceEventFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.sourceEventFingerprint)
      || typeof raw.sourceTaskSettingsFingerprint !== 'string'
      || !/^[a-f0-9]{64}$/u.test(raw.sourceTaskSettingsFingerprint)
      || !Number.isSafeInteger(raw.policyRevision) || Number(raw.policyRevision) < 0
      || !Number.isSafeInteger(raw.taskConfigRevision) || Number(raw.taskConfigRevision) < 0
      || !['command', 'agent'].includes(String(raw.requestKind))
      || !object(raw.selection) || !text(raw.selection.runtime) || !text(raw.selection.providerId, 128)
      || !text(raw.selection.model) || raw.selection.projectId !== undefined && !text(raw.selection.projectId)
      || !['codex', 'claude-code', 'agy', 'dsh'].includes(raw.selection.runtime)
      || !Number.isSafeInteger(raw.createdAt) || Number(raw.createdAt) < 0
      || !['queued', 'dispatching', 'applied', 'failed', 'unknown'].includes(String(raw.state))
      || raw.summary !== undefined && !text(raw.summary, 16_000)
      || raw.code !== undefined && !text(raw.code, 128)
      || raw.targetSessionId !== undefined && !text(raw.targetSessionId)
      || raw.targetTurnId !== undefined && !text(raw.targetTurnId)
      || raw.bindingCommitted !== undefined && raw.bindingCommitted !== true
      || raw.bindingCommitted === true && !text(raw.targetSessionId)
      || raw.noticeAttemptedFor !== undefined
        && !['applied', 'failed', 'unknown'].includes(String(raw.noticeAttemptedFor))
      || raw.feedbackRemovals !== undefined && (!Array.isArray(raw.feedbackRemovals)
          || raw.feedbackRemovals.length > 8 || raw.feedbackRemovals.some(value => !text(value)))
      || raw.state === 'applied'
        && (raw.bindingCommitted !== true || !text(raw.targetSessionId) || !text(raw.targetTurnId))
      || raw.state === 'queued' && (raw.bindingCommitted !== undefined || raw.targetSessionId !== undefined)
      || raw.state === 'failed' && raw.bindingCommitted !== undefined
      || raw.reactions !== undefined && !object(raw.reactions)
    ) throw new Error('INVALID_RUNTIME_SWITCH_STORE')
    if (
      Object.keys(raw).some(key =>
        ![
          'id',
          'recordId',
          'sourceBindingId',
          'sourceSessionId',
          'sourceBindingFingerprint',
          'sourceEventFingerprint',
          'sourceTaskSettingsFingerprint',
          'policyRevision',
          'taskConfigRevision',
          'requestKind',
          'selection',
          'createdAt',
          'summary',
          'state',
          'code',
          'targetSessionId',
          'targetTurnId',
          'bindingCommitted',
          'noticeAttemptedFor',
          'reactions',
          'feedbackRemovals',
        ].includes(key)
      )
    ) throw new Error('INVALID_RUNTIME_SWITCH_STORE')
    try {
      parseChannelTaskPatch(raw.selection)
    } catch {
      throw new Error('INVALID_RUNTIME_SWITCH_STORE')
    }
    if (object(raw.reactions)) {
      for (const [phase, reaction] of Object.entries(raw.reactions)) {
        if (
          !(phases as readonly string[]).includes(phase) || !object(reaction) || reaction.attempted !== true
          || !text(reaction.generation) || reaction.removalAttempted !== undefined
            && typeof reaction.removalAttempted !== 'boolean'
          || reaction.receipt !== undefined && (!object(reaction.receipt) || !text(reaction.receipt.reactionId)
              || reaction.receipt.emojiType !== undefined && !text(reaction.receipt.emojiType, 64)
              || reaction.receipt.removed !== undefined && typeof reaction.receipt.removed !== 'boolean')
          || Object.keys(reaction).some(key =>
            !['attempted', 'generation', 'receipt', 'removalAttempted'].includes(key)
          )
        ) throw new Error('INVALID_RUNTIME_SWITCH_STORE')
      }
    }
    result[id] = raw as unknown as ChannelRuntimeSwitchRecord
  }
  return result
}
