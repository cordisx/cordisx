export type UsageOverviewRange = '24h' | '7d' | '30d' | 'all'

export const USAGE_OVERVIEW_RANGES: readonly UsageOverviewRange[] = ['24h', '7d', '30d', 'all'] as const

export interface UsageOverviewQuery {
  readonly range: UsageOverviewRange
  readonly providerId?: string
  readonly model?: string
  readonly refresh?: boolean
  /** Standard `Date.prototype.getTimezoneOffset()` minutes (`UTC - local`, e.g. `-480` for UTC+8). */
  readonly tzOffsetMinutes?: number
}

export interface UsageOverviewCoverage {
  readonly observedSources: number
  readonly scannedFiles: number
  readonly skippedSources: number
  readonly partial: boolean
  readonly runtimes: readonly string[]
}

export interface UsageOverviewSummary {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly cacheHitRate: number
  readonly sessionCount: number
  readonly turnCount: number
  readonly toolCallCount: number
  readonly avgTokensPerTurn: number
}

export interface UsageOverviewDayBucket {
  readonly date: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly turns: number
  readonly sessions: number
}

export interface UsageOverviewModelRow {
  readonly model: string
  readonly providerIds: readonly string[]
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly cacheHitRate: number
  readonly turns: number
  readonly sessions: number
  readonly share: number
}

export interface UsageOverviewProviderRow {
  readonly providerId: string
  readonly label: string
  readonly runtime?: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly cacheHitRate: number
  readonly turns: number
  readonly sessions: number
  readonly share: number
}

export interface UsageOverviewProjectRow {
  readonly project: string
  readonly cwd: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly cacheHitRate: number
  readonly turns: number
  readonly sessions: number
  readonly share: number
}

export interface UsageOverviewSessionRow {
  readonly sessionId: string
  readonly providerId: string
  readonly providerLabel: string
  readonly runtime?: string
  readonly title: string
  readonly model: string
  readonly project: string
  readonly cwd: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly turns: number
  readonly toolCalls: number
  readonly updatedAt: string
}

export interface UsageOverviewFilterProvider {
  readonly id: string
  readonly label: string
}

export interface UsageOverviewAvailableFilters {
  readonly providers: readonly UsageOverviewFilterProvider[]
  readonly models: readonly string[]
}

export interface UsageOverviewResponse {
  readonly range: UsageOverviewRange
  readonly generatedAt: string
  readonly coverage: UsageOverviewCoverage
  readonly summary: UsageOverviewSummary
  readonly byDay: readonly UsageOverviewDayBucket[]
  readonly byModel: readonly UsageOverviewModelRow[]
  readonly byProvider: readonly UsageOverviewProviderRow[]
  readonly byProject: readonly UsageOverviewProjectRow[]
  readonly topSessions: readonly UsageOverviewSessionRow[]
  readonly availableFilters: UsageOverviewAvailableFilters
}

const SAFE_FILTER_PATTERN = /^[^\u0000-\u001f\u007f]{1,160}$/u

export function parseUsageOverviewRange(raw: string | null | undefined): UsageOverviewRange | undefined {
  if (raw === null || raw === undefined || raw === '') return '7d'
  if (raw === '24h' || raw === '7d' || raw === '30d' || raw === 'all') return raw
  return undefined
}

export function sanitizeUsageFilterParam(raw: string | null | undefined): string | null | undefined {
  if (raw === null || raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (!SAFE_FILTER_PATTERN.test(trimmed)) return null
  return trimmed
}

export function parseUsageTzOffsetMinutes(raw: string | null | undefined): number | null | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  if (!/^-?\d{1,4}$/u.test(raw)) return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value < -840 || value > 840) return null
  return value
}

export function formatUsageProviderLabel(providerId: string, runtime?: string): string {
  const id = providerId.trim()
  if (id === 'claude-code-local' || id === 'claude-code') return 'Claude Code'
  if (id === 'agy-local' || id === 'agy') return 'Antigravity'
  if (id === 'acp-aiden' || id === 'aiden-local' || id === 'aiden') return 'Aiden'
  if (id === 'openai') return runtime === 'codex' ? 'Codex (OpenAI)' : 'OpenAI'
  if (id === 'codex') return 'Codex'
  if (id.startsWith('acp-agy-')) return `Antigravity (${id.slice('acp-agy-'.length)})`
  if (id.startsWith('acp-dsh-')) return `DSH (${id.slice('acp-dsh-'.length)})`
  return id || runtime || 'Unknown'
}
