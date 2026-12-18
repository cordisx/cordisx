import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { isValidModelPreferencesProviderId } from './home-config-model-preferences.js'
import type { LayeredConfigNamespaceSpec } from './layered-config.js'

const SAFE_PREF_ID = /^[\w@][\w@.:/-]{0,159}$/u
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_CONVERSATIONS_GROUP_MODES = new Set(['custom', 'project', 'model', 'runtime', 'tag'])
const VALID_STATUS_DOCK_KEYS = new Set([
  'version',
  'hiddenIds',
  'topLeftOrder',
  'topRightOrder',
  'bottomLeftOrder',
  'bottomRightOrder',
  'leftOrder',
  'rightOrder',
  'topCollapsed',
  'bottomCollapsed',
  'defaultTopCollapsed',
  'defaultBottomCollapsed',
])
const VALID_PROVIDER_PREF_KEYS = new Set([
  'defaultModelId',
  'pinnedModelIds',
  'favoriteModelIds',
  'hiddenModelIds',
])

function isSafeText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !CONTROL_CHAR_PATTERN.test(value)
}

function normalizeTrimmedText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isStringArray(value: unknown, maxItems = 64): value is readonly string[] {
  return Array.isArray(value)
    && value.length <= maxItems
    && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 160 && SAFE_PREF_ID.test(item))
}

function normalizeStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([])
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !SAFE_PREF_ID.test(item) || seen.has(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length >= 64) break
  }
  return Object.freeze(result)
}

function isModelIdList(value: unknown, maxItems = 256): value is readonly string[] {
  return Array.isArray(value)
    && value.length <= maxItems
    && value.every(item =>
      typeof item === 'string' && item.trim().length > 0 && item.length <= 512 && !CONTROL_CHAR_PATTERN.test(item)
    )
}

function normalizeModelIdList(value: unknown, maxItems = 256): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string' || CONTROL_CHAR_PATTERN.test(raw)) continue
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > 512 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= maxItems) break
  }
  return result.length > 0 ? Object.freeze(result) : undefined
}

function isValidProviderPreferencesMap(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > 64) return false
  for (const [providerId, rawEntry] of entries) {
    if (FORBIDDEN_OBJECT_KEYS.has(providerId) || !isValidModelPreferencesProviderId(providerId)) return false
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return false
    const record = rawEntry as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key) || !VALID_PROVIDER_PREF_KEYS.has(key)) return false
    }
    if (
      record.defaultModelId !== undefined
      && (!isSafeText(record.defaultModelId, 512) || record.defaultModelId.trim().length === 0)
    ) {
      return false
    }
    if (record.pinnedModelIds !== undefined && !isModelIdList(record.pinnedModelIds)) return false
    if (record.favoriteModelIds !== undefined && !isModelIdList(record.favoriteModelIds)) return false
    if (record.hiddenModelIds !== undefined && !isModelIdList(record.hiddenModelIds)) return false
  }
  return true
}

function normalizeProviderPreferencesMap(value: unknown): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return Object.freeze({})
  const out: Record<string, Readonly<Record<string, unknown>>> = Object.create(null) as Record<
    string,
    Readonly<Record<string, unknown>>
  >
  for (const [providerId, rawEntry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(providerId) || !isValidModelPreferencesProviderId(providerId)) continue
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const record = rawEntry as Record<string, unknown>
    const defaultModelId =
      typeof record.defaultModelId === 'string' && !CONTROL_CHAR_PATTERN.test(record.defaultModelId)
        ? record.defaultModelId.trim() || undefined
        : undefined
    const pinnedModelIds = normalizeModelIdList(record.pinnedModelIds)
    const favoriteModelIds = normalizeModelIdList(record.favoriteModelIds)
    const rawHidden = normalizeModelIdList(record.hiddenModelIds)
    const hiddenFiltered = defaultModelId && rawHidden
      ? rawHidden.filter(id => id !== defaultModelId)
      : rawHidden
    const hiddenModelIds = hiddenFiltered && hiddenFiltered.length > 0 ? Object.freeze(hiddenFiltered) : undefined
    if (!defaultModelId && !pinnedModelIds && !favoriteModelIds && !hiddenModelIds) continue
    out[providerId] = Object.freeze({
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(pinnedModelIds ? { pinnedModelIds } : {}),
      ...(favoriteModelIds ? { favoriteModelIds } : {}),
      ...(hiddenModelIds ? { hiddenModelIds } : {}),
    })
  }
  return Object.freeze({ ...out })
}

export interface ConversationsStatusDockLayoutValue {
  readonly version: 2
  readonly hiddenIds: readonly string[]
  readonly topLeftOrder: readonly string[]
  readonly topRightOrder: readonly string[]
  readonly bottomLeftOrder: readonly string[]
  readonly bottomRightOrder: readonly string[]
  readonly topCollapsed?: boolean
  readonly bottomCollapsed?: boolean
  readonly defaultTopCollapsed?: boolean
  readonly defaultBottomCollapsed?: boolean
}

export const DEFAULT_CONVERSATIONS_STATUS_DOCK_LAYOUT: ConversationsStatusDockLayoutValue = Object.freeze({
  version: 2,
  hiddenIds: Object.freeze([] as readonly string[]),
  topLeftOrder: Object.freeze([] as readonly string[]),
  topRightOrder: Object.freeze([] as readonly string[]),
  bottomLeftOrder: Object.freeze([] as readonly string[]),
  bottomRightOrder: Object.freeze([] as readonly string[]),
})

function isValidStatusDockLayout(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !VALID_STATUS_DOCK_KEYS.has(key)) return false
  }
  if (record.version !== undefined && record.version !== 1 && record.version !== 2) return false
  for (
    const arrayKey of [
      'hiddenIds',
      'topLeftOrder',
      'topRightOrder',
      'bottomLeftOrder',
      'bottomRightOrder',
      'leftOrder',
      'rightOrder',
    ]
  ) {
    if (record[arrayKey] !== undefined && !isStringArray(record[arrayKey])) return false
  }
  for (const boolKey of ['topCollapsed', 'bottomCollapsed', 'defaultTopCollapsed', 'defaultBottomCollapsed']) {
    if (record[boolKey] !== undefined && typeof record[boolKey] !== 'boolean') return false
  }
  return true
}

function normalizeStatusDockLayout(value: unknown): ConversationsStatusDockLayoutValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return DEFAULT_CONVERSATIONS_STATUS_DOCK_LAYOUT
  }
  const record = value as Record<string, unknown>
  const hasV2Zones = Object.hasOwn(record, 'topLeftOrder')
    || Object.hasOwn(record, 'topRightOrder')
    || Object.hasOwn(record, 'bottomLeftOrder')
    || Object.hasOwn(record, 'bottomRightOrder')
  const claimed = new Set<string>()
  const takeUnique = (raw: unknown): readonly string[] => {
    const cleaned = normalizeStringArray(raw)
    const out: string[] = []
    for (const id of cleaned) {
      if (claimed.has(id)) continue
      claimed.add(id)
      out.push(id)
    }
    return Object.freeze(out)
  }
  const topLeftOrder = takeUnique(hasV2Zones ? record.topLeftOrder : record.leftOrder)
  const topRightOrder = takeUnique(hasV2Zones ? record.topRightOrder : record.rightOrder)
  const bottomLeftOrder = hasV2Zones ? takeUnique(record.bottomLeftOrder) : Object.freeze([])
  const bottomRightOrder = hasV2Zones ? takeUnique(record.bottomRightOrder) : Object.freeze([])
  return Object.freeze({
    version: 2,
    hiddenIds: normalizeStringArray(record.hiddenIds),
    topLeftOrder,
    topRightOrder,
    bottomLeftOrder,
    bottomRightOrder,
    ...(typeof record.topCollapsed === 'boolean' ? { topCollapsed: record.topCollapsed } : {}),
    ...(typeof record.bottomCollapsed === 'boolean' ? { bottomCollapsed: record.bottomCollapsed } : {}),
    ...(typeof record.defaultTopCollapsed === 'boolean' ? { defaultTopCollapsed: record.defaultTopCollapsed } : {}),
    ...(typeof record.defaultBottomCollapsed === 'boolean'
      ? { defaultBottomCollapsed: record.defaultBottomCollapsed }
      : {}),
  })
}

/**
 * Canonical Host model preferences namespace (`host.model-preferences`).
 * Resolves personal/team/platform default provider, model, reasoning effort, fast mode,
 * and per-provider model preferences (`default -> platform -> [team] -> user`).
 */
export const HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'host.model-preferences',
  keys: Object.freeze({
    defaultProvider: Object.freeze({
      defaultValue: '',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isSafeText(value, 128),
      normalize: normalizeTrimmedText,
    }),
    defaultModel: Object.freeze({
      defaultValue: '',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isSafeText(value, 256),
      normalize: normalizeTrimmedText,
    }),
    defaultEffort: Object.freeze({
      defaultValue: '',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => value === '' || isModelReasoningEffort(value),
      normalize: (value: unknown) => (isModelReasoningEffort(value) ? value : ''),
    }),
    fastMode: Object.freeze({
      defaultValue: false,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    providerPreferences: Object.freeze({
      defaultValue: Object.freeze({} as Readonly<Record<string, Readonly<Record<string, unknown>>>>),
      scope: 'user-overridable' as const,
      validate: isValidProviderPreferencesMap,
      normalize: normalizeProviderPreferencesMap,
    }),
  }),
})

/**
 * Canonical Conversations UI preferences namespace (`conversations.ui`).
 * Backed by the authenticated layered config engine so every logged-in user gets
 * persistent personal preferences while respecting platform defaults and `lockedKeys`.
 */
export const CONVERSATIONS_UI_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'conversations.ui',
  keys: Object.freeze({
    defaultTopCollapsed: Object.freeze({
      defaultValue: false,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    defaultBottomCollapsed: Object.freeze({
      defaultValue: false,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    groupMode: Object.freeze({
      defaultValue: 'custom',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'string' && VALID_CONVERSATIONS_GROUP_MODES.has(value),
    }),
    defaultCollapsed: Object.freeze({
      defaultValue: false,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    listCollapsed: Object.freeze({
      defaultValue: false,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    showSessionTimeline: Object.freeze({
      defaultValue: true,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    statusDockLayout: Object.freeze({
      defaultValue: DEFAULT_CONVERSATIONS_STATUS_DOCK_LAYOUT,
      scope: 'user-overridable' as const,
      validate: isValidStatusDockLayout,
      normalize: normalizeStatusDockLayout,
    }),
    defaultCloneDir: Object.freeze({
      defaultValue: '~/Projects',
      scope: 'user-overridable' as const,
      validate: (value: unknown) =>
        typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && !/[\r\n\0]/u.test(value),
      normalize: (value: unknown) =>
        typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && !/[\r\n\0]/u.test(value)
          ? value.trim()
          : '~/Projects',
    }),
  }),
})
