import {
  type CanonicalModelDisplay,
  canonicalUsageModelName,
  type UsageCostEstimate,
  type UsageCostRateDetail,
  type UsageOverviewModelRow,
} from '../../../../usage-overview-contracts.js'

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

function sameRate(a: UsageCostRateDetail | undefined, b: UsageCostRateDetail | undefined): boolean {
  if (!a || !b) return false
  return a.currency === b.currency
    && a.inputPerMillion === b.inputPerMillion
    && a.cachedInputPerMillion === b.cachedInputPerMillion
    && a.outputPerMillion === b.outputPerMillion
    && a.sourceLabel === b.sourceLabel
    && a.multiplier === b.multiplier
}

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
      else if (!sameRate(sharedRate, item.estimate.rate)) {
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

export interface MergedModelUsageRow {
  readonly key: string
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
  readonly children: readonly UsageOverviewModelRow[]
}

/**
 * Groups `byModel` rows sharing the same canonical short model name across providers/accounts
 * while preserving underlying source rows for drill-down expansion.
 */
export function groupModelsByCanonicalName(
  rows: readonly UsageOverviewModelRow[],
): readonly MergedModelUsageRow[] {
  const buckets = new Map<string, UsageOverviewModelRow[]>()
  for (const row of rows) {
    const canonical = row.canonicalModel.trim() || canonicalUsageModelName(row.model).name
    const key = canonical.toLowerCase()
    const list = buckets.get(key)
    if (list) list.push(row)
    else buckets.set(key, [row])
  }

  const merged: MergedModelUsageRow[] = []
  for (const [key, childrenRaw] of buckets) {
    const children = [...childrenRaw].sort((a, b) => b.totalTokens - a.totalTokens)
    const canonicalModel = children[0]!.canonicalModel.trim() || canonicalUsageModelName(children[0]!.model).name
    const providerSet = new Set<string>()
    let totalTokens = 0
    let inputTokens = 0
    let cachedInputTokens = 0
    let outputTokens = 0
    let reasoningTokens = 0
    let turns = 0
    let sessions = 0
    let share = 0

    for (const child of children) {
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
    })
  }

  return merged.sort((a, b) => b.totalTokens - a.totalTokens)
}
