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
  readonly runtime?: string
  readonly runtimes?: readonly string[]
  readonly providerId?: string
  readonly providerIds?: readonly string[]
  readonly model?: string
  readonly models?: readonly string[]
  readonly nodeIds?: readonly string[]
  readonly refresh?: boolean
  /** Standard `Date.prototype.getTimezoneOffset()` minutes (`UTC - local`, e.g. `-480` for UTC+8). */
  readonly tzOffsetMinutes?: number
}

export interface UsageOverviewCoverage {
  readonly observedSources: number
  readonly scannedFiles: number
  readonly skippedSources: number
  readonly partial: boolean
  readonly indexingInProgress?: boolean
  readonly sqliteFallbackSources?: number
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
  readonly nodeId?: string
  readonly nodeDisplayName?: string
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

export interface UsageOverviewFilterRuntime {
  readonly id: string
  readonly label: string
}

export interface UsageOverviewFilterNode {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly online: boolean
}

export type UsageOverviewNodeStatusState = 'ok' | 'offline' | 'unsupported' | 'error'

export interface UsageOverviewNodeStatus {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly status: UsageOverviewNodeStatusState
  readonly reason?: string
}

export interface UsageOverviewAvailableFilters {
  readonly providers: readonly UsageOverviewFilterProvider[]
  readonly models: readonly string[]
  readonly runtimes?: readonly UsageOverviewFilterRuntime[]
  readonly nodes?: readonly UsageOverviewFilterNode[]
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
  readonly nodeStatuses?: readonly UsageOverviewNodeStatus[]
  readonly partial?: boolean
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

/**
 * Normalizes singular and plural filter inputs into a deduplicated, trimmed list.
 * Empty array means "all" (no filter applied).
 */
export function normalizeUsageFilterList(
  singular?: string,
  plural?: readonly string[],
): readonly string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const add = (raw: string | undefined) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    result.push(trimmed)
  }
  if (plural) {
    for (const item of plural) add(item)
  }
  if (singular) add(singular)
  return result
}

/**
 * Parses multi-value filter params supporting both repeated singular params
 * (`?providerId=a&providerId=b`) and comma-separated or repeated plural params
 * (`?providerIds=a,b`). Returns `null` when any value fails validation.
 */
export function parseUsageMultiFilterParams(
  searchParams: URLSearchParams,
  singularKey: string,
  pluralKey: string,
): readonly string[] | null {
  const seen = new Set<string>()
  const result: string[] = []
  const accept = (raw: string): boolean => {
    const clean = sanitizeUsageFilterParam(raw)
    if (clean === null) return false
    if (clean !== undefined && !seen.has(clean)) {
      seen.add(clean)
      result.push(clean)
    }
    return true
  }
  for (const val of searchParams.getAll(singularKey)) {
    if (!accept(val)) return null
  }
  for (const val of searchParams.getAll(pluralKey)) {
    for (const part of val.split(',')) {
      if (!accept(part)) return null
    }
  }
  return result
}

function sameCostRate(a: UsageCostRateDetail | undefined, b: UsageCostRateDetail | undefined): boolean {
  if (!a || !b) return false
  return a.currency === b.currency
    && a.inputPerMillion === b.inputPerMillion
    && a.cachedInputPerMillion === b.cachedInputPerMillion
    && a.outputPerMillion === b.outputPerMillion
    && a.sourceLabel === b.sourceLabel
    && a.multiplier === b.multiplier
}

/**
 * Merges multiple `UsageCostEstimate` snapshots (e.g. across canonical model variants or Mesh nodes)
 * without fabricating rates or silently mixing currencies.
 */
export function mergeUsageCosts(
  items: readonly { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[],
): UsageCostEstimate | null {
  let currency: string | undefined
  let amount = 0
  let pricedTokens = 0
  let unpricedTokens = 0
  let anyPartial = false
  let sharedRate: UsageCostRateDetail | undefined
  let multipleRates = false

  for (const item of items) {
    if (!item.estimate) {
      unpricedTokens += item.totalTokens
      continue
    }
    if (currency === undefined) {
      currency = item.estimate.currency
    } else if (currency !== item.estimate.currency) {
      return null
    }
    amount += item.estimate.amount
    pricedTokens += item.estimate.pricedTokens
    unpricedTokens += item.estimate.unpricedTokens
    if (item.estimate.coverage === 'partial') anyPartial = true
    if (!item.estimate.rate) {
      multipleRates = true
      sharedRate = undefined
    } else if (!multipleRates) {
      if (!sharedRate) sharedRate = item.estimate.rate
      else if (!sameCostRate(sharedRate, item.estimate.rate)) {
        multipleRates = true
        sharedRate = undefined
      }
    }
  }

  if (currency === undefined) return null
  return {
    amount: Math.round(amount * 1_000_000) / 1_000_000,
    currency,
    coverage: anyPartial || unpricedTokens > 0 ? 'partial' : 'full',
    pricedTokens,
    unpricedTokens,
    ...(sharedRate ? { rate: sharedRate } : {}),
  }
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

export function formatUsageRuntimeLabel(runtime: string): string {
  const id = runtime.trim()
  const lower = id.toLowerCase()
  if (lower === 'codex') return 'Codex'
  if (lower === 'claude-code' || lower === 'claude') return 'Claude Code'
  if (lower === 'agy' || lower === 'antigravity') return 'Antigravity'
  if (lower === 'aiden') return 'Aiden'
  if (lower === 'dsh') return 'DSH'
  return id || 'Unknown'
}
