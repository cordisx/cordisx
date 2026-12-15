import type { UsagePlatformPricingRule } from '../usage-overview-contracts.js'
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

export function parseUsagePlatformPricingRule(value: unknown, label: string): UsagePlatformPricingRule {
  const item = record(value, label)
  rejectUnknownKeys(item, RULE_KEYS, label)

  const id = item.id === undefined ? undefined : nonEmptyString(item.id, `${label}.id`)
  const ruleLabel = item.label === undefined ? undefined : nonEmptyString(item.label, `${label}.label`)
  const providerId = item.providerId === undefined ? undefined : nonEmptyString(item.providerId, `${label}.providerId`)
  const modelPattern = item.modelPattern === undefined
    ? undefined
    : nonEmptyString(item.modelPattern, `${label}.modelPattern`)

  let currency: string | undefined
  if (item.currency !== undefined) {
    const rawCurrency = nonEmptyString(item.currency, `${label}.currency`).toUpperCase()
    if (!CURRENCY_RE.test(rawCurrency)) {
      throw new Error(`${label}.currency must be a valid uppercase currency code (e.g. USD, CNY)`)
    }
    currency = rawCurrency
  }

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

export function parseHomeConfigUsagePricing(
  value: unknown,
  label = 'config.usagePricing',
): readonly UsagePlatformPricingRule[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  if (value.length > 512) throw new Error(`${label} exceeds maximum of 512 rules`)
  return Object.freeze(value.map((entry, index) => parseUsagePlatformPricingRule(entry, `${label}[${index}]`)))
}
