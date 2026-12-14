import { managerRouteSource } from './manager-route-source.js'
import path from 'node:path'
import type { CordisXConfig, CordisXConfigPlugin } from '../launcher/config.js'
import { createStandaloneRuntimeGraph } from '../launcher/standalone-runtime-graph.js'
import type { ManagerRendererGraph } from '../independent-manager/graph-stage-loader.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../channel-exact-request-permissions.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V17 } from '../plugin-manifest-contributions-v17.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V14,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V15,
} from '../launcher/latest-runtime-manifest.js'
import type {
  PluginGenerationArtifactServer,
  PluginGenerationArtifactV1,
  PluginGenerationGraphLease,
} from '../launcher/plugin-generation-artifact-server.js'
import { stagedPluginBrowserArtifactDirectory } from '../launcher/plugin-package.js'
import type { CordisXPluginActivationItemV1, CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import { inspectServiceRendererInitialPackage } from './service-renderer-projection.js'
import type { CordisXPluginManifestV4 } from '../permission-contracts.js'
import type { CordisXPluginManifestV16 } from '../channel-exact-request-permissions.js'
import type { ServiceRendererIdentityProjection } from './service-renderer-identity.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'

/** Assemble one renderer's authenticated graphs and its settings-only placeholders. */
export function composeServiceRendererPlugins(
  config: CordisXConfig,
  projected: readonly CordisXConfigPlugin[],
  graphs: ReadonlyMap<string, ManagerRendererGraph>,
  origin: string,
  additional: readonly CordisXConfigPlugin[],
): CordisXConfig {
  return {
    ...config,
    plugins: [
      ...projected.map(plugin => {
        if (!plugin.enabled || plugin.standaloneUnavailable) return plugin
        const graph = graphs.get(plugin.id)
        if (!graph) throw new Error('renderer-bootstrap-graphs-invalid')
        return { ...plugin, runtimeGraph: createStandaloneRuntimeGraph(graph, origin) }
      }),
      ...additional,
    ],
  }
}

export interface ClassifiedServiceRendererInstalledGraphs {
  readonly unavailable: ReadonlySet<string>
  readonly managedOwners: ReadonlyMap<string, string>
  readonly needsIdentityProjection: boolean
  readonly activeEntries: readonly {
    readonly item: CordisXPluginActivationItemV1
    readonly manifest: PluginGenerationArtifactV1
  }[]
}

/** Classify owner-verified installed packages without creating session leases yet. */
export async function classifyServiceRendererInstalledGraphs(input: {
  readonly homeDir: string
  readonly plugins: readonly CordisXPluginActivationItemV1[]
  readonly unprojectedConfigIds: ReadonlySet<string>
  readonly managedServiceUIAvailable: boolean
  readonly ownerChannel?: (item: CordisXPluginActivationItemV1) => boolean
  readonly current: () => boolean
}): Promise<ClassifiedServiceRendererInstalledGraphs> {
  const inspected = new Map<string, Awaited<ReturnType<typeof inspectServiceRendererInitialPackage>>>()
  const unavailable = new Set<string>()
  const inspectedEntries = await Promise.all(
    input.plugins.map(async item => ({
      item,
      value: await inspectServiceRendererInitialPackage(input.homeDir, item),
    })),
  )
  if (!input.current()) throw new Error('renderer-bootstrap-stale')
  for (const { item, value } of inspectedEntries) {
    inspected.set(item.id, value)
    if (!value.supported || input.unprojectedConfigIds.has(item.id)) {
      // A supported managed backend remains owned and running independently;
      // an unavailable browser configuration only omits its Manager graph.
      if (item.enabled && !value.safeToOmit && !value.supported && input.ownerChannel?.(item) !== true) {
        throw new Error('renderer-bootstrap-plugin-unsupported')
      }
      unavailable.add(item.id)
    }
  }

  // A dependent cannot run without its owner-selected dependency, even if its
  // own graph is otherwise supported. Unknown service-bearing packages still
  // prevent admission; supported managed backends continue under their owner.
  let changed = true
  while (changed) {
    changed = false
    for (const item of input.plugins) {
      if (unavailable.has(item.id) || !item.dependencies.some(dependency => unavailable.has(dependency.id))) continue
      const value = inspected.get(item.id)
      if (!value || !value.safeToOmit && !value.supported) {
        throw new Error('renderer-bootstrap-plugin-unsupported')
      }
      unavailable.add(item.id)
      changed = true
    }
  }

  const managedOwners = new Map<string, string>()
  let needsIdentityProjection = unavailable.size > 0
  for (const item of input.plugins) {
    if (unavailable.has(item.id)) continue
    const manifest = inspected.get(item.id)!.staged.manifest.runtimeManifest
    if (
      manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V15
      || manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V16
      || manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V17 || manifest.capabilities.length > 0
    ) {
      needsIdentityProjection = true
    }
    if (
      manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V14
      || manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V15
      || manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V16
      || (manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V17
        && manifest.services?.some(service => service.kind === 'managed-backend'))
    ) {
      if (!input.managedServiceUIAvailable) throw new Error('renderer-bootstrap-plugin-unsupported')
      if (item.enabled) managedOwners.set(item.id, item.moduleGeneration)
    }
  }

  const activeEntries = input.plugins
    .filter(item => item.enabled && !unavailable.has(item.id))
    .map(item => {
      const staged = inspected.get(item.id)!.staged
      if (!staged.browserArtifact) throw new Error('renderer-bootstrap-plugin-unsupported')
      return { item, manifest: staged.browserArtifact.manifest }
    })

  return { unavailable, managedOwners, needsIdentityProjection, activeEntries }
}

/** Issue artifact-server leases in parallel for already-classified active installed plugins. */
export async function leaseServiceRendererInstalledGraphs(input: {
  readonly homeDir: string
  readonly activeEntries: ClassifiedServiceRendererInstalledGraphs['activeEntries']
  readonly leases: PluginGenerationGraphLease[]
  readonly server: () => Promise<PluginGenerationArtifactServer>
  readonly current: () => boolean
}): Promise<void> {
  if (input.activeEntries.length === 0) return
  const server = await input.server()
  if (!input.current()) throw new Error('renderer-bootstrap-stale')
  const issued: PluginGenerationGraphLease[] = []
  try {
    const results = await Promise.all(
      input.activeEntries.map(async ({ item, manifest }) =>
        await server.lease(
          {
            packageIdentity: { pluginId: item.id, version: item.version, integrity: item.digest },
            artifactDirectory: stagedPluginBrowserArtifactDirectory(input.homeDir, item.digest),
            runtimeEntry: manifest.entry,
          },
          item.moduleGeneration,
          manifest,
        )
      ),
    )
    for (const lease of results) issued.push(lease)
    if (!input.current()) throw new Error('renderer-bootstrap-stale')
    input.leases.push(...issued)
  } catch (error) {
    for (const lease of issued) {
      try {
        lease.retire()
      } catch { /* best-effort cleanup */ }
    }
    throw error
  }
}

/** Classify and lease only owner-verified installed graphs for one Manager session. */
export async function prepareServiceRendererInstalledGraphs(input: {
  readonly homeDir: string
  readonly plugins: readonly CordisXPluginActivationItemV1[]
  readonly unprojectedConfigIds: ReadonlySet<string>
  readonly managedServiceUIAvailable: boolean
  readonly ownerChannel?: (item: CordisXPluginActivationItemV1) => boolean
  readonly leases: PluginGenerationGraphLease[]
  readonly server: () => Promise<PluginGenerationArtifactServer>
  readonly current: () => boolean
}): Promise<{
  readonly unavailable: ReadonlySet<string>
  readonly managedOwners: ReadonlyMap<string, string>
  readonly needsIdentityProjection: boolean
}> {
  const classified = await classifyServiceRendererInstalledGraphs(input)
  await leaseServiceRendererInstalledGraphs({
    homeDir: input.homeDir,
    activeEntries: classified.activeEntries,
    leases: input.leases,
    server: input.server,
    current: input.current,
  })
  return {
    unavailable: classified.unavailable,
    managedOwners: classified.managedOwners,
    needsIdentityProjection: classified.needsIdentityProjection,
  }
}

/** Keep verified metadata without exposing code, config or service declarations. */
export function unavailableInstalledPlugin(
  plugin: CordisXConfigPlugin,
  alias: string,
  permissionManifest?: CordisXPluginManifestV4 | CordisXPluginManifestV16,
): CordisXConfigPlugin {
  if (!plugin.package) throw new Error('renderer-bootstrap-plugin-unsupported')
  return {
    id: plugin.id,
    entry: path.join('/', '__cordisx_unavailable__', plugin.id),
    source: alias,
    enabled: plugin.enabled,
    config: {},
    ...(plugin.revision === undefined ? {} : { revision: plugin.revision }),
    package: {
      ...plugin.package,
      ...(plugin.package.canonicalSource === undefined ? {} : { canonicalSource: alias }),
    },
    readme: '',
    readmes: {},
    documents: [],
    standaloneUnavailable: true,
    ...(permissionManifest === undefined ? {} : { standalonePermissionManifest: permissionManifest }),
  }
}

/** Replace owner identity and documentation with the session-bound projection. */
export function projectInstalledPlugin(
  plugin: CordisXConfigPlugin,
  alias: string,
  unavailable: boolean,
  permissionManifest?: CordisXPluginManifestV4 | CordisXPluginManifestV16,
): CordisXConfigPlugin {
  if (unavailable) return unavailableInstalledPlugin(plugin, alias, permissionManifest)
  if (!plugin.package) throw new Error('renderer-bootstrap-plugin-unsupported')
  return {
    ...plugin,
    source: alias,
    package: {
      ...plugin.package,
      ...(plugin.package.canonicalSource === undefined ? {} : { canonicalSource: alias }),
    },
    readme: '',
    readmes: {},
    documents: [],
  }
}

/** Project settings separately from unavailable executable graphs. */
export function projectInstalledPermissionSettings(input: {
  readonly identity: ServiceRendererIdentityProjection
  readonly context: ManagerRendererChannelContext
  readonly active: CordisXPluginActivationRecordV1
  readonly plugins: readonly CordisXConfigPlugin[]
  readonly displayPlugins: readonly CordisXConfigPlugin[]
  readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
  readonly aliases: ReadonlyMap<string, string>
  readonly unavailable: ReadonlySet<string>
  readonly canReviewUnavailable: boolean
}) {
  const unavailablePolicyPlugins = new Set(
    input.canReviewUnavailable
      ? input.active.plugins.filter(item => item.enabled && input.unavailable.has(item.id)).map(item => item.id)
      : [],
  )
  const policies = input.plugins.flatMap(plugin => {
    const unavailable = input.unavailable.has(plugin.id)
    const item = input.active.plugins.find(value => value.id === plugin.id)
    if (unavailable && !unavailablePolicyPlugins.has(plugin.id)) return []
    return input.identity.projectManagerPolicies(
      input.context,
      input.aliases.get(plugin.id)!,
      plugin.id,
      input.policies,
      unavailable ? item : undefined,
    )
  })
  const plugins = input.displayPlugins.map(plugin => {
    const unavailable = input.unavailable.has(plugin.id)
    const item = input.active.plugins.find(value => value.id === plugin.id)
    const alias = input.aliases.get(plugin.id)!
    const permissionManifest = unavailable && unavailablePolicyPlugins.has(plugin.id) && item
      ? input.identity.unavailablePolicyManifest(input.context, alias, item)
      : undefined
    const projected = projectInstalledPlugin(plugin, alias, unavailable, permissionManifest)
    if (unavailable || !item) return projected
    const owner = input.identity.resolveHistory(input.context, alias, item)
    return { ...projected, navigationSourceKey: managerRouteSource(input.context.profileId, owner.id, owner.source) }
  })
  return { policies, plugins, unavailablePolicyPlugins }
}
