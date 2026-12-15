import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { normalizeHomeConfigUsagePricing, parseHomeConfigUsagePricing } from '../config/home-config-usage-pricing.js'
import {
  canonicalUsageModelName,
  type UsageCostEstimate,
  type UsageCostRateDetail,
  type UsageOfficialPricingOverride,
  type UsagePlatformPricingRule,
  type UsagePricingSettings,
} from '../usage-overview-contracts.js'
import { OFFICIAL_MODEL_PRICING_CATALOG, type OfficialModelPriceEntry } from './usage-pricing-catalog.js'

export { OFFICIAL_MODEL_PRICING_CATALOG, type OfficialModelPriceEntry }

const CATALOG_BY_ID: ReadonlyMap<string, OfficialModelPriceEntry> = new Map(
  OFFICIAL_MODEL_PRICING_CATALOG.map(entry => [entry.id, entry]),
)

function stripTrailingDateVersion(name: string): string {
  return name.replace(/(?:-20\d{6}|-20\d{2}-\d{2}-\d{2}|-latest|-preview(?:-\d{2}-\d{2})?)$/u, '')
}

function matchesModelPrefix(candidate: string, pattern: string): boolean {
  if (candidate === pattern) return true
  if (!candidate.startsWith(pattern)) return false
  const next = candidate[pattern.length]
  return next === '-' || next === '.' || next === '_' || next === '@'
}

function globMatch(value: string, pattern: string): { readonly matched: boolean; readonly score: number } {
  const cleanPattern = pattern.trim().toLowerCase()
  const cleanValue = value.trim().toLowerCase()
  if (!cleanPattern || cleanPattern === '*') return { matched: true, score: 1 }
  if (!cleanPattern.includes('*')) {
    return cleanValue === cleanPattern
      ? { matched: true, score: 100 + cleanPattern.length }
      : { matched: false, score: 0 }
  }
  const escaped = cleanPattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*')
  const re = new RegExp(`^${escaped}$`, 'u')
  if (!re.test(cleanValue)) return { matched: false, score: 0 }
  return { matched: true, score: 20 + cleanPattern.replaceAll('*', '').length }
}

function lookupOfficialOverride(
  rawModel: string,
  canonical: string,
  overrides: readonly UsageOfficialPricingOverride[],
): UsageCostRateDetail | undefined {
  if (overrides.length === 0) return undefined
  let best: { readonly override: UsageOfficialPricingOverride; readonly score: number } | undefined
  for (const override of overrides) {
    const rawMatch = globMatch(rawModel, override.modelPattern)
    const canonMatch = globMatch(canonical, override.modelPattern)
    if (!rawMatch.matched && !canonMatch.matched) continue
    const score = Math.max(rawMatch.score, canonMatch.score)
    if (!best || score > best.score) {
      best = { override, score }
    }
  }
  if (!best) return undefined
  const { override } = best
  if (override.mode === 'alias') {
    const target = override.aliasCatalogId ? CATALOG_BY_ID.get(override.aliasCatalogId) : undefined
    if (!target) return undefined
    return {
      currency: target.currency,
      inputPerMillion: target.inputPerMillion,
      cachedInputPerMillion: target.cachedInputPerMillion,
      outputPerMillion: target.outputPerMillion,
      sourceLabel: override.label ?? `${target.label} (${override.modelPattern})`,
    }
  }
  if (override.inputPerMillion === undefined || override.outputPerMillion === undefined) return undefined
  return {
    currency: override.currency ?? 'USD',
    inputPerMillion: override.inputPerMillion,
    cachedInputPerMillion: override.cachedInputPerMillion ?? override.inputPerMillion,
    outputPerMillion: override.outputPerMillion,
    sourceLabel: override.label ?? override.modelPattern,
  }
}

export function lookupOfficialModelPricing(
  rawModel: string,
  officialOverrides: readonly UsageOfficialPricingOverride[] = [],
): UsageCostRateDetail | undefined {
  const canonical = canonicalUsageModelName(rawModel).name.toLowerCase()
  if (!canonical || canonical === 'unknown') return undefined

  const overrideRate = lookupOfficialOverride(rawModel, canonical, officialOverrides)
  if (overrideRate) return overrideRate

  const normalized = stripTrailingDateVersion(canonical)
  let best: { readonly entry: OfficialModelPriceEntry; readonly specificity: number } | undefined
  for (const entry of OFFICIAL_MODEL_PRICING_CATALOG) {
    for (const pattern of entry.patterns) {
      const exact = canonical === pattern || normalized === pattern
      if (exact || matchesModelPrefix(canonical, pattern) || matchesModelPrefix(normalized, pattern)) {
        const specificity = (exact ? 1000 : 0) + pattern.length
        if (!best || specificity > best.specificity) {
          best = { entry, specificity }
        }
      }
    }
  }
  if (!best) return undefined
  return {
    currency: best.entry.currency,
    inputPerMillion: best.entry.inputPerMillion,
    cachedInputPerMillion: best.entry.cachedInputPerMillion,
    outputPerMillion: best.entry.outputPerMillion,
    sourceLabel: best.entry.label,
  }
}

export function resolvePlatformModelPricing(
  providerId: string,
  rawModel: string,
  rules: readonly UsagePlatformPricingRule[],
  officialRate: UsageCostRateDetail | undefined,
): UsageCostRateDetail | undefined {
  if (rules.length === 0) return undefined
  const canonical = canonicalUsageModelName(rawModel).name
  let best: { readonly rule: UsagePlatformPricingRule; readonly score: number; readonly index: number } | undefined

  rules.forEach((rule, index) => {
    const provMatch = rule.providerId ? globMatch(providerId, rule.providerId) : { matched: true, score: 0 }
    if (!provMatch.matched) return
    let modelScore = 0
    if (rule.modelPattern) {
      const rawMatch = globMatch(rawModel, rule.modelPattern)
      const canonMatch = globMatch(canonical, rule.modelPattern)
      if (!rawMatch.matched && !canonMatch.matched) return
      modelScore = Math.max(rawMatch.score, canonMatch.score)
    }
    const score = provMatch.score * 10 + modelScore
    if (!best || score > best.score) {
      best = { rule, score, index }
    }
  })

  if (!best) return undefined
  const { rule } = best
  if (rule.inputPerMillion !== undefined && rule.outputPerMillion !== undefined) {
    return {
      currency: rule.currency ?? 'USD',
      inputPerMillion: rule.inputPerMillion,
      cachedInputPerMillion: rule.cachedInputPerMillion ?? rule.inputPerMillion,
      outputPerMillion: rule.outputPerMillion,
      sourceLabel: rule.label ?? rule.id ?? rule.providerId ?? 'Platform pricing',
    }
  }
  if (rule.multiplier !== undefined && officialRate) {
    return {
      currency: rule.currency ?? officialRate.currency,
      inputPerMillion: roundRate(officialRate.inputPerMillion * rule.multiplier),
      cachedInputPerMillion: roundRate(officialRate.cachedInputPerMillion * rule.multiplier),
      outputPerMillion: roundRate(officialRate.outputPerMillion * rule.multiplier),
      sourceLabel: rule.label ?? `${officialRate.sourceLabel} ×${rule.multiplier}`,
      multiplier: rule.multiplier,
    }
  }
  return undefined
}

function roundRate(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

export function computeTokenCostUsdOrCurrency(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  rate: UsageCostRateDetail,
): number {
  const safeInput = Math.max(0, inputTokens)
  const safeCached = Math.min(safeInput, Math.max(0, cachedInputTokens))
  const uncachedInput = safeInput - safeCached
  const safeOutput = Math.max(0, outputTokens)
  return (
    uncachedInput * rate.inputPerMillion
    + safeCached * rate.cachedInputPerMillion
    + safeOutput * rate.outputPerMillion
  ) / 1_000_000
}

/** Accumulates exact priced & unpriced tokens cleanly without fabricating prices or mixing currencies silently. */
export class CostEstimateAccumulator {
  private readonly amountByCurrency = new Map<string, number>()
  private readonly tokensByCurrency = new Map<string, number>()
  private unpricedTokens = 0
  private singleRate: UsageCostRateDetail | undefined
  private rateCount = 0
  private multipleRates = false

  add(
    inputTokens: number,
    cachedInputTokens: number,
    outputTokens: number,
    rate: UsageCostRateDetail | undefined,
  ): void {
    const total = Math.max(0, inputTokens) + Math.max(0, outputTokens)
    if (total === 0) return
    if (!rate) {
      this.unpricedTokens += total
      return
    }
    const cost = computeTokenCostUsdOrCurrency(inputTokens, cachedInputTokens, outputTokens, rate)
    this.amountByCurrency.set(rate.currency, (this.amountByCurrency.get(rate.currency) ?? 0) + cost)
    this.tokensByCurrency.set(rate.currency, (this.tokensByCurrency.get(rate.currency) ?? 0) + total)
    if (this.rateCount === 0) {
      this.singleRate = rate
      this.rateCount = 1
    } else if (
      this.singleRate
      && (this.singleRate.currency !== rate.currency
        || this.singleRate.inputPerMillion !== rate.inputPerMillion
        || this.singleRate.cachedInputPerMillion !== rate.cachedInputPerMillion
        || this.singleRate.outputPerMillion !== rate.outputPerMillion
        || this.singleRate.sourceLabel !== rate.sourceLabel)
    ) {
      this.multipleRates = true
      this.singleRate = undefined
    }
  }

  finalize(): UsageCostEstimate | null {
    if (this.amountByCurrency.size !== 1) return null
    const [primaryCurrency, amount] = [...this.amountByCurrency.entries()][0]!
    const primaryTokens = this.tokensByCurrency.get(primaryCurrency) ?? 0
    const unpriced = this.unpricedTokens
    return {
      amount: Math.round(amount * 1_000_000) / 1_000_000,
      currency: primaryCurrency,
      coverage: unpriced > 0 ? 'partial' : 'full',
      pricedTokens: primaryTokens,
      unpricedTokens: unpriced,
      ...(!this.multipleRates && this.singleRate ? { rate: this.singleRate } : {}),
    }
  }
}

/**
 * Extensible runtime registry allowing model-service platforms / plugins (e.g. `fakemodel`,
 * enterprise gateways) to register platform pricing rules dynamically alongside config-defined rules.
 */
export class PlatformPricingRegistry {
  private readonly sources = new Map<string, readonly UsagePlatformPricingRule[]>()

  register(sourceId: string, rules: readonly UsagePlatformPricingRule[]): () => void {
    this.sources.set(sourceId, [...rules])
    return () => {
      this.sources.delete(sourceId)
    }
  }

  rules(): readonly UsagePlatformPricingRule[] {
    const all: UsagePlatformPricingRule[] = []
    for (const list of this.sources.values()) all.push(...list)
    return all
  }
}

export const GLOBAL_PLATFORM_PRICING_REGISTRY = new PlatformPricingRegistry()

async function statSig(filePath: string): Promise<string | undefined> {
  try {
    const s = await stat(filePath)
    if (!s.isFile()) return undefined
    return `${s.size}:${Math.floor(s.mtimeMs)}`
  } catch {
    return undefined
  }
}

const EMPTY_SETTINGS: UsagePricingSettings = Object.freeze({
  officialOverrides: Object.freeze([]),
  platformRules: Object.freeze([]),
})

/** Reads optional `usagePricing` from `$CORDISX_HOME/config.json` and `$CORDISX_HOME/usage-pricing.json` with mtime caching. */
export class HomeUsagePricingLoader {
  private lastSig = ''
  private cached: UsagePricingSettings = EMPTY_SETTINGS

  constructor(private readonly homeDir: string | undefined) {}

  invalidate(): void {
    this.lastSig = ''
    this.cached = EMPTY_SETTINGS
  }

  async load(): Promise<UsagePricingSettings> {
    if (!this.homeDir) return EMPTY_SETTINGS
    const configPath = path.join(this.homeDir, 'config.json')
    const dedicatedPath = path.join(this.homeDir, 'usage-pricing.json')
    const [configSig, dedicatedSig] = await Promise.all([statSig(configPath), statSig(dedicatedPath)])
    const combinedSig = `${configSig ?? 'none'}|${dedicatedSig ?? 'none'}`
    if (combinedSig === this.lastSig) return this.cached

    const officialOverrides: UsageOfficialPricingOverride[] = []
    const platformRules: UsagePlatformPricingRule[] = []

    if (configSig) {
      try {
        const raw = JSON.parse(await readFile(configPath, 'utf8')) as { usagePricing?: unknown }
        const parsed = normalizeHomeConfigUsagePricing(
          parseHomeConfigUsagePricing(raw?.usagePricing, 'config.usagePricing'),
        )
        officialOverrides.push(...parsed.officialOverrides)
        platformRules.push(...parsed.platformRules)
      } catch {
        // Ignore malformed/unreadable config pricing; usage overview remains available.
      }
    }
    if (dedicatedSig) {
      try {
        const raw = JSON.parse(await readFile(dedicatedPath, 'utf8')) as unknown
        const candidate = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object' && 'rules' in raw
          ? (raw as { rules?: unknown }).rules
          : raw
        const parsed = normalizeHomeConfigUsagePricing(
          parseHomeConfigUsagePricing(candidate, 'usage-pricing.json'),
        )
        officialOverrides.push(...parsed.officialOverrides)
        platformRules.push(...parsed.platformRules)
      } catch {
        // Ignore malformed dedicated pricing file.
      }
    }
    this.lastSig = combinedSig
    this.cached = Object.freeze({
      officialOverrides: Object.freeze(officialOverrides),
      platformRules: Object.freeze(platformRules),
    })
    return this.cached
  }
}
