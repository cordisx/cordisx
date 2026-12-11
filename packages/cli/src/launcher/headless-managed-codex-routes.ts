import { randomUUID } from 'node:crypto'
import { applyProviderModelPreferences } from '../config/home-config-model-preferences.js'
import type { ModelPreferencesMap } from '../model-service-contracts.js'
import { validateChannelServiceHeaders } from './channel-claude-route.js'
import type { ChannelMemoryModelConnection } from './channel-user-memory-model.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'

function mergeManagedProviderOverride(
  existingConfig: Record<string, unknown> | undefined,
  providerId: string,
  providerOverride: Record<string, unknown>,
): Record<string, unknown> {
  const key = `model_providers.${providerId}`
  const merged: Record<string, unknown> = { ...(existingConfig ?? {}) }
  const nestedProviders = asObject(merged.model_providers)
  const nestedEntry = asObject(nestedProviders?.[providerId])
  const flatEntry = asObject(merged[key])
  merged[key] = { ...nestedEntry, ...flatEntry, ...providerOverride }
  return merged
}

export interface HeadlessManagedCodexAuthority {
  readonly catalog: () => Promise<
    readonly {
      readonly providerId: string
      readonly title?: string
      readonly defaultModelId?: string
      readonly models: readonly {
        readonly id: string
        readonly label: string
        readonly aliases?: readonly string[]
        readonly supportsImageInput?: boolean
        readonly supportsFastMode?: boolean
        readonly reasoningCapabilities?: unknown
      }[]
    }[]
  >
  readonly owns: (id: string) => boolean
  readonly connect: ChannelMemoryModelConnection
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function validManagedEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    if (url.username || url.password || url.search || url.hash) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

/**
 * Dynamically projects Host-admitted `managedRuntime` model services (e.g. `aiden`, `fm-*`)
 * into the headless `codex app-server` catalog and per-request `config` overrides without
 * writing to or mutating the user's `~/.codex/config.toml`.
 */
export function createHeadlessManagedCodexRoutes(
  managed: HeadlessManagedCodexAuthority | undefined,
  declaredProviders: readonly NativeModelProviderCatalogEntry[] | undefined,
  readModelPreferences?: () => Promise<ModelPreferencesMap>,
) {
  const declaredIds = new Set((declaredProviders ?? []).map(provider => provider.providerId))
  const leases = new Map<string, { dispose(): void }>()
  const pendingStarts = new WeakMap<object, string>()
  let closed = false

  const safeDispose = (lease: { dispose(): void } | undefined) => {
    try {
      lease?.dispose()
    } catch {
      // Ignore individual lease disposal errors.
    }
  }

  const storeLease = (key: string, lease: { dispose(): void }) => {
    const previous = leases.get(key)
    if (previous) {
      leases.delete(key)
      if (previous !== lease) safeDispose(previous)
    } else if (leases.size >= 128) {
      const oldestKey = leases.keys().next().value as string
      const oldest = leases.get(oldestKey)
      leases.delete(oldestKey)
      safeDispose(oldest)
    }
    leases.set(key, lease)
  }

  return {
    async listProviders(existingIds: ReadonlySet<string>): Promise<readonly NativeModelProviderCatalogEntry[]> {
      if (!managed || closed) return []
      try {
        const [rows, preferences] = await Promise.all([
          managed.catalog(),
          readModelPreferences?.().catch(() => undefined) ?? Promise.resolve(undefined),
        ])
        const result: NativeModelProviderCatalogEntry[] = []
        for (const row of rows) {
          if (
            !row
            || row.providerId === 'openai'
            || existingIds.has(row.providerId)
            || declaredIds.has(row.providerId)
            || !managed.owns(row.providerId)
            || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,118}$/u.test(row.providerId)
            || !Array.isArray(row.models)
            || row.models.length === 0
          ) {
            continue
          }
          const projected = applyProviderModelPreferences(
            row.models,
            preferences?.[row.providerId],
            row.defaultModelId,
          )
          if (projected.models.length === 0) continue
          const defaultModelId = projected.defaultModelId ?? projected.models[0]!.id
          result.push({
            providerId: row.providerId,
            pluginId: 'cordisx.managed-runtime',
            ...(row.title ? { title: row.title } : {}),
            defaultModelId,
            models: projected.models.map(m => ({
              id: m.id,
              label: m.label,
              aliases: m.aliases ? [...m.aliases] : [],
              ...(typeof m.supportsImageInput === 'boolean' ? { supportsImageInput: m.supportsImageInput } : {}),
              supportsFastMode: m.supportsFastMode === true,
              ...(projected.pinnedIds.has(m.id) ? { pinned: true } : {}),
              ...(projected.favoriteIds.has(m.id) ? { favorite: true } : {}),
              ...(m.reasoningCapabilities !== undefined
                ? {
                  reasoningCapabilities: m.reasoningCapabilities as NonNullable<
                    NativeModelProviderCatalogEntry['models'][number]['reasoningCapabilities']
                  >,
                }
                : {}),
            })),
          })
        }
        return result
      } catch {
        return []
      }
    },

    async prepareRequest(
      method: string,
      params: Readonly<Record<string, unknown>>,
      readThreadProvider: (threadId: string) => Promise<string | undefined>,
      skipProviderIds?: ReadonlySet<string>,
    ): Promise<Readonly<Record<string, unknown>>> {
      if (!managed || closed || !['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
        return params
      }
      if (params.path != null || params.history != null) return params
      const existingConfig = asObject(params.config)
      let providerId = typeof params.modelProvider === 'string' ? params.modelProvider : undefined
      if (!providerId && typeof existingConfig?.model_provider === 'string') {
        providerId = existingConfig.model_provider
      }
      if (!providerId && method !== 'thread/start' && typeof params.threadId === 'string') {
        providerId = await readThreadProvider(params.threadId).catch(() => undefined)
      }
      if (
        !providerId
        || providerId === 'openai'
        || declaredIds.has(providerId)
        || skipProviderIds?.has(providerId) === true
        || !managed.owns(providerId)
      ) {
        return params
      }
      // Do not overwrite explicit caller-supplied provider routing overrides.
      if (
        existingConfig
        && (Object.hasOwn(existingConfig, `model_providers.${providerId}`)
          || Object.keys(existingConfig).some(k => k.startsWith(`model_providers.${providerId}.`)))
      ) {
        return params
      }

      const [catalog, preferences] = await Promise.all([
        managed.catalog().catch(() => []),
        readModelPreferences?.().catch(() => undefined) ?? Promise.resolve(undefined),
      ])
      const service = catalog.find(item => item.providerId === providerId)
      if (!service || service.models.length === 0) return params
      const projected = applyProviderModelPreferences(
        service.models,
        preferences?.[providerId],
        service.defaultModelId,
      )
      const fallbackDefault = projected.defaultModelId ?? projected.models[0]?.id ?? service.defaultModelId
        ?? service.models[0]!.id
      const requestedModel = typeof params.model === 'string' && params.model
        ? params.model
        : fallbackDefault
      const connectModel = service.models.some(m => m.id === requestedModel)
        ? requestedModel
        : service.models[0]!.id

      const signal = AbortSignal.timeout(15_000)
      const connection = await managed.connect(providerId, connectModel, signal)
      if (closed) {
        connection.dispose()
        throw new Error('HEADLESS_SERVICE_CLOSED')
      }
      if (
        (connection.protocols && !connection.protocols.includes('openai-responses'))
        || !validManagedEndpoint(connection.baseUrl)
      ) {
        connection.dispose()
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(connection.headers)) {
        if (/[\r\n\0]/u.test(k) || /[\r\n\0]/u.test(v)) {
          connection.dispose()
          throw new Error('MODEL_SERVICE_UNAVAILABLE')
        }
        headers[k] = v
      }
      const extraOnly = Object.fromEntries(
        Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization'),
      )
      try {
        validateChannelServiceHeaders(extraOnly)
      } catch {
        connection.dispose()
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }

      const isResume = method === 'thread/resume' && typeof params.threadId === 'string' && params.threadId.length > 0
      const leaseKey = isResume ? `thread:${params.threadId as string}` : `start:${randomUUID()}`
      storeLease(leaseKey, connection)
      const providerOverride: Record<string, unknown> = {
        name: service.title?.trim() || providerId,
        base_url: connection.baseUrl,
        wire_api: 'responses',
        ...(Object.keys(headers).length > 0 ? { http_headers: headers } : {}),
      }
      const prepared = {
        ...params,
        config: mergeManagedProviderOverride(existingConfig, providerId, providerOverride),
      }
      if (!isResume) {
        pendingStarts.set(prepared, leaseKey)
      }
      return prepared
    },

    bindCreatedThread(preparedParams: object, response: unknown): void {
      const startKey = pendingStarts.get(preparedParams)
      if (!startKey) return
      pendingStarts.delete(preparedParams)
      const lease = leases.get(startKey)
      if (!lease) return
      const thread = asObject(asObject(response)?.thread)
      const createdId = typeof thread?.id === 'string' && thread.id ? thread.id : undefined
      if (!createdId) return
      leases.delete(startKey)
      storeLease(`thread:${createdId}`, lease)
    },

    releasePendingStart(preparedParams: object): void {
      const startKey = pendingStarts.get(preparedParams)
      if (!startKey) return
      pendingStarts.delete(preparedParams)
      const lease = leases.get(startKey)
      if (!lease) return
      leases.delete(startKey)
      safeDispose(lease)
    },

    close(): void {
      closed = true
      for (const lease of leases.values()) safeDispose(lease)
      leases.clear()
    },
  }
}
