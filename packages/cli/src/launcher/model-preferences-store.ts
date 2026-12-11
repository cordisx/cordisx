import { type HomeConfig, loadHomeConfig, parseHomeConfig, updateHomeConfigAtomic } from '../config/home-config.js'
import { parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import {
  applyProviderModelPreferences,
  isEmptyProviderModelPreferences,
  isValidModelPreferencesProviderId,
  normalizeProviderModelPreferences,
  parseRawProviderModelPreferences,
} from '../config/home-config-model-preferences.js'
import type {
  ModelPreferencesMap,
  ModelPreferencesReadResult,
  ModelPreferencesSaveRequest,
  ModelPreferencesSaveResult,
  ProviderModelPreferences,
} from '../model-service-contracts.js'

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

function plainPreferencesMap(map: ModelPreferencesMap | undefined): ModelPreferencesMap {
  if (!map) return Object.freeze({})
  const out: Record<string, ProviderModelPreferences> = {}
  for (const [providerId, prefs] of Object.entries(map)) {
    if (!isEmptyProviderModelPreferences(prefs)) out[providerId] = prefs
  }
  return Object.freeze(out)
}

/** Strict wire-shape parser for a renderer- or CLI-supplied model-preferences save request. */
export function parseModelPreferencesSaveRequest(value: unknown): ModelPreferencesSaveRequest | undefined {
  const request = object(value)
  if (
    !request
    || Object.keys(request).some(key => !['expectedRevision', 'providerId', 'preferences'].includes(key))
    || !Number.isSafeInteger(request.expectedRevision) || (request.expectedRevision as number) < 0
    || typeof request.providerId !== 'string'
  ) {
    return undefined
  }
  const providerId = request.providerId.trim()
  if (!isValidModelPreferencesProviderId(providerId)) return undefined
  let preferences: ProviderModelPreferences
  try {
    preferences = parseRawProviderModelPreferences(request.preferences, 'preferences')
  } catch {
    return undefined
  }
  return {
    expectedRevision: request.expectedRevision as number,
    providerId,
    preferences,
  }
}

export async function readModelPreferences(configPath: string): Promise<ModelPreferencesReadResult> {
  try {
    const config = await loadHomeConfig(configPath)
    return {
      status: 'ok',
      revision: config.modelPreferencesRevision ?? 0,
      preferences: plainPreferencesMap(config.modelPreferences),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'ok', revision: 0, preferences: Object.freeze({}) }
    }
    return {
      status: 'unavailable',
      revision: 0,
      preferences: Object.freeze({}),
      message: 'Failed to read model preferences',
    }
  }
}

export async function loadModelPreferencesMap(configPath: string | undefined): Promise<ModelPreferencesMap> {
  if (!configPath) return Object.freeze({})
  try {
    const config = await loadHomeConfig(configPath)
    return plainPreferencesMap(config.modelPreferences)
  } catch {
    return Object.freeze({})
  }
}

class ModelPreferencesConflict extends Error {
  constructor(
    readonly revision: number,
    readonly preferences: ModelPreferencesMap,
  ) {
    super('Model preferences revision conflict')
  }
}

class ModelPreferencesInvalid extends Error {}

export async function saveModelPreferences(
  configPath: string,
  request: ModelPreferencesSaveRequest,
): Promise<ModelPreferencesSaveResult> {
  const parsed = parseModelPreferencesSaveRequest(request)
  if (!parsed) return { status: 'invalid', message: 'Invalid model preferences request' }

  let saved: HomeConfig
  try {
    saved = await updateHomeConfigAtomic(current => {
      const currentRevision = current.modelPreferencesRevision ?? 0
      const currentPreferences = plainPreferencesMap(current.modelPreferences)
      if (currentRevision !== parsed.expectedRevision) {
        throw new ModelPreferencesConflict(currentRevision, currentPreferences)
      }
      try {
        const previous = currentPreferences[parsed.providerId]
        const normalized = normalizeProviderModelPreferences(parsed.preferences, previous)
        const nextMap: Record<string, ProviderModelPreferences> = Object.create(null) as Record<
          string,
          ProviderModelPreferences
        >
        for (const [id, prefs] of Object.entries(currentPreferences)) {
          if (id !== parsed.providerId && !isEmptyProviderModelPreferences(prefs)) {
            nextMap[id] = prefs
          }
        }
        if (!isEmptyProviderModelPreferences(normalized)) {
          nextMap[parsed.providerId] = normalized
        }
        const { modelPreferences: _prevPrefs, modelPreferencesRevision: _prevRev, ...rest } = current
        return parseHomeConfig({
          ...rest,
          ...(Object.keys(nextMap).length === 0 ? {} : { modelPreferences: nextMap }),
          modelPreferencesRevision: currentRevision + 1,
        })
      } catch (error) {
        throw new ModelPreferencesInvalid(error instanceof Error ? error.message : 'Invalid model preferences')
      }
    }, configPath)
  } catch (error) {
    if (error instanceof ModelPreferencesConflict) {
      return {
        status: 'conflict',
        revision: error.revision,
        preferences: error.preferences,
        message: error.message,
      }
    }
    if (error instanceof ModelPreferencesInvalid) {
      return { status: 'invalid', message: error.message }
    }
    return { status: 'unavailable', message: 'Failed to save model preferences' }
  }

  return {
    status: 'saved',
    revision: saved.modelPreferencesRevision ?? 0,
    preferences: plainPreferencesMap(saved.modelPreferences),
  }
}

export interface ProjectableCatalogModel {
  readonly id: string
  readonly pinned?: boolean
  readonly favorite?: boolean
}

export interface ProjectableCatalogProvider<Model extends ProjectableCatalogModel = ProjectableCatalogModel> {
  readonly providerId: string
  readonly defaultModelId?: string
  readonly models: readonly Model[]
}

/** Apply universal per-provider model preferences to a list of platform catalog providers. */
export function projectProviderCatalogEntries<
  Model extends ProjectableCatalogModel,
  Provider extends ProjectableCatalogProvider<Model>,
>(
  providers: readonly Provider[],
  preferences: ModelPreferencesMap,
): readonly Provider[] {
  if (Object.keys(preferences).length === 0) return providers
  return providers.map(provider => {
    const pref = preferences[provider.providerId]
    if (!pref) return provider
    const projected = applyProviderModelPreferences(provider.models, pref, provider.defaultModelId)
    const { defaultModelId: _oldDefault, ...rest } = provider
    return {
      ...rest,
      models: projected.models.map(model => ({
        ...model,
        ...(model.pinned === true || projected.pinnedIds.has(model.id) ? { pinned: true } : {}),
        ...(model.favorite === true || projected.favoriteIds.has(model.id) ? { favorite: true } : {}),
      })),
      ...(projected.defaultModelId === undefined ? {} : { defaultModelId: projected.defaultModelId }),
    } as unknown as Provider
  })
}

export function projectPlatformModelListResponse(provider: {
  readonly defaultModelId?: string
  readonly models: readonly {
    readonly id: string
    readonly label: string
    readonly supportsImageInput?: boolean
    readonly supportsFastMode?: boolean
    readonly reasoningCapabilities?: unknown
    readonly pinned?: boolean
    readonly favorite?: boolean
  }[]
}) {
  return {
    data: provider.models.map(model => {
      const reasoning = parseModelReasoningCapabilities(model.reasoningCapabilities)
      return {
        id: model.id,
        model: model.id,
        displayName: model.label,
        hidden: false,
        isDefault: model.id === provider.defaultModelId,
        ...(model.pinned === true ? { pinned: true } : {}),
        ...(model.favorite === true ? { favorite: true } : {}),
        ...(typeof model.supportsImageInput !== 'boolean'
          ? {}
          : { inputModalities: model.supportsImageInput ? ['text', 'image'] : ['text'] }),
        serviceTiers: model.supportsFastMode === true ? [{ id: 'priority' }] : [],
        ...(reasoning
          ? {
            supportedReasoningEfforts: reasoning.efforts.map(reasoningEffort => ({ reasoningEffort })),
            ...(reasoning.defaultEffort ? { defaultReasoningEffort: reasoning.defaultEffort } : {}),
          }
          : {}),
      }
    }),
    nextCursor: null,
  }
}
