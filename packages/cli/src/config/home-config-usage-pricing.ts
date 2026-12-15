import type {
  HomeConfigUsagePricing,
  UsageOfficialPricingOverride,
  UsagePlatformPricingRule,
  UsagePricingSettings,
} from '../usage-overview-contracts.js'
import { nonEmptyString, record, rejectUnknownKeys } from './home-config-values.js'

const RULE_KEYS = [
  'id',
  'label',
  'providerId',
  'modelPattern',
  'currency',
  'inputPerMillion',
  'cachedInputPerMillion',
  'outputPerMillion',
  'multiplier',
] as const

const OVERRIDE_KEYS = [
  'id',
  'modelPattern',
  'label',
  'mode',
  'aliasCatalogId',
  'currency',
  'inputPerMillion',
  'cachedInputPerMillion',
  'outputPerMillion',
] as const

const USAGE_PRICING_OBJECT_KEYS = ['officialOverrides', 'platformRules'] as const

const CURRENCY_RE = /^[A-Z]{3,8}$/u

function nonNegRate(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000) {
    throw new Error(`${label} must be a non-negative finite number`)
  }
  return value
}

function positiveMultiplier(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000) {
    throw new Error(`${label} must be a finite number between 0 and 1000`)
  }
  return value
}

function parseCurrency(value: unknown, label: string): string {
  const rawCurrency = nonEmptyString(value, label).toUpperCase()
  if (!CURRENCY_RE.test(rawCurrency)) {
    throw new Error(`${label} must be a valid uppercase currency code (e.g. USD, CNY)`)
  }
  return rawCurrency
}

export function parseUsagePlatformPricingRule(value: unknown, label: string): UsagePlatformPricingRule {
  const item = record(value, label)
  rejectUnknownKeys(item, RULE_KEYS, label)

  const id = item.id === undefined ? undefined : nonEmptyString(item.id, `${label}.id`)
  const ruleLabel = item.label === undefined ? undefined : nonEmptyString(item.label, `${label}.label`)
  const providerId = item.providerId === undefined ? undefined : nonEmptyString(item.providerId, `${label}.providerId`)
  const modelPattern = item.modelPattern === undefined
    ? undefined
    : nonEmptyString(item.modelPattern, `${label}.modelPattern`)
  const currency = item.currency === undefined ? undefined : parseCurrency(item.currency, `${label}.currency`)

  const inputPerMillion = item.inputPerMillion === undefined
    ? undefined
    : nonNegRate(item.inputPerMillion, `${label}.inputPerMillion`)
  const cachedInputPerMillion = item.cachedInputPerMillion === undefined
    ? undefined
    : nonNegRate(item.cachedInputPerMillion, `${label}.cachedInputPerMillion`)
  const outputPerMillion = item.outputPerMillion === undefined
    ? undefined
    : nonNegRate(item.outputPerMillion, `${label}.outputPerMillion`)
  const multiplier = item.multiplier === undefined
    ? undefined
    : positiveMultiplier(item.multiplier, `${label}.multiplier`)

  const hasExplicitRates = inputPerMillion !== undefined || outputPerMillion !== undefined
  if (hasExplicitRates && (inputPerMillion === undefined || outputPerMillion === undefined)) {
    throw new Error(`${label} must specify both inputPerMillion and outputPerMillion when using explicit rates`)
  }
  if (!hasExplicitRates && multiplier === undefined) {
    throw new Error(`${label} must specify either (inputPerMillion, outputPerMillion) or multiplier`)
  }

  return Object.freeze({
    ...(id !== undefined ? { id } : {}),
    ...(ruleLabel !== undefined ? { label: ruleLabel } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelPattern !== undefined ? { modelPattern } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
    ...(cachedInputPerMillion !== undefined ? { cachedInputPerMillion } : {}),
    ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
    ...(multiplier !== undefined ? { multiplier } : {}),
  })
}

export function parseUsageOfficialPricingOverride(value: unknown, label: string): UsageOfficialPricingOverride {
  const item = record(value, label)
  rejectUnknownKeys(item, OVERRIDE_KEYS, label)

  const id = nonEmptyString(item.id, `${label}.id`)
  const modelPattern = nonEmptyString(item.modelPattern, `${label}.modelPattern`)
  const overrideLabel = item.label === undefined ? undefined : nonEmptyString(item.label, `${label}.label`)
  const mode = item.mode
  if (mode !== 'alias' && mode !== 'custom') {
    throw new Error(`${label}.mode must be "alias" or "custom"`)
  }

  if (mode === 'alias') {
    const aliasCatalogId = nonEmptyString(item.aliasCatalogId, `${label}.aliasCatalogId`)
    if (
      item.inputPerMillion !== undefined
      || item.cachedInputPerMillion !== undefined
      || item.outputPerMillion !== undefined
    ) {
      throw new Error(`${label} must not specify explicit rates when mode is "alias"`)
    }
    return Object.freeze({
      id,
      modelPattern,
      ...(overrideLabel !== undefined ? { label: overrideLabel } : {}),
      mode: 'alias' as const,
      aliasCatalogId,
    })
  }

  const currency = item.currency === undefined ? 'USD' : parseCurrency(item.currency, `${label}.currency`)
  const inputPerMillion = nonNegRate(item.inputPerMillion, `${label}.inputPerMillion`)
  const outputPerMillion = nonNegRate(item.outputPerMillion, `${label}.outputPerMillion`)
  const cachedInputPerMillion = item.cachedInputPerMillion === undefined
    ? undefined
    : nonNegRate(item.cachedInputPerMillion, `${label}.cachedInputPerMillion`)

  return Object.freeze({
    id,
    modelPattern,
    ...(overrideLabel !== undefined ? { label: overrideLabel } : {}),
    mode: 'custom' as const,
    currency,
    inputPerMillion,
    ...(cachedInputPerMillion !== undefined ? { cachedInputPerMillion } : {}),
    outputPerMillion,
  })
}

export function parseUsagePricingSettings(value: unknown, label = 'usagePricing'): UsagePricingSettings {
  const obj = record(value, label)
  rejectUnknownKeys(obj, USAGE_PRICING_OBJECT_KEYS, label)

  const rawOverrides = obj.officialOverrides ?? []
  if (!Array.isArray(rawOverrides)) throw new Error(`${label}.officialOverrides must be an array`)
  if (rawOverrides.length > 512) throw new Error(`${label}.officialOverrides exceeds maximum of 512 overrides`)

  const rawRules = obj.platformRules ?? []
  if (!Array.isArray(rawRules)) throw new Error(`${label}.platformRules must be an array`)
  if (rawRules.length > 512) throw new Error(`${label}.platformRules exceeds maximum of 512 rules`)

  return Object.freeze({
    officialOverrides: Object.freeze(
      rawOverrides.map((entry, index) =>
        parseUsageOfficialPricingOverride(entry, `${label}.officialOverrides[${index}]`)
      ),
    ),
    platformRules: Object.freeze(
      rawRules.map((entry, index) => parseUsagePlatformPricingRule(entry, `${label}.platformRules[${index}]`)),
    ),
  })
}

export function parseHomeConfigUsagePricing(
  value: unknown,
  label = 'config.usagePricing',
): HomeConfigUsagePricing | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    if (value.length > 512) throw new Error(`${label} exceeds maximum of 512 rules`)
    return Object.freeze(value.map((entry, index) => parseUsagePlatformPricingRule(entry, `${label}[${index}]`)))
  }
  const settings = parseUsagePricingSettings(value, label)
  return Object.freeze({
    ...(settings.officialOverrides.length > 0 ? { officialOverrides: settings.officialOverrides } : {}),
    ...(settings.platformRules.length > 0 ? { platformRules: settings.platformRules } : {}),
  })
}

export function normalizeHomeConfigUsagePricing(
  value: HomeConfigUsagePricing | undefined,
): UsagePricingSettings {
  if (value === undefined) {
    return Object.freeze({ officialOverrides: Object.freeze([]), platformRules: Object.freeze([]) })
  }
  if (Array.isArray(value)) {
    return Object.freeze({ officialOverrides: Object.freeze([]), platformRules: value })
  }
  const obj = value as {
    readonly officialOverrides?: readonly UsageOfficialPricingOverride[]
    readonly platformRules?: readonly UsagePlatformPricingRule[]
  }
  return Object.freeze({
    officialOverrides: obj.officialOverrides ?? Object.freeze([]),
    platformRules: obj.platformRules ?? Object.freeze([]),
  })
}
