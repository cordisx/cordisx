import { cloneBrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type {
  ModelProviderModelV1,
  ModelProviderPresentationV1,
  ModelProviderSelectorEntryV1,
  ModelProvidersV1,
  ModelProviderV1,
} from '@cordisx/protocol/model-providers/v1'
import type { CordisXJsonScalar, CordisXRouteReference } from '../contracts.js'
import type { NotificationsV1 } from '../notification-contracts.js'
import { assertLocalId, immutableSnapshot } from './validation.js'
import type { ModelBrandChoice, ProviderBrandChoice, ProviderBrandProjection } from '../model-selector-branding.js'
import { isModelBrandChoice, isProviderBrandChoice } from '../model-selector-branding.js'
import type { GenerationVisibilityCoordinator, PluginGenerationEffectIdentity } from './generation-visibility.js'
import { ModelCatalogClient } from './model-catalog-client.js'
import type { ModelServicesClient } from '../model-service-contracts.js'
import type { StartupObserverV1, StartupProjectionV1 } from '@cordisx/protocol/startup/v1'
import { type ModelStartupState, ModelStartupStore, startupExecutionAvailable } from './model-startup-store.js'
import { applyCatalogManagementPreferences } from './model-provider-preferences.js'
import { type ModelReasoningCapabilities, parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import { managedProviderDisplay } from '../managed-provider-display.js'
import {
  type ModelProviderDisplay,
  modelProviderDisplays,
  modelProviderPresentationPluginId,
} from '../model-provider-display.js'

export interface NativeProviderProjection {
  readonly providerId: string
  readonly pluginId: string
  readonly readOnly?: boolean
  readonly managementOwner?: 'remote'
  /** Display-only attestation from the remote Host; execution pluginId stays unchanged. */
  readonly presentationPluginId?: string
  /** Exact Host-private management identity for plugin-owned catalog sources. */
  readonly managementBindingRef?: string
  readonly providerFavorite?: boolean
  readonly title?: string
  readonly display?: ModelProviderDisplay
  readonly selectorBrand?: ProviderBrandProjection
  readonly models: readonly HostModelProviderModel[]
  readonly defaultModelId?: string
}

export interface HostModelProviderModel extends ModelProviderModelV1 {
  readonly selectorBrand?: ModelBrandChoice
  readonly provenance?: readonly ('auto' | 'native' | 'manual' | 'manual-supplement' | 'script' | 'script-supplement')[]
  readonly notListed?: boolean
  readonly reasoningCapabilities?: ModelReasoningCapabilities
  readonly supportsImageInput?: boolean
}

export type ModelProviderPresentationInput = ModelProviderPresentationV1 & {
  readonly detailRoute?: CordisXRouteReference
}

export interface HostModelProvider extends Omit<ModelProviderV1, 'models'> {
  readonly pluginId?: string
  readonly detailRoute?: CordisXRouteReference
  readonly startup?: StartupProjectionV1
  readonly models: readonly HostModelProviderModel[]
  readonly readOnly?: boolean
  readonly selectorBrand?: ProviderBrandChoice
  readonly providerFavorite?: boolean
}

export interface ModelProviderSnapshot {
  readonly startup?: ModelStartupState
  readonly providers: readonly HostModelProvider[]
  readonly entries: readonly {
    readonly key: string
    readonly entry: ModelProviderSelectorEntryV1
    readonly notifications?: NotificationsV1
  }[]
  /** Initial read without a trustworthy snapshot; successful empty counts as loaded. */
  readonly loading: boolean
  readonly refreshing?: boolean
  readonly error?: string
}

interface ProviderLoadResult {
  readonly providers: readonly NativeProviderProjection[]
  readonly error?: string
}

function coalesceInFlight<T>(load: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | undefined
  return () => {
    if (inFlight !== undefined) return inFlight
    const task = load().finally(() => {
      if (inFlight === task) inFlight = undefined
    })
    inFlight = task
    return task
  }
}

export function nativeModelProviderRegistry(managed?: {
  nativeProviders(): Promise<readonly NativeProviderProjection[]>
}, standalone?: {
  nativeProviders(): Promise<readonly NativeProviderProjection[]>
  dispose(): void
}): ModelProviderRegistry {
  const channel = (globalThis as typeof globalThis & {
    __cordisxNativeProviderCommandChannel?:
      import('./native-provider-selection-client.js').NativeProviderSelectionCommandChannel
  }).__cordisxNativeProviderCommandChannel
  const loadExisting = coalesceInFlight(async () =>
    channel?.catalogSnapshotRead !== undefined
      ? (await channel.catalogSnapshotRead()).providers
      : channel?.catalogRead === undefined
      ? await managed?.nativeProviders() ?? []
      : await channel.catalogRead()
  )
  const loadStandalone = standalone === undefined
    ? undefined
    : coalesceInFlight(() => standalone.nativeProviders())
  const registry = new ModelProviderRegistry(async () => {
    if (!loadStandalone) return await loadExisting()
    const [base, catalog] = await Promise.allSettled([loadExisting(), loadStandalone()])
    const existing = base.status === 'fulfilled' ? base.value : []
    const configured = catalog.status === 'fulfilled' ? catalog.value : []
    const existingIds = new Set(existing.map(provider => provider.providerId))
    return {
      providers: [...existing, ...configured.filter(provider => !existingIds.has(provider.providerId))],
      ...(base.status === 'rejected' || catalog.status === 'rejected' ? { error: 'provider-catalog-unavailable' } : {}),
    }
  })
  if (channel?.catalogSubscribe || standalone) {
    registry.connectSource(listener => {
      const disconnect = channel?.catalogSubscribe?.(listener)
      return () => {
        disconnect?.()
        standalone?.dispose()
      }
    })
  }
  if (channel?.catalogManagementRead && channel.catalogManagementSubscribe && channel.catalogManagementCommand) {
    registry.management = new ModelCatalogClient({
      catalogManagementRead: () => channel.catalogManagementRead!(),
      catalogManagementSubscribe: listener => channel.catalogManagementSubscribe!(listener),
      catalogManagementCommand: command => channel.catalogManagementCommand!(command),
      ...(channel.catalogEnvironmentRead
        ? { catalogEnvironmentRead: () => channel.catalogEnvironmentRead!() }
        : {}),
      ...(channel.catalogEnvironmentSave
        ? { catalogEnvironmentSave: entries => channel.catalogEnvironmentSave!(entries) }
        : {}),
      ...(channel.catalogEnvironmentGenerate
        ? { catalogEnvironmentGenerate: request => channel.catalogEnvironmentGenerate!(request) }
        : {}),
      ...(channel.catalogEnvironmentGenerateCancel
        ? { catalogEnvironmentGenerateCancel: runId => channel.catalogEnvironmentGenerateCancel!(runId) }
        : {}),
      ...(channel.catalogManagementPrepareExport
        ? { catalogManagementPrepareExport: request => channel.catalogManagementPrepareExport!(request) }
        : {}),
      ...(channel.catalogManagementExport
        ? { catalogManagementExport: request => channel.catalogManagementExport!(request) }
        : {}),
      ...(channel.catalogManagementImport
        ? { catalogManagementImport: request => channel.catalogManagementImport!(request) }
        : {}),
      ...(channel.catalogManagementPrepareImport
        ? { catalogManagementPrepareImport: text => channel.catalogManagementPrepareImport!(text) }
        : {}),
      ...(channel.modelServicesRead ? { modelServicesRead: () => channel.modelServicesRead!() } : {}),
      ...(channel.modelServicesSave ? { modelServicesSave: request => channel.modelServicesSave!(request) } : {}),
      ...(channel.modelPreferencesRead ? { modelPreferencesRead: () => channel.modelPreferencesRead!() } : {}),
      ...(channel.modelPreferencesSave
        ? { modelPreferencesSave: request => channel.modelPreferencesSave!(request) }
        : {}),
    })
  }
  return registry
}

function modelIdentities(model: ModelProviderModelV1): ReadonlySet<string> {
  const separator = model.id.indexOf('/')
  const providerPrefix = separator > 0 ? model.id.slice(0, separator).toLowerCase() : undefined
  const identities = [model.id, ...model.aliases ?? []].flatMap(identity => {
    const normalized = identity.trim().toLowerCase()
    const local = providerPrefix !== undefined && normalized.startsWith(`${providerPrefix}/`)
      ? normalized.slice(providerPrefix.length + 1)
      : normalized
    return providerPrefix !== undefined && local.startsWith(`${providerPrefix}-`)
      ? [normalized, local, local.slice(providerPrefix.length + 1)]
      : [normalized, local]
  })
  return new Set(identities.filter(identity => identity.length > 0))
}

export function equivalentModel(
  current: ModelProviderModelV1,
  models: readonly ModelProviderModelV1[],
): ModelProviderModelV1 | undefined {
  const exact = models.find(model => model.id === current.id)
  if (exact) return exact
  const identities = modelIdentities(current)
  const matches = models.filter(model => [...modelIdentities(model)].some(identity => identities.has(identity)))
  return matches.length === 1 ? matches[0] : undefined
}

function label(value: string, maximum = 256): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new Error('Invalid model provider label')
  }
  return value
}

function cloneDetailRoute(value: unknown): CordisXRouteReference {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid model provider detailRoute')
  }
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).find(key => key !== 'id' && key !== 'params')
  if (unknown !== undefined) throw new Error(`Invalid model provider detailRoute field ${unknown}`)
  if (typeof record.id !== 'string') throw new Error('Invalid model provider detailRoute id')
  assertLocalId(record.id, 'model provider detail route id')
  if (record.params === undefined) return Object.freeze({ id: record.id })
  if (record.params === null || typeof record.params !== 'object' || Array.isArray(record.params)) {
    throw new Error('Invalid model provider detailRoute params')
  }
  const entries = Object.entries(record.params as Record<string, unknown>)
  if (entries.length > 20) throw new Error('Invalid model provider detailRoute params')
  const params: Record<string, CordisXJsonScalar> = {}
  for (const [key, item] of entries) {
    if (!/^[a-zA-Z][a-zA-Z\d_]{0,63}$/u.test(key)) throw new Error(`Invalid model provider detailRoute param ${key}`)
    if (
      item !== null && typeof item !== 'string' && typeof item !== 'boolean'
      && (typeof item !== 'number' || !Number.isFinite(item))
    ) {
      throw new Error(`Invalid model provider detailRoute param ${key}`)
    }
    params[key] = item
  }
  return Object.freeze({ id: record.id, params: immutableSnapshot(params) })
}

export class ModelProviderRegistry {
  private readonly startupStore = new ModelStartupStore()
  private disconnectStartup?: () => void
  private observingStartup = false
  private readonly startupProviderIds = new Set<string>()

  /** The caller supplies a Host-authorized observer covering shared providers. */
  connectStartup(observer: StartupObserverV1): void {
    if (this.disposed) return
    this.observingStartup = true
    this.disconnectStartup?.()
    let previous = this.startupStore.snapshot().snapshot?.cursor
    this.disconnectStartup = this.startupStore.subscribe(() => {
      const next = this.startupStore.snapshot().snapshot?.cursor
      const replaced = previous && next && (previous.scopeId !== next.scopeId
        || previous.hostGeneration !== next.hostGeneration || previous.epoch !== next.epoch)
      previous = next
      if (replaced) {
        this.revision++
        this.projections = []
        this.hasSnapshot = false
      }
      this.emit()
      if (replaced) void this.refresh()
    })
    this.startupStore.connect(observer)
  }
  private _management: ModelCatalogClient | undefined
  private disconnectManagement: (() => void) | undefined
  private disconnectSource?: () => void
  private sourceReconcile?: ReturnType<typeof setInterval>
  private standaloneServices?: ModelServicesClient & { dispose(): void }

  get standaloneModelServices(): ModelServicesClient | undefined {
    return this.standaloneServices
  }

  attachStandaloneModelServices(client: ModelServicesClient & { dispose(): void }): void {
    if (this.disposed) return client.dispose()
    this.standaloneServices?.dispose()
    this.standaloneServices = client
  }

  hasStartupProvider(providerId: string): boolean {
    return this.startupProviderIds.has(providerId)
  }

  hasLiveSource(): boolean {
    return this.disconnectSource !== undefined
  }

  get management(): ModelCatalogClient | undefined {
    return this._management
  }
  set management(client: ModelCatalogClient | undefined) {
    this.disconnectManagement?.()
    this._management = client
    this.disconnectManagement = client?.subscribe(() => this.emit())
    this.emit()
  }

  connectSource(subscribe: (listener: () => void) => () => void): void {
    if (this.disposed) return
    this.disconnectSource?.()
    if (this.sourceReconcile) clearInterval(this.sourceReconcile)
    const refresh = () => {
      void this.refresh()
    }
    this.disconnectSource = subscribe(() => {
      // A publication can change routes while retaining the same display aliases.
      this.projections = this.projections.filter(provider => !this.hasStartupProvider(provider.providerId))
      refresh()
    })
    // Full snapshots also repair missed invalidations and read/subscribe races.
    this.sourceReconcile = setInterval(refresh, 30_000)
    this.sourceReconcile.unref?.()
    refresh()
  }
  private projections: readonly NativeProviderProjection[] = []
  private readonly presentations = new Map<
    string,
    {
      key: string
      owner: string
      generation: PluginGenerationEffectIdentity
      value: ModelProviderPresentationInput
    }
  >()
  private readonly entries = new Map<
    string,
    {
      key: string
      owner: string
      generation: PluginGenerationEffectIdentity
      value: ModelProviderSelectorEntryV1
      abort: AbortController
      notifications?: NotificationsV1
    }
  >()
  private readonly listeners = new Set<() => void>()
  private state: ModelProviderSnapshot = { providers: [], entries: [], loading: false }
  private hasSnapshot = false
  private revision = 0
  private disposed = false
  private readonly disconnectVisibility: (() => void) | undefined

  constructor(
    private readonly load: () => Promise<readonly NativeProviderProjection[] | ProviderLoadResult>,
    private readonly visibility?: GenerationVisibilityCoordinator,
  ) {
    this.disconnectVisibility = visibility?.connect({ notify: () => this.emit() })
  }

  snapshot = (): ModelProviderSnapshot => this.state
  subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  refresh = async (): Promise<void> => {
    if (this.disposed) return
    const revision = ++this.revision
    this.emit(!this.hasSnapshot, this.state.error ?? null, true)
    try {
      const result = await this.load()
      const projections: readonly NativeProviderProjection[] = Array.isArray(result)
        ? result as readonly NativeProviderProjection[]
        : (result as ProviderLoadResult).providers
      const sourceError = Array.isArray(result) ? null : (result as ProviderLoadResult).error ?? null
      if (this.disposed || revision !== this.revision) return
      this.projections = projections.map(provider =>
        Object.freeze({
          providerId: label(provider.providerId),
          pluginId: label(provider.pluginId),
          ...(provider.readOnly === true ? { readOnly: true } : {}),
          ...(provider.managementOwner === 'remote' ? { managementOwner: 'remote' as const } : {}),
          ...(() => {
            const pluginId = provider.managementOwner === 'remote' && provider.pluginId === 'remote-terminal-provider'
              ? modelProviderPresentationPluginId(provider.presentationPluginId)
              : undefined
            return pluginId === undefined ? {} : { presentationPluginId: pluginId }
          })(),
          ...(provider.managementBindingRef === undefined
            ? {}
            : { managementBindingRef: label(provider.managementBindingRef, 512) }),
          ...(provider.title === undefined ? {} : { title: label(provider.title) }),
          ...(() => {
            const display = modelProviderDisplays([provider.display]).find(display =>
              display.providerId === provider.providerId
            )
            return display === undefined ? {} : { display }
          })(),
          ...(isProviderBrandChoice(provider.selectorBrand?.brand)
              && (provider.selectorBrand?.source === 'override' || provider.selectorBrand?.source === 'inferred')
            ? { selectorBrand: Object.freeze({ ...provider.selectorBrand }) }
            : {}),
          ...(provider.defaultModelId === undefined ? {} : { defaultModelId: label(provider.defaultModelId, 512) }),
          models: Object.freeze(provider.models.map(model =>
            Object.freeze({
              id: label(model.id, 512),
              label: label(model.label, model.label === model.id ? 512 : 256),
              ...(model.aliases === undefined
                ? {}
                : { aliases: Object.freeze(model.aliases.map(alias => label(alias))) }),
              ...(model.group === undefined ? {} : { group: label(model.group) }),
              ...(isModelBrandChoice(model.selectorBrand) ? { selectorBrand: model.selectorBrand } : {}),
              ...(model.provenance === undefined ? {} : {
                provenance: Object.freeze(
                  model.provenance.filter(value =>
                    ['auto', 'native', 'manual', 'manual-supplement', 'script', 'script-supplement'].includes(value)
                  ),
                ),
              }),
              ...(model.notListed === true ? { notListed: true } : {}),
              ...(typeof model.supportsImageInput === 'boolean'
                ? { supportsImageInput: model.supportsImageInput }
                : {}),
              ...(() => {
                const reasoning = parseModelReasoningCapabilities(model.reasoningCapabilities)
                return reasoning === undefined ? {} : { reasoningCapabilities: reasoning }
              })(),
            })
          )),
        })
      )
      this.hasSnapshot = true
      this.emit(false, sourceError, false)
    } catch {
      if (!this.disposed && revision === this.revision) {
        // Failed readback cannot leave stale providers selectable.
        this.projections = []
        this.hasSnapshot = false
        this.emit(false, 'provider-catalog-unavailable', false)
      }
    }
  }

  bind(pluginId: string, generation: string, live: () => boolean, notifications?: NotificationsV1): {
    readonly facade: ModelProvidersV1
    dispose(): void
  } {
    const owner = JSON.stringify([pluginId, generation])
    const generationIdentity = Object.freeze({ pluginId, moduleGeneration: generation })
    let disposed = false
    const cleanups = new Set<() => void>()
    const assertLive = () => {
      if (disposed || this.disposed || !live()) throw new Error('Model provider contribution owner is unavailable')
    }
    const own = (cleanup: () => void) => {
      let removed = false
      const dispose = () => {
        if (removed) return
        removed = true
        cleanups.delete(dispose)
        cleanup()
      }
      cleanups.add(dispose)
      return dispose
    }
    return {
      facade: {
        contract: 'cordisx.model-providers/v1',
        list: () => {
          assertLive()
          return this.state.providers
        },
        refresh: async () => {
          assertLive()
          await this.refresh()
        },
        subscribe: listener => {
          assertLive()
          return own(this.subscribe(listener))
        },
        present: (input: ModelProviderPresentationInput) => {
          assertLive()
          const providerId = label(input.providerId)
          const key = JSON.stringify([pluginId, providerId])
          const physicalKey = JSON.stringify([key, generation])
          if (this.presentations.has(physicalKey)) throw new Error('Duplicate model provider presentation')
          const detailRoute = input.detailRoute === undefined ? undefined : cloneDetailRoute(input.detailRoute)
          this.presentations.set(physicalKey, {
            key,
            owner,
            generation: generationIdentity,
            value: Object.freeze({
              providerId,
              title: label(input.title),
              icon: cloneBrandIconV1(input.icon),
              ...(detailRoute === undefined ? {} : { detailRoute }),
              ...(input.models === undefined ? {} : {
                models: Object.freeze(input.models.map(model =>
                  Object.freeze({
                    id: label(model.id, 512),
                    label: label(model.label),
                    ...(model.group === undefined ? {} : { group: label(model.group) }),
                    ...(model.aliases === undefined
                      ? {}
                      : { aliases: Object.freeze(model.aliases.map(alias => label(alias))) }),
                  })
                )),
              }),
            }),
          })
          if (this.visibility?.visible(generationIdentity) ?? true) this.emit()
          return {
            dispose: own(() => {
              if (this.presentations.get(physicalKey)?.owner === owner) this.presentations.delete(physicalKey)
              if (this.visibility?.visible(generationIdentity) ?? true) this.emit()
            }),
          }
        },
        insert: input => {
          assertLive()
          const key = JSON.stringify([pluginId, label(input.id)])
          const physicalKey = JSON.stringify([key, generation])
          if (this.entries.has(physicalKey)) throw new Error('Duplicate model provider selector entry')
          if (typeof input.action.run !== 'function') throw new Error('Provider action is required')
          const abort = new AbortController()
          const value = Object.freeze({
            id: label(input.id),
            label: label(input.label),
            icon: cloneBrandIconV1(input.icon),
            action: Object.freeze({
              label: label(input.action.label),
              icon: cloneBrandIconV1(input.action.icon),
              run: async (signal: AbortSignal) => {
                assertLive()
                this.visibility?.assertCallable(generationIdentity)
                if (abort.signal.aborted) throw new Error('Provider action was removed')
                await input.action.run(AbortSignal.any([signal, abort.signal]))
              },
            }),
          })
          this.entries.set(physicalKey, {
            key,
            owner,
            generation: generationIdentity,
            value,
            abort,
            ...(notifications === undefined ? {} : { notifications }),
          })
          if (this.visibility?.visible(generationIdentity) ?? true) this.emit()
          return {
            dispose: own(() => {
              abort.abort()
              if (this.entries.get(physicalKey)?.owner === owner) this.entries.delete(physicalKey)
              if (this.visibility?.visible(generationIdentity) ?? true) this.emit()
            }),
          }
        },
      },
      dispose: () => {
        disposed = true
        for (const cleanup of [...cleanups]) cleanup()
      },
    }
  }

  dispose(): void {
    this.disconnectStartup?.()
    this.startupStore.dispose()
    this.standaloneServices?.dispose()
    delete this.standaloneServices
    this.disconnectManagement?.()
    this._management?.dispose()
    this.disconnectSource?.()
    if (this.sourceReconcile) clearInterval(this.sourceReconcile)
    this.disposed = true
    this.revision++
    this.disconnectVisibility?.()
    for (const entry of this.entries.values()) entry.abort.abort()
    this.entries.clear()
    this.presentations.clear()
    this.projections = []
    this.listeners.clear()
  }

  private emit(
    loading = this.state.loading,
    error: string | null = this.state.error ?? null,
    refreshing = this.state.refreshing,
  ): void {
    if (this.disposed) return
    const startup = this.observingStartup ? this.startupStore.snapshot() : undefined
    const declarations = startup?.snapshot?.entries.filter(entry => entry.identity.providerId !== null) ?? []
    for (const entry of declarations) this.startupProviderIds.add(entry.identity.providerId!)
    const projections = this.projections.filter(provider =>
      !this.startupProviderIds.has(provider.providerId)
      || declarations.filter(entry => entry.identity.providerId === provider.providerId).length === 1
        && declarations.some(entry =>
          entry.identity.providerId === provider.providerId && entry.identity.pluginId === provider.pluginId
        )
    )
    for (const entry of declarations) {
      if (!projections.some(provider => provider.providerId === entry.identity.providerId)) {
        projections.push({ providerId: entry.identity.providerId!, pluginId: entry.identity.pluginId, models: [] })
      }
    }
    this.state = Object.freeze({
      ...(startup === undefined ? {} : { startup }),
      providers: Object.freeze(
        applyCatalogManagementPreferences<NativeProviderProjection>(
          projections,
          this._management?.snapshot(),
        ).map(provider => {
          const matches = declarations.filter(entry =>
            entry.identity.providerId === provider.providerId
            && entry.identity.pluginId === provider.pluginId
          )
          const progress = matches.length === 1 ? matches[0] : undefined
          const presentationOwner = provider.presentationPluginId ?? provider.pluginId
          const key = JSON.stringify([presentationOwner, provider.providerId])
          const exactPresentation = [...this.presentations.values()].find(item =>
            item.key === key && (this.visibility?.visible(item.generation) ?? true)
          )?.value
          const presentation = exactPresentation
          const detailRoute = presentation?.detailRoute !== undefined && presentationOwner === provider.pluginId
            ? presentation.detailRoute
            : undefined
          const managedPluginProjection = provider.pluginId === 'remote-terminal-provider'
            || provider.pluginId === 'model-services'
            || provider.pluginId === 'aiden' && provider.providerId === 'aiden'
            || provider.pluginId === 'traex' && provider.providerId === 'traex'
          const display = modelProviderDisplays([provider.display]).find(display =>
            display.providerId === provider.providerId
          ) ?? (managedPluginProjection ? managedProviderDisplay(provider.providerId) : undefined)
          const projectedBrand = isProviderBrandChoice(provider.selectorBrand?.brand)
              && (provider.selectorBrand?.source === 'override' || provider.selectorBrand?.source === 'inferred')
            ? provider.selectorBrand
            : undefined
          const selectorBrand = projectedBrand?.source === 'override'
            ? projectedBrand.brand
            : presentation === undefined
            ? display === undefined ? projectedBrand?.brand : display.selectorBrand
            : undefined
          return Object.freeze({
            ...(progress === undefined ? {} : { startup: progress }),
            providerId: provider.providerId,
            pluginId: provider.pluginId,
            ...(detailRoute === undefined ? {} : { detailRoute }),
            ...(provider.readOnly === true ? { readOnly: true } : {}),
            title: presentation?.title ?? display?.title ?? provider.title ?? provider.providerId,
            icon: presentation?.icon ?? display?.icon ?? 'host:settings',
            providerFavorite: provider.providerFavorite === true,
            ...(selectorBrand === undefined ? {} : { selectorBrand }),
            models: Object.freeze(
              provider.models.filter(model =>
                progress === undefined
                || startupExecutionAvailable(startup, progress)
                  && progress.catalog.state === 'known'
                  && progress.catalog.modelIds.some(id => model.id === id || model.aliases?.includes(id))
              ).map(model => {
                const metadata = presentation?.models?.find(item => item.id === model.id)
                return metadata ? Object.freeze({ ...model, ...metadata }) : model
              }),
            ),
            ...(provider.defaultModelId === undefined ? {} : { defaultModelId: provider.defaultModelId }),
          })
        }),
      ),
      entries: Object.freeze(
        [...this.entries.values()]
          .filter(item => this.visibility?.visible(item.generation) ?? true)
          .map(item =>
            Object.freeze({
              key: item.key,
              entry: item.value,
              ...(item.notifications === undefined ? {} : { notifications: item.notifications }),
            })
          ),
      ),
      loading,
      refreshing: refreshing === true,
      ...(error === null ? {} : { error }),
    })
    for (const listener of this.listeners) listener()
  }
}
