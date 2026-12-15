import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { parseHomeConfigUsagePricing } from '../config/home-config-usage-pricing.js'
import {
  canonicalUsageModelName,
  type UsageCostEstimate,
  type UsageCostRateDetail,
  type UsagePlatformPricingRule,
} from '../usage-overview-contracts.js'

export interface OfficialModelPriceEntry {
  readonly id: string
  readonly label: string
  /** Lowercased exact IDs or prefixes matched against canonical model name (longest match wins). */
  readonly patterns: readonly string[]
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly outputPerMillion: number
}

/**
 * Maintainable built-in public API list pricing (USD per 1M tokens).
 * Unknown/internal/custom models deliberately return `undefined` (never fabricated).
 */
export const OFFICIAL_MODEL_PRICING_CATALOG: readonly OfficialModelPriceEntry[] = Object.freeze([
  // OpenAI
  {
    id: 'openai-gpt-5.4',
    label: 'OpenAI GPT-5.4',
    patterns: ['gpt-5.4'],
    inputPerMillion: 2.5,
    cachedInputPerMillion: 0.25,
    outputPerMillion: 15.0,
  },
  {
    id: 'openai-gpt-5-mini',
    label: 'OpenAI GPT-5 mini',
    patterns: ['gpt-5-mini', 'gpt-5.1-mini', 'gpt-5.2-mini', 'gpt-5.4-mini'],
    inputPerMillion: 0.25,
    cachedInputPerMillion: 0.025,
    outputPerMillion: 2.0,
  },
  {
    id: 'openai-gpt-5-nano',
    label: 'OpenAI GPT-5 nano',
    patterns: ['gpt-5-nano', 'gpt-5.1-nano', 'gpt-5.2-nano', 'gpt-5.4-nano'],
    inputPerMillion: 0.05,
    cachedInputPerMillion: 0.005,
    outputPerMillion: 0.4,
  },
  {
    id: 'openai-gpt-5',
    label: 'OpenAI GPT-5',
    patterns: [
      'gpt-5.3-codex',
      'gpt-5.2-codex',
      'gpt-5.1-codex',
      'gpt-5-codex',
      'gpt-5.3',
      'gpt-5.2',
      'gpt-5.1',
      'gpt-5',
    ],
    inputPerMillion: 1.25,
    cachedInputPerMillion: 0.125,
    outputPerMillion: 10.0,
  },
  {
    id: 'openai-gpt-4.1-mini',
    label: 'OpenAI GPT-4.1 mini',
    patterns: ['gpt-4.1-mini'],
    inputPerMillion: 0.4,
    cachedInputPerMillion: 0.1,
    outputPerMillion: 1.6,
  },
  {
    id: 'openai-gpt-4.1-nano',
    label: 'OpenAI GPT-4.1 nano',
    patterns: ['gpt-4.1-nano'],
    inputPerMillion: 0.1,
    cachedInputPerMillion: 0.025,
    outputPerMillion: 0.4,
  },
  {
    id: 'openai-gpt-4.1',
    label: 'OpenAI GPT-4.1',
    patterns: ['gpt-4.1'],
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.5,
    outputPerMillion: 8.0,
  },
  {
    id: 'openai-gpt-4o-mini',
    label: 'OpenAI GPT-4o mini',
    patterns: ['gpt-4o-mini'],
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.075,
    outputPerMillion: 0.6,
  },
  {
    id: 'openai-gpt-4o',
    label: 'OpenAI GPT-4o',
    patterns: ['gpt-4o'],
    inputPerMillion: 2.5,
    cachedInputPerMillion: 1.25,
    outputPerMillion: 10.0,
  },
  {
    id: 'openai-o3-pro',
    label: 'OpenAI o3-pro',
    patterns: ['o3-pro'],
    inputPerMillion: 20.0,
    cachedInputPerMillion: 5.0,
    outputPerMillion: 80.0,
  },
  {
    id: 'openai-o3-mini',
    label: 'OpenAI o3-mini / o4-mini',
    patterns: ['o3-mini', 'o4-mini'],
    inputPerMillion: 1.1,
    cachedInputPerMillion: 0.275,
    outputPerMillion: 4.4,
  },
  {
    id: 'openai-o3',
    label: 'OpenAI o3',
    patterns: ['o3'],
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.5,
    outputPerMillion: 8.0,
  },

  // Anthropic Claude
  {
    id: 'anthropic-claude-opus-4.5',
    label: 'Anthropic Claude Opus 4.5/4.6',
    patterns: ['claude-opus-4-6', 'claude-opus-4.6', 'claude-opus-4-5', 'claude-opus-4.5'],
    inputPerMillion: 5.0,
    cachedInputPerMillion: 0.5,
    outputPerMillion: 25.0,
  },
  {
    id: 'anthropic-claude-opus-4',
    label: 'Anthropic Claude Opus 4',
    patterns: ['claude-opus-4-1', 'claude-opus-4.1', 'claude-opus-4', 'claude-4-opus'],
    inputPerMillion: 15.0,
    cachedInputPerMillion: 1.5,
    outputPerMillion: 75.0,
  },
  {
    id: 'anthropic-claude-sonnet',
    label: 'Anthropic Claude Sonnet',
    patterns: [
      'claude-sonnet-4-6',
      'claude-sonnet-4.6',
      'claude-sonnet-4-5',
      'claude-sonnet-4.5',
      'claude-sonnet-4',
      'claude-4-sonnet',
      'claude-3-7-sonnet',
      'claude-3.7-sonnet',
      'claude-3-5-sonnet',
      'claude-3.5-sonnet',
    ],
    inputPerMillion: 3.0,
    cachedInputPerMillion: 0.3,
    outputPerMillion: 15.0,
  },
  {
    id: 'anthropic-claude-haiku-4.5',
    label: 'Anthropic Claude Haiku 4.5',
    patterns: ['claude-haiku-4-5', 'claude-haiku-4.5'],
    inputPerMillion: 1.0,
    cachedInputPerMillion: 0.1,
    outputPerMillion: 5.0,
  },
  {
    id: 'anthropic-claude-haiku-3.5',
    label: 'Anthropic Claude Haiku 3.5',
    patterns: ['claude-3-5-haiku', 'claude-3.5-haiku', 'claude-3-haiku'],
    inputPerMillion: 0.8,
    cachedInputPerMillion: 0.08,
    outputPerMillion: 4.0,
  },

  // Google Gemini
  {
    id: 'google-gemini-2.5-pro',
    label: 'Google Gemini 2.5 Pro',
    patterns: ['gemini-2.5-pro'],
    inputPerMillion: 1.25,
    cachedInputPerMillion: 0.125,
    outputPerMillion: 10.0,
  },
  {
    id: 'google-gemini-2.5-flash-lite',
    label: 'Google Gemini 2.5 Flash-Lite',
    patterns: ['gemini-2.5-flash-lite'],
    inputPerMillion: 0.1,
    cachedInputPerMillion: 0.01,
    outputPerMillion: 0.4,
  },
  {
    id: 'google-gemini-2.5-flash',
    label: 'Google Gemini 2.5 Flash',
    patterns: ['gemini-2.5-flash'],
    inputPerMillion: 0.3,
    cachedInputPerMillion: 0.03,
    outputPerMillion: 2.5,
  },
  {
    id: 'google-gemini-2.0-flash-lite',
    label: 'Google Gemini 2.0 Flash-Lite',
    patterns: ['gemini-2.0-flash-lite'],
    inputPerMillion: 0.075,
    cachedInputPerMillion: 0.019,
    outputPerMillion: 0.3,
  },
  {
    id: 'google-gemini-2.0-flash',
    label: 'Google Gemini 2.0 Flash',
    patterns: ['gemini-2.0-flash'],
    inputPerMillion: 0.1,
    cachedInputPerMillion: 0.025,
    outputPerMillion: 0.4,
  },

  // DeepSeek
  {
    id: 'deepseek-r1',
    label: 'DeepSeek Reasoner (R1)',
    patterns: ['deepseek-reasoner', 'deepseek-r1'],
    inputPerMillion: 0.55,
    cachedInputPerMillion: 0.14,
    outputPerMillion: 2.19,
  },
  {
    id: 'deepseek-v3',
    label: 'DeepSeek Chat (V3)',
    patterns: ['deepseek-chat', 'deepseek-v3'],
    inputPerMillion: 0.27,
    cachedInputPerMillion: 0.07,
    outputPerMillion: 1.1,
  },
])

function stripTrailingDateVersion(name: string): string {
  return name.replace(/(?:-20\d{6}|-20\d{2}-\d{2}-\d{2}|-latest|-preview(?:-\d{2}-\d{2})?)$/u, '')
}

function matchesModelPrefix(candidate: string, pattern: string): boolean {
  if (candidate === pattern) return true
  if (!candidate.startsWith(pattern)) return false
  const next = candidate[pattern.length]
  return next === '-' || next === '.' || next === '_' || next === '@'
}

export function lookupOfficialModelPricing(rawModel: string): UsageCostRateDetail | undefined {
  const canonical = canonicalUsageModelName(rawModel).name.toLowerCase()
  if (!canonical || canonical === 'unknown') return undefined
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
    currency: 'USD',
    inputPerMillion: best.entry.inputPerMillion,
    cachedInputPerMillion: best.entry.cachedInputPerMillion,
    outputPerMillion: best.entry.outputPerMillion,
    sourceLabel: best.entry.label,
  }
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
      coverage: unpriced === 0 ? 'full' : 'partial',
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

/** Reads optional `usagePricing` from `$CORDISX_HOME/usage-pricing.json` and `$CORDISX_HOME/config.json` with mtime caching. */
export class HomeUsagePricingLoader {
  private lastSig = ''
  private cached: readonly UsagePlatformPricingRule[] = []

  constructor(private readonly homeDir: string | undefined) {}

  async load(): Promise<readonly UsagePlatformPricingRule[]> {
    if (!this.homeDir) return []
    const configPath = path.join(this.homeDir, 'config.json')
    const dedicatedPath = path.join(this.homeDir, 'usage-pricing.json')
    const [configSig, dedicatedSig] = await Promise.all([statSig(configPath), statSig(dedicatedPath)])
    const combinedSig = `${configSig ?? 'none'}|${dedicatedSig ?? 'none'}`
    if (combinedSig === this.lastSig) return this.cached

    const rules: UsagePlatformPricingRule[] = []
    if (configSig) {
      try {
        const raw = JSON.parse(await readFile(configPath, 'utf8')) as { usagePricing?: unknown }
        const parsed = parseHomeConfigUsagePricing(raw?.usagePricing, 'config.usagePricing')
        if (parsed) rules.push(...parsed)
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
          : undefined
        const parsed = parseHomeConfigUsagePricing(candidate, 'usage-pricing.json')
        if (parsed) rules.push(...parsed)
      } catch {
        // Ignore malformed dedicated pricing file.
      }
    }
    this.lastSig = combinedSig
    this.cached = rules
    return rules
  }
}
