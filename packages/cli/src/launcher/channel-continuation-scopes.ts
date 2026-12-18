import {
  channelExact,
  type ChannelPolicyScope,
  channelRecord,
  channelSameScope,
  channelText,
} from './channel-conversation-policy.js'
import type { ChannelConversationState } from './channel-conversation-store.js'
import { effectiveLivePolicy } from './channel-live-policy.js'

export interface ChannelContinuationScopeKey {
  readonly adapterId: string
  readonly accountId: string
  readonly tenantId: string
  readonly conversationId: string
}

export interface ChannelContinuationScopeOverride {
  readonly enabled?: boolean
  readonly thresholdRatio?: number
  readonly reserveTokens?: number
}

export interface ChannelContinuationScopeEntry extends ChannelContinuationScopeKey {
  readonly override: ChannelContinuationScopeOverride
}

export interface ChannelConversationAutoReplyScope extends ChannelContinuationScopeKey {
  readonly autoReply: boolean
}

export interface ChannelContinuationScopePatch {
  readonly enabled?: boolean | null
  readonly thresholdRatio?: number | null
  readonly reserveTokens?: number | null
}

const OVERRIDE_FIELDS = ['enabled', 'thresholdRatio', 'reserveTokens'] as const
const ENTRY_FIELDS = ['adapterId', 'accountId', 'tenantId', 'conversationId', 'override'] as const
const AUTO_REPLY_ENTRY_FIELDS = ['adapterId', 'accountId', 'tenantId', 'conversationId', 'autoReply'] as const

export function parseChannelContinuationScopeOverride(value: unknown): ChannelContinuationScopeOverride {
  let row: Record<string, unknown>
  try {
    row = channelRecord(value)
    channelExact(row, OVERRIDE_FIELDS)
  } catch {
    throw new Error('INVALID_CONTINUATION_POLICY')
  }
  if (row.enabled !== undefined && typeof row.enabled !== 'boolean') {
    throw new Error('INVALID_CONTINUATION_POLICY')
  }
  if (
    row.thresholdRatio !== undefined
    && (typeof row.thresholdRatio !== 'number' || !Number.isFinite(row.thresholdRatio)
      || row.thresholdRatio <= 0 || row.thresholdRatio > 0.95)
  ) {
    throw new Error('INVALID_CONTINUATION_POLICY')
  }
  if (
    row.reserveTokens !== undefined
    && (typeof row.reserveTokens !== 'number' || !Number.isSafeInteger(row.reserveTokens) || row.reserveTokens < 0)
  ) {
    throw new Error('INVALID_CONTINUATION_POLICY')
  }
  return {
    ...(row.enabled === undefined ? {} : { enabled: row.enabled }),
    ...(row.thresholdRatio === undefined ? {} : { thresholdRatio: row.thresholdRatio }),
    ...(row.reserveTokens === undefined ? {} : { reserveTokens: row.reserveTokens }),
  }
}

export function parseChannelContinuationScopes(value: unknown): ChannelContinuationScopeEntry[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('INVALID_CONTINUATION_STORE')
  const entries: ChannelContinuationScopeEntry[] = []
  for (const item of value) {
    let row: Record<string, unknown>
    try {
      row = channelRecord(item)
      channelExact(row, ENTRY_FIELDS)
    } catch {
      throw new Error('INVALID_CONTINUATION_STORE')
    }
    let scope: ChannelContinuationScopeKey
    try {
      scope = {
        adapterId: channelText(row.adapterId),
        accountId: channelText(row.accountId),
        tenantId: channelText(row.tenantId),
        conversationId: channelText(row.conversationId),
      }
    } catch {
      throw new Error('INVALID_CONTINUATION_STORE')
    }
    const override = parseChannelContinuationScopeOverride(row.override)
    if (entries.some(existing => channelSameScope(existing, scope))) {
      throw new Error('INVALID_CONTINUATION_STORE')
    }
    if (Object.keys(override).length > 0) {
      entries.push({ ...scope, override })
    }
  }
  return entries
}

export function findConversationContinuationScope(
  state: Pick<ChannelConversationState, 'continuationScopes'>,
  scope: ChannelContinuationScopeKey,
): ChannelContinuationScopeEntry | undefined {
  return state.continuationScopes?.find(entry => channelSameScope(entry, scope))
}

export function findSessionContinuationScope(
  state: Pick<ChannelConversationState, 'bindings' | 'continuationScopes'>,
  sessionId: string,
): ChannelContinuationScopeOverride | undefined {
  if (!state.continuationScopes?.length) return undefined
  const activeBinding = Object.values(state.bindings).find(
    binding => binding.state === 'active' && binding.sessionId === sessionId,
  )
  if (!activeBinding) return undefined
  return findConversationContinuationScope(state, {
    adapterId: activeBinding.channel.adapterId,
    accountId: activeBinding.channel.accountId,
    tenantId: activeBinding.channel.tenantId,
    conversationId: activeBinding.channel.conversationId,
  })?.override
}

export function upsertConversationContinuationScope(
  state: ChannelConversationState,
  scope: ChannelContinuationScopeKey,
  patch: ChannelContinuationScopePatch,
): ChannelContinuationScopeOverride {
  const existing = findConversationContinuationScope(state, scope)?.override ?? {}
  const nextRaw: Record<string, unknown> = { ...existing }
  for (const field of OVERRIDE_FIELDS) {
    const incoming = patch[field]
    if (incoming === undefined) continue
    if (incoming === null) delete nextRaw[field]
    else nextRaw[field] = incoming
  }
  const nextOverride = parseChannelContinuationScopeOverride(nextRaw)
  const remaining = (state.continuationScopes ?? []).filter(entry => !channelSameScope(entry, scope))
  if (Object.keys(nextOverride).length > 0) {
    state.continuationScopes = [...remaining, { ...scope, override: nextOverride }]
  } else if (remaining.length > 0) {
    state.continuationScopes = remaining
  } else {
    delete state.continuationScopes
  }
  return nextOverride
}

export function effectiveConversationContinuation(
  state: Pick<ChannelConversationState, 'continuationDefaults' | 'continuations' | 'continuationScopes'>,
  scope: ChannelPolicyScope & ChannelContinuationScopeKey,
  sessionId?: string,
): {
  readonly defaults: { readonly enabled: boolean; readonly thresholdRatio: number }
  readonly override: ChannelContinuationScopeOverride
  readonly effective: {
    readonly enabled: boolean
    readonly thresholdRatio: number
    readonly reserveTokens?: number
  }
} {
  const scopeOverride = findConversationContinuationScope(state, scope)?.override
  const entry = sessionId ? state.continuations[sessionId] : undefined
  const resolved = effectiveLivePolicy(state.continuationDefaults, entry, scopeOverride)
  const reserveTokens = scopeOverride?.reserveTokens ?? entry?.policy?.reserveTokens
  return {
    defaults: {
      enabled: state.continuationDefaults.policy.enabled,
      thresholdRatio: state.continuationDefaults.policy.thresholdRatio,
    },
    override: scopeOverride ? { ...scopeOverride } : {},
    effective: {
      enabled: resolved.policy.enabled,
      thresholdRatio: resolved.policy.thresholdRatio,
      ...(reserveTokens !== undefined ? { reserveTokens } : {}),
    },
  }
}

export function parseChannelConversationAutoReplies(
  value: unknown,
): ChannelConversationAutoReplyScope[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('INVALID_CONVERSATION_STORE')
  const entries: ChannelConversationAutoReplyScope[] = []
  for (const item of value) {
    let row: Record<string, unknown>
    try {
      row = channelRecord(item)
      channelExact(row, AUTO_REPLY_ENTRY_FIELDS)
    } catch {
      throw new Error('INVALID_CONVERSATION_STORE')
    }
    if (typeof row.autoReply !== 'boolean') throw new Error('INVALID_CONVERSATION_STORE')
    let scope: ChannelContinuationScopeKey
    try {
      scope = {
        adapterId: channelText(row.adapterId),
        accountId: channelText(row.accountId),
        tenantId: channelText(row.tenantId),
        conversationId: channelText(row.conversationId),
      }
    } catch {
      throw new Error('INVALID_CONVERSATION_STORE')
    }
    if (entries.some(existing => channelSameScope(existing, scope))) {
      throw new Error('INVALID_CONVERSATION_STORE')
    }
    entries.push({ ...scope, autoReply: row.autoReply })
  }
  return entries
}

export function findConversationAutoReplyScope(
  state: Pick<ChannelConversationState, 'conversationAutoReplies'>,
  scope: ChannelContinuationScopeKey,
): boolean | undefined {
  return state.conversationAutoReplies?.find(entry => channelSameScope(entry, scope))?.autoReply
}

export function upsertConversationAutoReplyScope(
  state: ChannelConversationState,
  scope: ChannelContinuationScopeKey,
  autoReply: boolean | null,
): void {
  const remaining = (state.conversationAutoReplies ?? []).filter(entry => !channelSameScope(entry, scope))
  if (autoReply !== null) {
    state.conversationAutoReplies = [...remaining, { ...scope, autoReply }]
  } else if (remaining.length > 0) {
    state.conversationAutoReplies = remaining
  } else {
    delete state.conversationAutoReplies
  }
}
