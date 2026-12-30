import { parseMessageEnvelope } from '../launcher/message-envelope.js'
import type {
  CordisXContextSourceItem,
  CordisXNativeGroupSummary,
  CordisXNativeProjectSummary,
  CordisXSessionRunState,
  CordisXSessionSummary,
  CordisXTurnProjection,
} from '../platform-contracts.js'

export type LocalTranscriptFormat = 'codex-rollout' | 'agy-transcript' | 'claude-jsonl' | 'aiden-dir'

export type LocalDiscoveredRuntime = 'codex' | 'agy' | 'claude-code' | 'aiden'

export interface LocalHistoryDiscoveryOptions {
  readonly cacheDirectory?: string
  readonly codexHome?: string
  readonly antigravityHome?: string
  readonly claudeHome?: string
  readonly aidenHome?: string
  readonly prewarm?: boolean
  readonly now?: () => number
}

export interface LocalIndexedSession {
  readonly runtime: LocalDiscoveredRuntime
  readonly runtimeLabel: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly hostId: string
  readonly modelId: string
  readonly cwd: string
  readonly title?: string
  readonly preview?: string
  readonly state: 'active' | 'archived'
  readonly runState?: CordisXSessionRunState
  readonly activeTurn?: boolean
  readonly lastTurnState?: CordisXTurnProjection['state']
  readonly pendingApproval?: boolean
  /** Internal expiry timestamp (ms) for time-windowed probes so stale `running` auto-expires. */
  readonly statusExpiresAtMs?: number
  readonly pinned: boolean
  readonly pinnedOrder?: number
  readonly archived: boolean
  readonly projectId?: string
  readonly projectName?: string
  readonly groupId?: string
  readonly groupName?: string
  readonly groupOrder?: number
  readonly reasoningEffort?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly sortTimestampMs: number
  readonly transcriptPath?: string
  readonly transcriptFormat?: LocalTranscriptFormat
  readonly topLevel: boolean
  readonly searchBlob: string
}

export interface TailReadOptions {
  readonly limit?: number
  readonly beforeCursor?: string
  readonly maxSerializedBytes?: number
}

export interface TailReadResult {
  readonly turns: readonly CordisXTurnProjection[]
  readonly hasOlderTurns: boolean
  readonly nextBeforeCursor?: string
  readonly totalTurnCount?: number
  readonly detectedModelId?: string
  readonly detectedCwd?: string
  readonly detectedTitle?: string
  readonly contextSources?: readonly CordisXContextSourceItem[]
}

export interface RuntimeDiscoveryBatch {
  readonly sessions: readonly LocalIndexedSession[]
  readonly groups: readonly CordisXNativeGroupSummary[]
  readonly projects: readonly CordisXNativeProjectSummary[]
}

export function buildSearchBlob(parts: readonly (string | undefined)[]): string {
  return parts
    .filter((item): item is string => typeof item === 'string' && item.length > 0)
    .join('\n')
    .toLocaleLowerCase()
}

export function cleanSingleLinePreview(text: string | undefined, maxChars = 220): string | undefined {
  if (!text) return undefined
  let source = text
  if (text.startsWith('@cordisx/message/')) {
    const parsed = parseMessageEnvelope(text)
    if (parsed.version !== 'plain') {
      source = parsed.body.trim() || parsed.header.summary?.title || ''
    }
  }
  const compact = source.replace(/\s+/gu, ' ').trim()
  if (!compact) return undefined
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`
}

const AGY_WORKTREE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export function workspaceBasename(cwd: string): string | undefined {
  const trimmed = cwd.trim().replace(/[\\/]+$/u, '')
  if (!trimmed || trimmed === '/') return undefined
  const segments = trimmed.split(/[\\/]/u).filter(Boolean)
  if (
    segments.length >= 5
    && segments.at(-5) === '.gemini'
    && segments.at(-4) === 'antigravity'
    && segments.at(-3) === 'worktrees'
    && !AGY_WORKTREE_UUID_RE.test(segments.at(-2)!)
  ) {
    return segments.at(-2)
  }
  return segments.at(-1)
}

export function toSessionSummary(
  entry: LocalIndexedSession,
  overrideProviderId?: string,
): CordisXSessionSummary {
  const providerId = overrideProviderId ?? entry.providerId
  const hostId = entry.runtime === 'codex' && overrideProviderId ? `codex-local:${providerId}` : entry.hostId
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId, remoteSessionId: entry.remoteSessionId },
    hostId,
    runtime: entry.runtime,
    runtimeId: entry.runtime,
    runtimeLabel: entry.runtimeLabel,
    model: { providerId, modelId: entry.modelId || 'default' },
    cwd: entry.cwd || '/',
    ...(entry.title ? { title: entry.title } : {}),
    ...(entry.preview ? { preview: entry.preview } : {}),
    state: entry.state,
    ...(entry.runState ? { runState: entry.runState } : {}),
    ...(entry.activeTurn !== undefined ? { activeTurn: entry.activeTurn } : {}),
    ...(entry.lastTurnState ? { lastTurnState: entry.lastTurnState } : {}),
    ...(entry.pendingApproval !== undefined ? { pendingApproval: entry.pendingApproval } : {}),
    pinned: entry.pinned,
    ...(entry.pinnedOrder !== undefined ? { pinnedOrder: entry.pinnedOrder } : {}),
    archived: entry.archived,
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.projectName ? { projectName: entry.projectName } : {}),
    ...(entry.groupId ? { groupId: entry.groupId } : {}),
    ...(entry.groupName ? { groupName: entry.groupName } : {}),
    ...(entry.groupOrder !== undefined ? { groupOrder: entry.groupOrder } : {}),
    ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
    ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
  }
}
