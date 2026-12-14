import type { CordisXConfig, CordisXConfigPlugin } from '../launcher/config.js'
import type {
  PluginGenerationArtifactServer,
  PluginGenerationGraphLease,
} from '../launcher/plugin-generation-artifact-server.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { CordisXPluginActivationItemV1 } from '../plugin-lifecycle-contracts.js'
import {
  preflightDesktopManagerConfigs,
  prepareDesktopConfiguredConfigWrites,
  prepareDesktopManagerConfigs,
} from './desktop-manager-config-eligibility.js'
import type { ServiceRendererBootstrapOptions } from './service-renderer-bootstrap-options.js'
import type {
  ServiceRendererBootstrapEntry as Entry,
  ServiceRendererConfiguredChannelInput as ConfiguredChannel,
  ServiceRendererSnapshot as Snapshot,
} from './service-renderer-bootstrap-state.js'
import { prepareServiceRendererConfiguredGraphs } from './service-renderer-configured-graphs.js'
import {
  prepareServiceRendererDevelopment,
  type resolveServiceDevelopmentCandidate,
} from './service-renderer-development-prepare.js'
import { installedChannelOwnerMatches } from './service-renderer-installed-channel.js'
import {
  type ClassifiedServiceRendererInstalledGraphs,
  classifyServiceRendererInstalledGraphs,
  leaseServiceRendererInstalledGraphs,
} from './service-renderer-installed-graphs.js'
import { restrictedLifecycleIds } from './service-renderer-management-eligibility.js'

interface CachedInstalledPreparation {
  readonly key: string
  readonly snapshot: Snapshot
  readonly config: CordisXConfig
  readonly plugins: readonly CordisXConfigPlugin[]
  readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
  readonly packageInputs: ReadonlyMap<string, string>
  readonly classified: ClassifiedServiceRendererInstalledGraphs
  readonly projectedConfigs: Map<string, unknown>
  readonly desktopPackageConfigPlugins: readonly string[]
  readonly desktopLifecycleConfigPlugins: readonly string[]
  readonly restrictedLifecycleIds?: ReadonlySet<string>
}

export class ServiceRendererBootstrapGenerationCache {
  private cached: CachedInstalledPreparation | undefined
  private hits = 0
  private misses = 0
  private invalidations = 0

  lookup(input: {
    readonly key: string
    readonly snapshot: Snapshot
    readonly config: CordisXConfig
    readonly plugins: readonly CordisXConfigPlugin[]
    readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly packageInputs: ReadonlyMap<string, string>
  }): CachedInstalledPreparation | undefined {
    const current = this.cached
    if (!current) {
      this.misses++
      return undefined
    }
    if (
      current.key !== input.key
      || !attachmentEqual(current.snapshot, input.snapshot)
      || !attachmentEqual(current.config, input.config)
      || !attachmentEqual(current.plugins, input.plugins)
      || !attachmentEqual(current.policies, input.policies)
      || !attachmentEqual(current.packageInputs, input.packageInputs)
    ) {
      this.invalidate()
      this.misses++
      return undefined
    }
    this.hits++
    return current
  }

  store(entry: CachedInstalledPreparation): void {
    this.cached = entry
  }

  invalidate(): void {
    if (this.cached !== undefined) {
      this.cached = undefined
      this.invalidations++
    }
  }

  stats(): { readonly hits: number; readonly misses: number; readonly invalidations: number } {
    return { hits: this.hits, misses: this.misses, invalidations: this.invalidations }
  }
}

export async function prepareServiceRendererEntryGraphs(params: {
  readonly options: ServiceRendererBootstrapOptions
  readonly cache: ServiceRendererBootstrapGenerationCache
  readonly entry: Entry
  readonly leases: PluginGenerationGraphLease[]
  readonly snapshot: Snapshot
  readonly config: CordisXConfig
  readonly plugins: readonly CordisXConfigPlugin[]
  readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
  readonly packageInputs: Map<string, string>
  readonly activeConfigured: readonly CordisXConfigPlugin[]
  readonly channelPlugin: CordisXConfigPlugin | undefined
  readonly configuredPlugins: readonly CordisXConfigPlugin[]
  readonly configuredChannel: ConfiguredChannel | undefined
  readonly managedServiceUIAvailable: boolean
  readonly allowModels: boolean
  readonly development: ReturnType<typeof resolveServiceDevelopmentCandidate>
  readonly developmentOriginal: CordisXPluginActivationItemV1 | undefined
  readonly server: () => Promise<PluginGenerationArtifactServer>
  readonly current: () => boolean
  readonly channelAuthorityCurrent: () => Promise<boolean>
}): Promise<void> {
  const {
    options,
    cache,
    entry,
    leases,
    snapshot,
    config,
    plugins,
    policies,
    packageInputs,
    activeConfigured,
    channelPlugin,
    configuredPlugins,
    configuredChannel,
    managedServiceUIAvailable,
    allowModels,
    development,
    developmentOriginal,
    server,
    current,
    channelAuthorityCurrent,
  } = params

  const installedChannelOwner = options.installedChannelOwner?.()
  const ownerKey = installedChannelOwner === undefined ? '' : JSON.stringify(installedChannelOwner)
  const cacheKey = `${options.generation}:${snapshot.registryEpoch}:${snapshot.active.revision}:m=${
    Boolean(entry.managementPlans)
  }:ms=${managedServiceUIAvailable}:co=${ownerKey}`

  const hit = development === undefined && !options.projectPluginConfig
    ? cache.lookup({ key: cacheKey, snapshot, config, plugins, policies, packageInputs })
    : undefined

  let classified: ClassifiedServiceRendererInstalledGraphs
  let projectedConfigs: Map<string, unknown>
  let desktopPackageConfigPlugins: string[]
  let desktopLifecycleConfigPlugins: readonly string[]
  let cachedRestrictedIds: ReadonlySet<string> | undefined

  if (hit !== undefined) {
    classified = hit.classified
    projectedConfigs = new Map(hit.projectedConfigs)
    desktopPackageConfigPlugins = [...hit.desktopPackageConfigPlugins]
    desktopLifecycleConfigPlugins = [...hit.desktopLifecycleConfigPlugins]
    cachedRestrictedIds = hit.restrictedLifecycleIds
    await leaseServiceRendererInstalledGraphs({
      homeDir: options.homeDir,
      activeEntries: classified.activeEntries,
      leases,
      server,
      current,
    })
  } else {
    const initialConfigs = await preflightDesktopManagerConfigs(
      options.protectProfileInputs ? options.projectPluginConfig : undefined,
      snapshot,
      plugins,
      current,
    )
    classified = await classifyServiceRendererInstalledGraphs({
      homeDir: options.homeDir,
      plugins: snapshot.active.plugins.filter(plugin => plugin !== developmentOriginal),
      unprojectedConfigIds: initialConfigs.unavailable,
      managedServiceUIAvailable,
      ownerChannel: item => installedChannelOwnerMatches(item, options.installedChannelOwner?.()),
      current,
    })
    await leaseServiceRendererInstalledGraphs({
      homeDir: options.homeDir,
      activeEntries: classified.activeEntries,
      leases,
      server,
      current,
    })
    const availablePlugins = plugins.filter(plugin => !classified.unavailable.has(plugin.id))
    const desktopConfigs = await prepareDesktopManagerConfigs(
      options,
      snapshot,
      availablePlugins,
      classified.managedOwners,
      current,
      initialConfigs.values,
    )
    projectedConfigs = desktopConfigs.projectedConfigs
    desktopPackageConfigPlugins = [...desktopConfigs.writablePlugins]
    desktopLifecycleConfigPlugins = desktopConfigs.lifecyclePlugins
    if (entry.managementPlans) {
      cachedRestrictedIds = await restrictedLifecycleIds(
        options.homeDir,
        snapshot,
        plugins,
        new Set(desktopLifecycleConfigPlugins),
        classified.unavailable,
        options.dynamicManagedServiceUI === true,
      )
    }
    if (development === undefined && !options.projectPluginConfig) {
      cache.store({
        key: cacheKey,
        snapshot,
        config,
        plugins,
        policies,
        packageInputs: new Map(packageInputs),
        classified,
        projectedConfigs: new Map(projectedConfigs),
        desktopPackageConfigPlugins: [...desktopPackageConfigPlugins],
        desktopLifecycleConfigPlugins: [...desktopLifecycleConfigPlugins],
        ...(cachedRestrictedIds === undefined ? {} : { restrictedLifecycleIds: cachedRestrictedIds }),
      })
    }
  }

  const { unavailable, managedOwners } = classified
  let needsIdentityProjection = classified.needsIdentityProjection || entry.managementPlans !== undefined
    || development !== undefined
  if (projectedConfigs.size > 0 || desktopPackageConfigPlugins.length > 0) needsIdentityProjection = true
  if (needsIdentityProjection && !options.protectProfileInputs) {
    throw new Error('renderer-bootstrap-plugin-unsupported')
  }

  entry.configuredPlugins = []
  entry.unavailableConfiguredPlugins = []
  if (development) {
    const prepared = await prepareServiceRendererDevelopment({
      homeDir: options.homeDir,
      development,
      configured: activeConfigured,
      installed: plugins,
      ...(developmentOriginal === undefined ? {} : { original: developmentOriginal }),
      current,
    })
    entry.leases.push(prepared.lease)
    entry.developmentDataSource = prepared.dataSource
    if (developmentOriginal) entry.developmentOriginal = developmentOriginal
    entry.developmentPlugin = prepared.plugin
  }
  await prepareServiceRendererConfiguredGraphs({
    homeDir: options.homeDir,
    configPath: options.configPath,
    profileId: options.profileId,
    plugins: configuredPlugins,
    ...(channelPlugin === undefined ? {} : { channel: channelPlugin }),
    ...(configuredChannel === undefined ? {} : { channelOwner: configuredChannel }),
    configured: entry.configuredPlugins,
    unavailable: entry.unavailableConfiguredPlugins,
    leases: entry.leases,
    setChannel: channel => entry.configuredChannel = channel,
    server,
    allowConfiguration: options.experimentalChannelServiceConfig === true,
    allowConnectionControl: options.experimentalChannelControl === true,
    allowConnectionReconnect: options.experimentalChannelReconnect === true,
    allowPendingTenantResolution: options.experimentalChannelCredentials === true,
    allowModels,
    current,
    unchanged: channelAuthorityCurrent,
    retire: () => entry.peer.close(),
    ...(options.protectProfileInputs && options.projectPluginConfig
      ? { projectConfiguration: async plugin => await options.projectPluginConfig!.project(snapshot, plugin) }
      : {}),
  })
  needsIdentityProjection ||= entry.configuredPlugins.some(plugin => plugin.modelCapable)
  if (needsIdentityProjection && !options.protectProfileInputs) {
    throw new Error('renderer-bootstrap-plugin-unsupported')
  }
  desktopPackageConfigPlugins.push(
    ...await prepareDesktopConfiguredConfigWrites(
      options,
      snapshot,
      configuredPlugins,
      entry.configuredPlugins,
      current,
    ),
  )
  entry.snapshot = snapshot
  entry.config = config
  entry.plugins = plugins
  entry.projectedConfigs = projectedConfigs
  entry.desktopPackageConfigPlugins = desktopPackageConfigPlugins
  entry.desktopLifecycleConfigPlugins = desktopLifecycleConfigPlugins
  entry.policies = policies
  entry.packageInputs = packageInputs
  entry.managedOwners = managedOwners
  entry.unavailableInstalledPlugins = unavailable
  entry.needsIdentityProjection = needsIdentityProjection
  if (entry.managementPlans) {
    entry.restrictedLifecycleIds = cachedRestrictedIds ?? await restrictedLifecycleIds(
      options.homeDir,
      snapshot,
      plugins,
      new Set(entry.desktopLifecycleConfigPlugins),
      unavailable,
      options.dynamicManagedServiceUI === true,
    )
  }
}
