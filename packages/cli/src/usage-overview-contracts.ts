export type UsageOverviewRange = '24h' | '7d' | '30d' | 'all'

export const USAGE_OVERVIEW_RANGES: readonly UsageOverviewRange[] = ['24h', '7d', '30d', 'all'] as const

export interface UsageCostRateDetail {
  readonly currency: string
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly outputPerMillion: number
  readonly sourceLabel: string
  readonly multiplier?: number
}

export interface UsageCostEstimate {
  readonly amount: number
  readonly currency: string
  readonly coverage: 'full' | 'partial'
  readonly pricedTokens: number
  readonly unpricedTokens: number
  readonly rate?: UsageCostRateDetail
}

export interface UsageOfficialPricingCatalogEntry {
  readonly id: string
  readonly label: string
  readonly providerGroup: string
  /** Lowercased exact IDs or prefixes matched against canonical model name (longest match wins). */
  readonly patterns: readonly string[]
  readonly currency: 'USD'
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly outputPerMillion: number
}

export interface UsageOfficialPricingOverride {
  readonly id: string
  readonly modelPattern: string
  readonly label?: string
  readonly mode: 'alias' | 'custom'
  readonly aliasCatalogId?: string
  readonly currency?: string
  readonly inputPerMillion?: number
  readonly cachedInputPerMillion?: number
  readonly outputPerMillion?: number
}

/**
 * Extensible platform pricing rule declared in CordisX config (`usagePricing`),
 * `$CORDISX_HOME/usage-pricing.json`, or registered programmatically by a model-service platform.
 * Supports either explicit per-1M token rates or a `multiplier` over official public API rates.
 */
export interface UsagePlatformPricingRule {
  readonly id?: string
  readonly label?: string
  readonly providerId?: string
  readonly modelPattern?: string
  readonly currency?: string
  readonly inputPerMillion?: number
  readonly cachedInputPerMillion?: number
  readonly outputPerMillion?: number
  readonly multiplier?: number
}

export interface UsagePricingSettings {
  readonly officialOverrides: readonly UsageOfficialPricingOverride[]
  readonly platformRules: readonly UsagePlatformPricingRule[]
}

/**
 * Backward-compatible shape persisted under `HomeConfig.usagePricing`:
 * accepts either legacy platform-rule arrays or structured `{ officialOverrides, platformRules }`.
 */
export type HomeConfigUsagePricing =
  | readonly UsagePlatformPricingRule[]
  | {
    readonly officialOverrides?: readonly UsageOfficialPricingOverride[]
    readonly platformRules?: readonly UsagePlatformPricingRule[]
  }

export interface UsagePricingApiResponse {
  readonly officialCatalog: readonly UsageOfficialPricingCatalogEntry[]
  readonly officialOverrides: readonly UsageOfficialPricingOverride[]
  readonly platformRules: readonly UsagePlatformPricingRule[]
  readonly canEdit: boolean
}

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
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
}

export interface UsageOverviewDayBucket {
  readonly date: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly turns: number
  readonly sessions: number
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
}

export interface UsageOverviewModelRow {
  readonly model: string
  readonly canonicalModel: string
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
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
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
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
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
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
}

export interface UsageOverviewSessionRow {
  readonly sessionId: string
  readonly providerId: string
  readonly providerLabel: string
  readonly runtime?: string
  readonly title: string
  readonly model: string
  readonly canonicalModel: string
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
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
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
const OPAQUE_GATEWAY_SEGMENT_RE = /^(?:[a-z0-9._-]+::)?fm-[0-9a-f]{8,}$/iu

export interface CanonicalModelDisplay {
  readonly name: string
  readonly qualifier?: string
}

/**
 * Extracts a clean canonical model slug and optional human-readable qualifier from
 * raw gateway/FakeModel IDs (e.g. `fm-de2e6585.../aiden/aiden-local-fakemodel-admin/gpt-6.1-terra`
 * -> `{ name: 'gpt-6.1-terra', qualifier: 'aiden-local-fakemodel-admin' }`).
 */
export function canonicalUsageModelName(rawModel: string): CanonicalModelDisplay {
  const trimmed = rawModel.trim()
  if (!trimmed) return { name: 'unknown' }
  if (!trimmed.includes('/')) {
    const colonIdx = trimmed.indexOf('::')
    if (colonIdx > 0 && colonIdx < trimmed.length - 2) {
      return {
        name: trimmed.slice(colonIdx + 2),
        qualifier: trimmed.slice(0, colonIdx),
      }
    }
    return { name: trimmed }
  }
  const segments = trimmed.split('/').map(s => s.trim()).filter(Boolean)
  if (segments.length <= 1) return { name: segments[0] ?? trimmed }
  const name = segments.at(-1)!
  const meaningfulPrefix = segments.slice(0, -1).filter(seg => !OPAQUE_GATEWAY_SEGMENT_RE.test(seg))
  const compactPrefix = meaningfulPrefix.length >= 2
      && meaningfulPrefix[1]!.toLowerCase().startsWith(`${meaningfulPrefix[0]!.toLowerCase()}-`)
    ? meaningfulPrefix.slice(1)
    : meaningfulPrefix
  const qualifier = compactPrefix.join(' / ')
  return qualifier ? { name, qualifier } : { name }
}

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
