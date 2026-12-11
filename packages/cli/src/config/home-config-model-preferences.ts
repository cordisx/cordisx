import type { ModelPreferencesMap, ProviderModelPreferences } from '../model-service-contracts.js'
import { record, rejectUnknownKeys } from './home-config-values.js'

export const MODEL_PINNED_FEATURE = 'model-pinned/v1' as const
export const MODEL_FAVORITE_FEATURE = 'model-favorite/v1' as const

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_PROVIDERS = 256
const MAX_MODEL_IDS_PER_LIST = 512
const MAX_MODEL_ID_LENGTH = 512

export function isValidModelPreferencesProviderId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed === value && PROVIDER_ID_PATTERN.test(trimmed) && !FORBIDDEN_KEYS.has(trimmed)
}

function parseModelId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new Error(`${label} must be a valid non-empty model id`)
  }
  return trimmed
}

function parseModelIdList(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of model ids`)
  if (value.length > MAX_MODEL_IDS_PER_LIST) {
    throw new Error(`${label} must contain at most ${MAX_MODEL_IDS_PER_LIST} model ids`)
  }
  const seen = new Set<string>()
  const output: string[] = []
  for (let index = 0; index < value.length; index++) {
    const id = parseModelId(value[index], `${label}[${index}]`)
    if (!seen.has(id)) {
      seen.add(id)
      output.push(id)
    }
  }
  return output.length === 0 ? undefined : Object.freeze(output)
}

export function isEmptyProviderModelPreferences(value: ProviderModelPreferences | undefined): boolean {
  if (value === undefined) return true
  return value.defaultModelId === undefined
    && (value.pinnedModelIds === undefined || value.pinnedModelIds.length === 0)
    && (value.favoriteModelIds === undefined || value.favoriteModelIds.length === 0)
    && (value.hiddenModelIds === undefined || value.hiddenModelIds.length === 0)
}

/**
 * Normalize one provider's preferences with mutual-exclusion semantics between
 * `defaultModelId` and `hiddenModelIds`:
 * - If the current `defaultModelId` was newly added to `hiddenModelIds`, clear `defaultModelId`.
 * - Otherwise, setting `defaultModelId` automatically removes it from `hiddenModelIds`.
 */
export function normalizeProviderModelPreferences(
  input: ProviderModelPreferences,
  previous?: ProviderModelPreferences,
): ProviderModelPreferences {
  let defaultModelId = input.defaultModelId === undefined
    ? undefined
    : parseModelId(input.defaultModelId, 'defaultModelId')
  const pinnedModelIds = parseModelIdList(input.pinnedModelIds, 'pinnedModelIds')
  const favoriteModelIds = parseModelIdList(input.favoriteModelIds, 'favoriteModelIds')
  let hiddenModelIds = parseModelIdList(input.hiddenModelIds, 'hiddenModelIds')

  if (defaultModelId !== undefined && hiddenModelIds !== undefined && hiddenModelIds.includes(defaultModelId)) {
    const previouslyDefault = previous?.defaultModelId === defaultModelId
    const previouslyHidden = previous?.hiddenModelIds?.includes(defaultModelId) === true
    if (previouslyDefault && !previouslyHidden) {
      defaultModelId = undefined
    } else {
      const filtered = hiddenModelIds.filter(id => id !== defaultModelId)
      hiddenModelIds = filtered.length === 0 ? undefined : Object.freeze(filtered)
    }
  }

  return Object.freeze({
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
    ...(pinnedModelIds === undefined ? {} : { pinnedModelIds }),
    ...(favoriteModelIds === undefined ? {} : { favoriteModelIds }),
    ...(hiddenModelIds === undefined ? {} : { hiddenModelIds }),
  })
}

export function parseRawProviderModelPreferences(
  value: unknown,
  label = 'modelPreferences',
): ProviderModelPreferences {
  const entry = record(value, label)
  rejectUnknownKeys(entry, ['defaultModelId', 'pinnedModelIds', 'favoriteModelIds', 'hiddenModelIds'], label)
  const rawDefault = entry.defaultModelId === undefined
    ? undefined
    : parseModelId(entry.defaultModelId, `${label}.defaultModelId`)
  const pinnedModelIds = parseModelIdList(entry.pinnedModelIds, `${label}.pinnedModelIds`)
  const favoriteModelIds = parseModelIdList(entry.favoriteModelIds, `${label}.favoriteModelIds`)
  const hiddenModelIds = parseModelIdList(entry.hiddenModelIds, `${label}.hiddenModelIds`)
  return Object.freeze({
    ...(rawDefault === undefined ? {} : { defaultModelId: rawDefault }),
    ...(pinnedModelIds === undefined ? {} : { pinnedModelIds }),
    ...(favoriteModelIds === undefined ? {} : { favoriteModelIds }),
    ...(hiddenModelIds === undefined ? {} : { hiddenModelIds }),
  })
}

export function parseProviderModelPreferences(
  value: unknown,
  label = 'modelPreferences',
  previous?: ProviderModelPreferences,
): ProviderModelPreferences {
  return normalizeProviderModelPreferences(parseRawProviderModelPreferences(value, label), previous)
}

export function parseHomeConfigModelPreferences(
  value: unknown,
  label = 'config.modelPreferences',
): ModelPreferencesMap | undefined {
  if (value === undefined) return undefined
  const raw = record(value, label)
  const entries = Object.entries(raw)
  if (entries.length > MAX_PROVIDERS) {
    throw new Error(`${label} must contain at most ${MAX_PROVIDERS} providers`)
  }
  const output: Record<string, ProviderModelPreferences> = Object.create(null) as Record<
    string,
    ProviderModelPreferences
  >
  for (const [providerId, rawPrefs] of entries) {
    const trimmedProviderId = providerId.trim()
    if (!isValidModelPreferencesProviderId(trimmedProviderId)) {
      throw new Error(`${label} contains invalid provider id: ${providerId}`)
    }
    const normalized = parseProviderModelPreferences(rawPrefs, `${label}.${trimmedProviderId}`)
    if (!isEmptyProviderModelPreferences(normalized)) {
      output[trimmedProviderId] = normalized
    }
  }
  return Object.keys(output).length === 0 ? undefined : Object.freeze(output)
}

export interface ProjectedProviderModels<T extends { readonly id: string }> {
  readonly models: readonly T[]
  readonly defaultModelId?: string
  readonly pinnedIds: ReadonlySet<string>
  readonly favoriteIds: ReadonlySet<string>
}

/**
 * Filter hidden models, sort visible models (pinned -> favorite -> rest),
 * and resolve the effective `defaultModelId` for one provider.
 */
export function applyProviderModelPreferences<T extends { readonly id: string }>(
  models: readonly T[],
  preferences: ProviderModelPreferences | undefined,
  fallbackDefaultModelId?: string,
): ProjectedProviderModels<T> {
  if (preferences === undefined || isEmptyProviderModelPreferences(preferences)) {
    const defaultModelId = fallbackDefaultModelId !== undefined && models.some(model =>
        model.id === fallbackDefaultModelId
      )
      ? fallbackDefaultModelId
      : undefined
    return {
      models,
      ...(defaultModelId === undefined ? {} : { defaultModelId }),
      pinnedIds: new Set<string>(),
      favoriteIds: new Set<string>(),
    }
  }
  const hiddenSet = new Set(preferences.hiddenModelIds ?? [])
  const visible = hiddenSet.size === 0 ? models : models.filter(model => !hiddenSet.has(model.id))
  const byId = new Map<string, T>()
  for (const model of visible) {
    if (!byId.has(model.id)) byId.set(model.id, model)
  }
  const pinnedOrder = preferences.pinnedModelIds ?? []
  const favoriteOrder = preferences.favoriteModelIds ?? []
  const pinnedIds = new Set<string>()
  const favoriteIds = new Set<string>()
  const placed = new Set<string>()
  const sorted: T[] = []

  for (const id of pinnedOrder) {
    const model = byId.get(id)
    if (model !== undefined) {
      pinnedIds.add(id)
      if (!placed.has(id)) {
        placed.add(id)
        sorted.push(model)
      }
    }
  }
  for (const id of favoriteOrder) {
    const model = byId.get(id)
    if (model !== undefined) {
      favoriteIds.add(id)
      if (!placed.has(id)) {
        placed.add(id)
        sorted.push(model)
      }
    }
  }
  for (const model of visible) {
    if (!placed.has(model.id)) {
      placed.add(model.id)
      sorted.push(model)
    }
  }

  let defaultModelId: string | undefined
  if (preferences.defaultModelId !== undefined && byId.has(preferences.defaultModelId)) {
    defaultModelId = preferences.defaultModelId
  } else if (fallbackDefaultModelId !== undefined && byId.has(fallbackDefaultModelId)) {
    defaultModelId = fallbackDefaultModelId
  } else if (fallbackDefaultModelId !== undefined && sorted.length > 0) {
    defaultModelId = sorted[0]!.id
  }

  return {
    models: sorted,
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
    pinnedIds,
    favoriteIds,
  }
}
