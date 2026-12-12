import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ModelPreferencesMap,
  ModelPreferencesReadResult,
  ModelPreferencesSaveRequest,
  ModelPreferencesSaveResult,
  ProviderModelPreferences,
} from '../../../../model-service-contracts.js'

export type {
  ModelPreferencesMap,
  ModelPreferencesReadResult,
  ModelPreferencesSaveRequest,
  ModelPreferencesSaveResult,
  ProviderModelPreferences,
}

export interface ModelPreferencesClient {
  readonly modelPreferencesRead?: () => Promise<ModelPreferencesReadResult>
  readonly modelPreferencesSave?: (request: ModelPreferencesSaveRequest) => Promise<ModelPreferencesSaveResult>
}

export interface ProviderModelPreferencesHandle {
  readonly available: boolean
  readonly canMutate: boolean
  readonly saving: boolean
  readonly preferences: ProviderModelPreferences
  readonly setDefault: (modelId: string) => Promise<void>
  readonly togglePin: (modelId: string) => Promise<void>
  readonly toggleFavorite: (modelId: string) => Promise<void>
  readonly toggleHide: (modelId: string) => Promise<void>
}

export interface ModelPreferencesController {
  readonly available: boolean
  readonly ready: boolean
  readonly canMutate: boolean
  readonly saving: boolean
  readonly revision: number
  readonly preferences: ModelPreferencesMap
  readonly error?: string | undefined
  readonly clearError: () => void
  readonly reload: () => Promise<void>
  readonly forProvider: (providerId: string) => ProviderModelPreferencesHandle
}

const EMPTY_PROVIDER_PREFS: ProviderModelPreferences = Object.freeze({})

function dedupeIds(values: readonly string[] | undefined): readonly string[] {
  if (!values || values.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export function normalizeProviderModelPreferences(
  input: ProviderModelPreferences | undefined,
): ProviderModelPreferences {
  if (!input) return EMPTY_PROVIDER_PREFS
  const defaultModelId = input.defaultModelId?.trim() || undefined
  const pinnedModelIds = dedupeIds(input.pinnedModelIds)
  const favoriteModelIds = dedupeIds(input.favoriteModelIds)
  const hiddenModelIds = dedupeIds(input.hiddenModelIds).filter(id => id !== defaultModelId)
  return {
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
    ...(pinnedModelIds.length === 0 ? {} : { pinnedModelIds }),
    ...(favoriteModelIds.length === 0 ? {} : { favoriteModelIds }),
    ...(hiddenModelIds.length === 0 ? {} : { hiddenModelIds }),
  }
}

export function isEmptyProviderModelPreferences(prefs: ProviderModelPreferences): boolean {
  return prefs.defaultModelId === undefined
    && (prefs.pinnedModelIds === undefined || prefs.pinnedModelIds.length === 0)
    && (prefs.favoriteModelIds === undefined || prefs.favoriteModelIds.length === 0)
    && (prefs.hiddenModelIds === undefined || prefs.hiddenModelIds.length === 0)
}

export function hasModelPreferencesClient(value: unknown): value is ModelPreferencesClient {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.modelPreferencesRead === 'function' || typeof record.modelPreferencesSave === 'function'
}

export function resolveModelPreferencesClient(
  ...candidates: readonly unknown[]
): ModelPreferencesClient | undefined {
  for (const candidate of candidates) {
    if (hasModelPreferencesClient(candidate)) return candidate
  }
  return undefined
}

export function partitionAndOrderModels<T>(
  models: readonly T[],
  getId: (item: T) => string,
  prefs: ProviderModelPreferences | undefined,
): { readonly visible: readonly T[]; readonly hidden: readonly T[] } {
  if (!prefs) return { visible: models, hidden: [] }
  const hiddenSet = new Set(prefs.hiddenModelIds ?? [])
  const pinnedOrder = new Map<string, number>()
  for (const [index, id] of (prefs.pinnedModelIds ?? []).entries()) {
    if (!pinnedOrder.has(id)) pinnedOrder.set(id, index)
  }
  const favoriteOrder = new Map<string, number>()
  for (const [index, id] of (prefs.favoriteModelIds ?? []).entries()) {
    if (!favoriteOrder.has(id)) favoriteOrder.set(id, index)
  }

  const visibleWithMeta: { readonly item: T; readonly id: string; readonly originalIndex: number }[] = []
  const hidden: T[] = []
  for (const [index, item] of models.entries()) {
    const id = getId(item)
    if (hiddenSet.has(id)) {
      hidden.push(item)
    } else {
      visibleWithMeta.push({ item, id, originalIndex: index })
    }
  }

  if (pinnedOrder.size === 0 && favoriteOrder.size === 0) {
    return { visible: visibleWithMeta.map(entry => entry.item), hidden }
  }

  visibleWithMeta.sort((a, b) => {
    const aPinned = pinnedOrder.get(a.id)
    const bPinned = pinnedOrder.get(b.id)
    if (aPinned !== undefined && bPinned !== undefined) return aPinned - bPinned
    if (aPinned !== undefined) return -1
    if (bPinned !== undefined) return 1

    const aFav = favoriteOrder.get(a.id)
    const bFav = favoriteOrder.get(b.id)
    if (aFav !== undefined && bFav !== undefined) return aFav - bFav
    if (aFav !== undefined) return -1
    if (bFav !== undefined) return 1

    return a.originalIndex - b.originalIndex
  })

  return {
    visible: visibleWithMeta.map(entry => entry.item),
    hidden,
  }
}

export function resolveEffectiveDefaultModelId(
  providerDefaultModelId: string | undefined,
  prefs: ProviderModelPreferences | undefined,
  availableModelIds: ReadonlySet<string>,
): string | undefined {
  const hiddenSet = new Set(prefs?.hiddenModelIds ?? [])
  const configured = prefs?.defaultModelId?.trim()
  if (configured && availableModelIds.has(configured) && !hiddenSet.has(configured)) {
    return configured
  }
  const fallback = providerDefaultModelId?.trim()
  if (fallback && availableModelIds.has(fallback) && !hiddenSet.has(fallback)) {
    return fallback
  }
  return undefined
}

function toggleInList(list: readonly string[] | undefined, target: string): readonly string[] {
  const current = dedupeIds(list)
  if (current.includes(target)) return current.filter(item => item !== target)
  return [...current, target]
}

function withProviderPrefs(
  map: ModelPreferencesMap,
  providerId: string,
  prefs: ProviderModelPreferences,
): ModelPreferencesMap {
  const normalized = normalizeProviderModelPreferences(prefs)
  if (isEmptyProviderModelPreferences(normalized)) {
    if (!(providerId in map)) return map
    const next = { ...map }
    delete next[providerId]
    return next
  }
  return { ...map, [providerId]: normalized }
}

export function useModelPreferences(options: {
  readonly client: ModelPreferencesClient | undefined
  readonly locale?: string | undefined
  readonly onMutated?: (() => void) | undefined
}): ModelPreferencesController {
  const { client, locale = 'en', onMutated } = options
  const [preferences, setPreferences] = useState<ModelPreferencesMap>({})
  const [revision, setRevision] = useState(0)
  const [ready, setReady] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const preferencesRef = useRef<ModelPreferencesMap>(preferences)
  const revisionRef = useRef(revision)
  const confirmedPreferencesRef = useRef<ModelPreferencesMap>(preferences)
  const onMutatedRef = useRef(onMutated)
  const readSequence = useRef(0)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  const mountedRef = useRef(true)

  preferencesRef.current = preferences
  revisionRef.current = revision
  onMutatedRef.current = onMutated

  const clearError = useCallback(() => setError(undefined), [])

  const formatSaveFailure = useCallback(
    (result: ModelPreferencesSaveResult, caught?: unknown): string => {
      if (typeof result.message === 'string' && result.message.trim().length > 0) return result.message.trim()
      if (caught instanceof Error && caught.message.trim().length > 0) return caught.message.trim()
      const zh = locale.toLowerCase().startsWith('zh')
      if (result.status === 'invalid') {
        return zh ? '模型偏好设置无效，未能保存。' : 'Invalid model preference change. Nothing was saved.'
      }
      if (result.status === 'conflict') {
        return zh ? '模型偏好已在其他位置更新，请重试。' : 'Model preferences changed elsewhere. Please retry.'
      }
      return zh ? '无法保存模型偏好设置，请稍后重试。' : 'Failed to save model preferences. Please try again.'
    },
    [locale],
  )

  const hasRead = typeof client?.modelPreferencesRead === 'function'
  const hasSave = typeof client?.modelPreferencesSave === 'function'
  const available = hasRead ? ready : hasSave

  const reload = useCallback(async () => {
    if (!client?.modelPreferencesRead) {
      if (mountedRef.current) {
        setReady(hasSave)
      }
      return
    }
    const sequence = ++readSequence.current
    let result: ModelPreferencesReadResult
    try {
      result = await client.modelPreferencesRead()
    } catch {
      result = { status: 'unavailable', revision: revisionRef.current, preferences: confirmedPreferencesRef.current }
    }
    if (!mountedRef.current || sequence !== readSequence.current) return
    if (result.status === 'ok') {
      confirmedPreferencesRef.current = result.preferences
      preferencesRef.current = result.preferences
      revisionRef.current = result.revision
      setPreferences(result.preferences)
      setRevision(result.revision)
      setReady(true)
    } else {
      setReady(false)
    }
  }, [client, hasSave])

  useEffect(() => {
    mountedRef.current = true
    void reload()
    return () => {
      mountedRef.current = false
      readSequence.current++
    }
  }, [reload])

  const mutateProvider = useCallback(
    (
      providerId: string,
      updater: (current: ProviderModelPreferences) => ProviderModelPreferences,
    ): Promise<void> => {
      if (typeof client?.modelPreferencesSave !== 'function') return Promise.resolve()

      const run = async () => {
        if (!mountedRef.current) return
        setSaving(true)
        setError(undefined)
        try {
          const baseMap = preferencesRef.current
          const current = baseMap[providerId] ?? EMPTY_PROVIDER_PREFS
          const nextProvider = normalizeProviderModelPreferences(updater(current))
          const optimisticMap = withProviderPrefs(baseMap, providerId, nextProvider)
          preferencesRef.current = optimisticMap
          setPreferences(optimisticMap)

          let result: ModelPreferencesSaveResult
          let caughtError: unknown
          try {
            result = await client.modelPreferencesSave!({
              expectedRevision: revisionRef.current,
              providerId,
              preferences: nextProvider,
            })
          } catch (caught) {
            caughtError = caught
            result = { status: 'unavailable' }
          }

          if (result.status === 'conflict') {
            let retryRevision = result.revision
            let retryMap = result.preferences
            if ((retryRevision === undefined || retryMap === undefined) && client.modelPreferencesRead) {
              try {
                const latest = await client.modelPreferencesRead()
                if (latest.status === 'ok') {
                  retryRevision = latest.revision
                  retryMap = latest.preferences
                }
              } catch {
                // Keep conflict recovery graceful.
              }
            }
            if (retryRevision !== undefined && retryMap !== undefined) {
              const retryCurrent = retryMap[providerId] ?? EMPTY_PROVIDER_PREFS
              const retryNext = normalizeProviderModelPreferences(updater(retryCurrent))
              try {
                caughtError = undefined
                result = await client.modelPreferencesSave!({
                  expectedRevision: retryRevision,
                  providerId,
                  preferences: retryNext,
                })
              } catch (caught) {
                caughtError = caught
                result = { status: 'unavailable' }
              }
            }
          }

          if (!mountedRef.current) return
          if (result.status === 'saved') {
            const committedMap = result.preferences ?? preferencesRef.current
            const committedRevision = result.revision ?? (revisionRef.current + 1)
            confirmedPreferencesRef.current = committedMap
            preferencesRef.current = committedMap
            revisionRef.current = committedRevision
            setPreferences(committedMap)
            setRevision(committedRevision)
            setReady(true)
            setError(undefined)
            onMutatedRef.current?.()
          } else {
            const revertedMap = result.preferences ?? confirmedPreferencesRef.current
            const revertedRevision = result.revision ?? revisionRef.current
            confirmedPreferencesRef.current = revertedMap
            preferencesRef.current = revertedMap
            revisionRef.current = revertedRevision
            setPreferences(revertedMap)
            setRevision(revertedRevision)
            setError(formatSaveFailure(result, caughtError))
          }
        } finally {
          if (mountedRef.current) setSaving(false)
        }
      }

      const nextTask = saveChainRef.current.then(run, run)
      saveChainRef.current = nextTask
      return nextTask
    },
    [client, formatSaveFailure],
  )

  const canMutate = hasSave && (ready || !hasRead)

  const forProvider = useCallback(
    (providerId: string): ProviderModelPreferencesHandle => {
      const current = preferences[providerId] ?? EMPTY_PROVIDER_PREFS
      return {
        available,
        canMutate,
        saving,
        preferences: current,
        setDefault: (modelId: string) =>
          mutateProvider(providerId, prefs => {
            const trimmed = modelId.trim()
            if (!trimmed) return prefs
            return {
              ...prefs,
              defaultModelId: trimmed,
              hiddenModelIds: dedupeIds(prefs.hiddenModelIds).filter(id => id !== trimmed),
            }
          }),
        togglePin: (modelId: string) =>
          mutateProvider(providerId, prefs => {
            const trimmed = modelId.trim()
            if (!trimmed) return prefs
            return {
              ...prefs,
              pinnedModelIds: toggleInList(prefs.pinnedModelIds, trimmed),
            }
          }),
        toggleFavorite: (modelId: string) =>
          mutateProvider(providerId, prefs => {
            const trimmed = modelId.trim()
            if (!trimmed) return prefs
            return {
              ...prefs,
              favoriteModelIds: toggleInList(prefs.favoriteModelIds, trimmed),
            }
          }),
        toggleHide: (modelId: string) =>
          mutateProvider(providerId, prefs => {
            const trimmed = modelId.trim()
            if (!trimmed) return prefs
            const currentlyHidden = dedupeIds(prefs.hiddenModelIds).includes(trimmed)
            const nextHidden = toggleInList(prefs.hiddenModelIds, trimmed)
            const nextDefault = !currentlyHidden && prefs.defaultModelId === trimmed
              ? undefined
              : prefs.defaultModelId
            const { defaultModelId: _ignoredDefault, ...rest } = prefs
            return {
              ...rest,
              ...(nextDefault === undefined ? {} : { defaultModelId: nextDefault }),
              hiddenModelIds: nextHidden,
            }
          }),
      }
    },
    [available, canMutate, mutateProvider, preferences, saving],
  )

  return {
    available,
    ready,
    canMutate,
    saving,
    revision,
    preferences,
    error,
    clearError,
    reload,
    forProvider,
  }
}
