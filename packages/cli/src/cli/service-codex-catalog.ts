import { AsyncLocalStorage } from 'node:async_hooks'
import { loadModelPreferencesMap, projectProviderCatalogEntries } from '../launcher/model-preferences-store.js'

export type ServiceCodexCatalogProvider = {
  readonly providerId: string
  readonly title?: string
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
}

export function createServiceCodexCatalog(input: {
  readonly listModels: (
    operation: string,
    value: { readonly includeSpeed?: boolean },
  ) => Promise<unknown>
  readonly localRuntimeConfigPath?: string
}): {
  readonly catalog: (includeSpeed?: boolean) => Promise<readonly ServiceCodexCatalogProvider[]>
  readonly withCatalogScope: <Result>(run: () => Promise<Result>) => Promise<Result>
} {
  const catalogScope = new AsyncLocalStorage<Map<boolean, Promise<readonly ServiceCodexCatalogProvider[]>>>()
  const inFlightCatalog = new Map<boolean, Promise<readonly ServiceCodexCatalogProvider[]>>()

  const fetchCatalog = async (includeSpeed: boolean): Promise<readonly ServiceCodexCatalogProvider[]> => {
    const result = await input.listModels('list', includeSpeed ? { includeSpeed } : {}) as { providers?: unknown }
    if (!Array.isArray(result.providers) || result.providers.length > 128) {
      throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    }
    const providers = result.providers as ServiceCodexCatalogProvider[]
    if (
      providers.some(provider =>
        !provider || typeof provider.providerId !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(provider.providerId)
        || !Array.isArray(provider.models) || provider.models.length > 10_000
        || provider.models.some(model => !model || typeof model.id !== 'string' || typeof model.label !== 'string')
      )
      || new Set(providers.map(provider => provider.providerId)).size !== providers.length
    ) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    return input.localRuntimeConfigPath
      ? projectProviderCatalogEntries(providers, await loadModelPreferencesMap(input.localRuntimeConfigPath))
      : providers
  }

  const catalog = async (includeSpeed = false): Promise<readonly ServiceCodexCatalogProvider[]> => {
    const scoped = catalogScope.getStore()
    const cached = scoped?.get(includeSpeed)
    if (cached) return await cached
    let pending = inFlightCatalog.get(includeSpeed)
    if (!pending) {
      pending = fetchCatalog(includeSpeed).finally(() => {
        if (inFlightCatalog.get(includeSpeed) === pending) inFlightCatalog.delete(includeSpeed)
      })
      inFlightCatalog.set(includeSpeed, pending)
    }
    scoped?.set(includeSpeed, pending)
    return await pending
  }

  const withCatalogScope = <Result>(run: () => Promise<Result>): Promise<Result> => catalogScope.run(new Map(), run)

  return { catalog, withCatalogScope }
}
