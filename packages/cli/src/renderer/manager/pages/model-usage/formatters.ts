import {
  type CanonicalModelDisplay,
  canonicalUsageModelName,
  mergeUsageCosts,
  type UsageCostEstimate,
  type UsageOverviewModelRow,
} from '../../../../usage-overview-contracts.js'

export { mergeUsageCosts }

export type FormattedModelName = CanonicalModelDisplay

export function formatCompactTokens(value: number): string {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/u, '')}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 1 : 2).replace(/\.?0+$/u, '')}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/u, '')}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2).replace(/\.?0+$/u, '')}K`
  return String(n)
}

export function formatExactTokens(value: number, locale: string): string {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  try {
    return new Intl.NumberFormat(locale).format(n)
  } catch {
    return n.toLocaleString('en-US')
  }
}

export function formatPercent(ratio: number, digits = 1): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
  if (clamped === 0) return '0%'
  if (clamped < 0.001) return '<0.1%'
  const pct = clamped * 100
  return `${pct >= 99.95 ? '100' : pct.toFixed(digits).replace(/\.0+$/u, '')}%`
}

export function formatShortDate(isoDate: string): string {
  const parts = isoDate.split('-')
  if (parts.length === 3) return `${parts[1]}-${parts[2]}`
  return isoDate
}

export function formatRelativeActivity(isoTimestamp: string, locale: string, nowMs = Date.now()): string {
  const parsed = Date.parse(isoTimestamp)
  if (!Number.isFinite(parsed)) return isoTimestamp
  const zh = locale.toLowerCase().startsWith('zh')
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (diffSec < 60) return zh ? '刚刚' : 'Just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 14) return zh ? `${diffDay} 天前` : `${diffDay}d ago`
  return formatShortDate(new Date(parsed).toISOString().slice(0, 10))
}

function currencyPrefix(currency: string): string {
  const upper = currency.trim().toUpperCase()
  if (upper === 'USD') return '$'
  if (upper === 'CNY' || upper === 'RMB' || upper === 'JPY') return '¥'
  if (upper === 'EUR') return '€'
  if (upper === 'GBP') return '£'
  return `${upper} `
}

function formatRateNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 10) return value.toFixed(2).replace(/\.?0+$/u, '')
  if (value >= 1) return value.toFixed(3).replace(/\.?0+$/u, '')
  return value.toFixed(4).replace(/\.?0+$/u, '')
}

export function formatCurrencyCost(amount: number, currency = 'USD'): string {
  const prefix = currencyPrefix(currency)
  if (!Number.isFinite(amount) || amount <= 0) return `${prefix}0.00`
  if (amount < 0.0001) return `<${prefix}0.0001`
  if (amount < 0.01) return `${prefix}${amount.toFixed(4)}`
  if (amount < 1) return `${prefix}${amount.toFixed(3)}`
  if (amount < 100) return `${prefix}${amount.toFixed(2)}`
  if (amount < 1000) return `${prefix}${amount.toFixed(1)}`
  return `${prefix}${(amount / 1000).toFixed(2).replace(/\.?0+$/u, '')}K`
}

export function formatExactCurrencyCost(amount: number, currency = 'USD'): string {
  const prefix = currencyPrefix(currency)
  if (!Number.isFinite(amount) || amount <= 0) return `${prefix}0.00`
  if (amount < 0.01) return `${prefix}${amount.toFixed(4)}`
  if (amount < 1) return `${prefix}${amount.toFixed(4).replace(/0+$/u, '').replace(/\.$/u, '.00')}`
  return `${prefix}${amount.toFixed(2)}`
}

export function formatCostEstimateValue(estimate: UsageCostEstimate | null): string {
  if (!estimate) return '—'
  const formatted = formatCurrencyCost(estimate.amount, estimate.currency)
  return estimate.coverage === 'partial' ? `~${formatted}` : formatted
}

export function formatCostTooltip(
  estimate: UsageCostEstimate | null,
  locale: string,
  kind: 'official' | 'platform',
  modelName?: string,
): string {
  const zh = locale.toLowerCase().startsWith('zh')
  if (!estimate) {
    if (kind === 'official') {
      if (modelName) {
        return zh
          ? `未收录 ${modelName} 的公开官方单价，可在「计价规则」中配置别名映射或自定义单价`
          : `No public official rate for ${modelName}. Configure an alias or custom rate in Pricing rules.`
      }
      return zh
        ? '未收录公开官方单价，可在「计价规则」中配置别名映射或自定义单价'
        : 'No public official rate available. Configure an alias or custom rate in Pricing rules.'
    }
    return zh ? '未匹配平台计价规则' : 'No platform pricing rule matched'
  }
  const heading = kind === 'official'
    ? (zh ? '官方预估' : 'Official estimate')
    : (zh ? '平台预估' : 'Platform estimate')
  const lines = [`${heading}: ${formatExactCurrencyCost(estimate.amount, estimate.currency)}`]
  if (estimate.rate) {
    const p = currencyPrefix(estimate.rate.currency)
    const multSuffix = estimate.rate.multiplier !== undefined
      ? ` (${formatRateNumber(estimate.rate.multiplier)}×)`
      : ''
    lines.push(`${estimate.rate.sourceLabel}${multSuffix}`)
    lines.push(
      zh
        ? `输入 ${p}${formatRateNumber(estimate.rate.inputPerMillion)}/1M · 缓存 ${p}${
          formatRateNumber(estimate.rate.cachedInputPerMillion)
        }/1M · 输出 ${p}${formatRateNumber(estimate.rate.outputPerMillion)}/1M`
        : `Input ${p}${formatRateNumber(estimate.rate.inputPerMillion)}/1M · Cached ${p}${
          formatRateNumber(estimate.rate.cachedInputPerMillion)
        }/1M · Output ${p}${formatRateNumber(estimate.rate.outputPerMillion)}/1M`,
    )
  }
  if (estimate.coverage === 'partial') {
    lines.push(
      zh
        ? `部分计价（已计价 ${formatCompactTokens(estimate.pricedTokens)} / 未计价 ${
          formatCompactTokens(estimate.unpricedTokens)
        }）`
        : `Partial pricing (${formatCompactTokens(estimate.pricedTokens)} priced / ${
          formatCompactTokens(estimate.unpricedTokens)
        } unpriced)`,
    )
  }
  return lines.join('\n')
}

export function formatDisplayModelName(rawModel: string): FormattedModelName {
  return canonicalUsageModelName(rawModel)
}

export function buildModelOptionLabels(models: readonly string[]): ReadonlyMap<string, string> {
  const parsed = models.map(raw => ({ raw, formatted: formatDisplayModelName(raw) }))
  const nameCounts = new Map<string, number>()
  for (const entry of parsed) {
    nameCounts.set(entry.formatted.name, (nameCounts.get(entry.formatted.name) ?? 0) + 1)
  }
  const labels = new Map<string, string>()
  for (const { raw, formatted } of parsed) {
    const duplicate = (nameCounts.get(formatted.name) ?? 0) > 1
    labels.set(
      raw,
      duplicate && formatted.qualifier ? `${formatted.name} (${formatted.qualifier})` : formatted.name,
    )
  }
  return labels
}

export type ModelReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'thinking'

export interface ParsedModelEffort {
  readonly baseModel: string
  readonly effort?: ModelReasoningEffort
}

const REASONING_EFFORT_SUFFIX_RE = /^(.+?)-(minimal|low|medium|high|xhigh|max|thinking)$/iu
const EFFORT_SORT_ORDER: Readonly<Record<ModelReasoningEffort, number>> = {
  xhigh: 0,
  max: 1,
  high: 2,
  thinking: 3,
  medium: 4,
  low: 5,
  minimal: 6,
}

/**
 * Splits a trailing reasoning-effort suffix (`-minimal`, `-low`, `-medium`, `-high`,
 * `-xhigh`, `-max`, `-thinking`) from a canonical model name. Guards `-max` so standalone
 * tier models like `qwen-max` are only stripped when a sibling shares the same base prefix.
 */
export function parseModelReasoningEffort(
  canonicalName: string,
  siblingCanonicalLower?: ReadonlySet<string>,
): ParsedModelEffort {
  const trimmed = canonicalName.trim()
  const match = REASONING_EFFORT_SUFFIX_RE.exec(trimmed)
  if (!match) return { baseModel: trimmed }
  const baseModel = match[1]!.trim()
  const effort = match[2]!.toLowerCase() as ModelReasoningEffort
  if (baseModel.length < 2) return { baseModel: trimmed }
  if (effort === 'max' && siblingCanonicalLower) {
    const baseLower = baseModel.toLowerCase()
    const hasSibling = siblingCanonicalLower.has(baseLower)
      || [...siblingCanonicalLower].some(
        candidate =>
          candidate !== trimmed.toLowerCase()
          && candidate.startsWith(`${baseLower}-`)
          && REASONING_EFFORT_SUFFIX_RE.test(candidate),
      )
    if (!hasSibling) return { baseModel: trimmed }
  }
  return { baseModel, effort }
}

export function sortReasoningEfforts(efforts: readonly ModelReasoningEffort[]): readonly ModelReasoningEffort[] {
  return [...efforts].sort((a, b) => (EFFORT_SORT_ORDER[a] ?? 99) - (EFFORT_SORT_ORDER[b] ?? 99))
}

export interface MergedModelUsageChild {
  readonly row: UsageOverviewModelRow
  readonly effort?: ModelReasoningEffort
}

export interface MergedModelUsageRow {
  readonly key: string
  readonly canonicalModel: string
  readonly providerIds: readonly string[]
  readonly efforts: readonly ModelReasoningEffort[]
  readonly hasDefaultEffort: boolean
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
  readonly children: readonly UsageOverviewModelRow[]
  readonly childEntries: readonly MergedModelUsageChild[]
}

/**
 * Groups `byModel` rows sharing the same canonical base model name across providers/accounts
 * and reasoning-effort variants (`-low`, `-medium`, `-high`, `-xhigh`, `-minimal`, `-thinking`, `-max`)
 * while preserving underlying raw source rows for drill-down expansion.
 */
export function groupModelsByCanonicalName(
  rows: readonly UsageOverviewModelRow[],
): readonly MergedModelUsageRow[] {
  const canonicals = rows.map(row => row.canonicalModel.trim() || canonicalUsageModelName(row.model).name)
  const siblingLower = new Set(canonicals.map(name => name.toLowerCase()))

  const buckets = new Map<string, { readonly baseModel: string; readonly entries: MergedModelUsageChild[] }>()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!
    const canonical = canonicals[i]!
    const parsed = parseModelReasoningEffort(canonical, siblingLower)
    const key = parsed.baseModel.toLowerCase()
    const entry: MergedModelUsageChild = parsed.effort ? { row, effort: parsed.effort } : { row }
    const existing = buckets.get(key)
    if (existing) existing.entries.push(entry)
    else buckets.set(key, { baseModel: parsed.baseModel, entries: [entry] })
  }

  const merged: MergedModelUsageRow[] = []
  for (const [key, group] of buckets) {
    const childEntries = [...group.entries].sort((a, b) => b.row.totalTokens - a.row.totalTokens)
    const children = childEntries.map(entry => entry.row)
    const canonicalModel = group.baseModel
    const providerSet = new Set<string>()
    const effortSet = new Set<ModelReasoningEffort>()
    let hasDefaultEffort = false
    let totalTokens = 0
    let inputTokens = 0
    let cachedInputTokens = 0
    let outputTokens = 0
    let reasoningTokens = 0
    let turns = 0
    let sessions = 0
    let share = 0

    for (const entry of childEntries) {
      const child = entry.row
      if (entry.effort) effortSet.add(entry.effort)
      else hasDefaultEffort = true
      for (const provider of child.providerIds) providerSet.add(provider)
      totalTokens += child.totalTokens
      inputTokens += child.inputTokens
      cachedInputTokens += child.cachedInputTokens
      outputTokens += child.outputTokens
      reasoningTokens += child.reasoningTokens
      turns += child.turns
      sessions += child.sessions
      share += child.share
    }

    const officialCost = mergeUsageCosts(
      children.map(child => ({ estimate: child.officialCost, totalTokens: child.totalTokens })),
    )
    const platformCost = mergeUsageCosts(
      children.map(child => ({ estimate: child.platformCost, totalTokens: child.totalTokens })),
    )

    merged.push({
      key,
      canonicalModel,
      providerIds: [...providerSet],
      efforts: sortReasoningEfforts([...effortSet]),
      hasDefaultEffort,
      totalTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningTokens,
      cacheHitRate: inputTokens > 0 ? Math.min(1, cachedInputTokens / inputTokens) : 0,
      turns,
      sessions,
      share: Math.min(1, share),
      officialCost,
      platformCost,
      children,
      childEntries,
    })
  }

  return merged.sort((a, b) => b.totalTokens - a.totalTokens)
}
