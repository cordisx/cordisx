import { pathToFileURL } from 'node:url'
import type { CordisXConfig } from './config.js'
import type { BuildRendererBundleOptions } from './bundle.js'
import type { OwnerDocumentPrincipalBinding } from './owner-document-rpc.js'
import type { HostServiceCapabilityOwner } from '../service-capability-ownership.js'
import type { StandaloneBootstrapConfigV1 } from './standalone-renderer-source.js'

/** Build the secret-free JSON config passed to the immutable static standalone runtime entry. */
export function buildStandaloneBootstrapConfig(input: {
  readonly config: CordisXConfig
  readonly options: BuildRendererBundleOptions
  readonly version: string
  readonly providers: readonly { readonly id: string; readonly displayName: string }[]
  readonly permission: NonNullable<BuildRendererBundleOptions['permission']>
  readonly enabledIndexes: ReadonlyMap<string, number>
  readonly pluginBundles: readonly { readonly artifactGeneration: string }[]
  readonly readmes: readonly {
    readonly default?: string
    readonly localized: Readonly<Record<string, string>>
  }[]
  readonly documentSets: readonly { readonly documents: readonly unknown[] }[]
  readonly ownerDocumentBindings: readonly OwnerDocumentPrincipalBinding[] | undefined
  readonly nativeSessionBridgeToken: string | undefined
  readonly serviceCapabilityOwners: readonly (HostServiceCapabilityOwner & {
    readonly runtimeGeneration: string
    readonly moduleGeneration: string
  })[]
}): StandaloneBootstrapConfigV1 {
  const {
    config,
    options,
    version,
    providers,
    permission,
    enabledIndexes,
    pluginBundles,
    readmes,
    documentSets,
    ownerDocumentBindings,
    nativeSessionBridgeToken,
    serviceCapabilityOwners,
  } = input
  return {
    version: 1,
    certifiedWebPublicKey: options.standaloneCertifiedPublicKey ?? null,
    plugins: config.plugins.map((plugin, pluginIndex) => {
      const index = enabledIndexes.get(plugin.id)
      const graphModule = index !== undefined ? plugin.runtimeGraph : undefined
      const readme = readmes[pluginIndex]
      const localizedReadmes = readme === undefined ? {} : {
        ...(readme.default === undefined ? {} : { default: readme.default }),
        ...readme.localized,
      }
      return {
        id: plugin.id,
        source: plugin.source ?? pathToFileURL(plugin.entry).href,
        enabled: plugin.enabled,
        config: plugin.config,
        revision: plugin.revision ?? 0,
        ...(plugin.navigationSourceKey === undefined ? {} : { navigationSourceKey: plugin.navigationSourceKey }),
        ...(readme?.default === undefined ? {} : { readme: readme.default }),
        ...(Object.keys(localizedReadmes).length === 0 ? {} : { readmes: localizedReadmes }),
        ...(documentSets[pluginIndex]?.documents.length ? { documents: documentSets[pluginIndex]!.documents } : {}),
        ...(plugin.manifest === undefined ? {} : { manifest: plugin.manifest }),
        ...(plugin.package === undefined ? {} : { package: plugin.package }),
        ...(plugin.distributionArtifact === undefined ? {} : { distributionArtifact: plugin.distributionArtifact }),
        ...(plugin.development === undefined ? {} : { development: plugin.development }),
        ...(index !== undefined && plugin.package === undefined
          ? { artifactGeneration: pluginBundles[index]!.artifactGeneration }
          : {}),
        ...(plugin.package === undefined && graphModule !== undefined ? { standaloneConfiguredGraph: true } : {}),
        ...(plugin.standaloneUnavailable === true ? { standaloneUnavailable: true } : {}),
        ...(plugin.standalonePermissionManifest === undefined
          ? {}
          : { standalonePermissionManifest: plugin.standalonePermissionManifest }),
        ...(plugin.standalonePolicySessions === undefined
          ? {}
          : { standalonePolicySessions: plugin.standalonePolicySessions }),
        ...(plugin.package !== undefined && graphModule !== undefined ? { standaloneInstalledGraph: true } : {}),
      }
    }),
    metadata: {
      version,
      executionPlatform: options.executionPlatform ?? (process.platform === 'win32' ? 'win32' : 'posix'),
      providers,
      profileId: permission.profileId,
      permissionPolicies: permission.policies,
      ...(permission.ownerSnapshot === true ? { ownerPermissionSnapshot: true } : {}),
      ...(permission.nativeOwnerReview === true ? { nativeOwnerPermissionReview: true } : {}),
      ...(options.ownerPolicyVerification === undefined
        ? {}
        : { ownerPolicyVerification: options.ownerPolicyVerification }),
      hostKind: 'standalone',
      standaloneRendererId: options.standaloneOwner!.rendererId,
      ...(options.standaloneOwner!.installedPermissionPolicy === true ? { standaloneInstalledPolicyReview: true } : {}),
      ...(options.standaloneOwner!.configuredChannelPermissionPolicy === true
        ? { standaloneConfiguredPolicyReview: true }
        : {}),
      ...((options.standaloneOwner!.configuredPluginPermissionPolicy?.length ?? 0) > 0
        ? { standaloneConfiguredPluginPolicyReview: options.standaloneOwner!.configuredPluginPermissionPolicy }
        : {}),
      ...(options.managerPresentationMode === undefined
        ? {}
        : { managerPresentationMode: options.managerPresentationMode }),
      ...(options.nativeAppVersion === undefined ? {} : { nativeAppVersion: options.nativeAppVersion }),
      ...(config.codex.agentLoopBackend === 'mock' ? { agentLoopBackend: 'mock' } : {}),
      ...(options.appId === undefined ? {} : { appId: options.appId }),
      ...(options.iconThemePreference === undefined ? {} : { iconThemePreference: options.iconThemePreference }),
      ...(options.iconThemePreferenceBridgeToken === undefined
        ? {}
        : { iconThemePreferenceBridgeToken: options.iconThemePreferenceBridgeToken }),
      ...(options.generation === undefined ? {} : { generation: options.generation }),
      ...(options.providerBridgeToken === undefined ? {} : { providerBridgeToken: options.providerBridgeToken }),
      ...(options.agentHistoryBridgeToken === undefined
        ? {}
        : { agentHistoryBridgeToken: options.agentHistoryBridgeToken }),
      ...(options.configBridgeToken === undefined ? {} : { configBridgeToken: options.configBridgeToken }),
      ...(options.standaloneDesktopPackageConfig === undefined
        ? {}
        : { standaloneDesktopPackageConfig: options.standaloneDesktopPackageConfig }),
      ...(options.playgroundAgentSessionStoreToken === undefined
        ? {}
        : { playgroundAgentSessionStoreToken: options.playgroundAgentSessionStoreToken }),
      ...(options.playgroundSessionScenarios === undefined
        ? {}
        : { playgroundSessionScenarios: options.playgroundSessionScenarios }),
      ...(ownerDocumentBindings === undefined ? {} : { ownerDocumentBindings }),
      ...(nativeSessionBridgeToken === undefined ? {} : { nativeSessionBridgeToken }),
      ...(options.serviceConfigBridgeToken === undefined
        ? {}
        : { serviceConfigBridgeToken: options.serviceConfigBridgeToken }),
      ...(options.channelCredentialBridgeToken === undefined
        ? {}
        : { channelCredentialBridgeToken: options.channelCredentialBridgeToken }),
      ...(options.channelActionsBridgeToken === undefined
        ? {}
        : { channelActionsBridgeToken: options.channelActionsBridgeToken }),
      ...(options.agentContextBridgeToken === undefined
        ? {}
        : { agentContextBridgeToken: options.agentContextBridgeToken }),
      ...(options.pluginLifecycleBridgeToken === undefined
        ? {}
        : { pluginLifecycleBridgeToken: options.pluginLifecycleBridgeToken }),
      ...(options.pluginManagement === undefined ? {} : { pluginManagement: options.pluginManagement }),
      ...(options.pluginBundleSnapshot === undefined ? {} : { pluginBundleSnapshot: options.pluginBundleSnapshot }),
      ...(options.certifiedPermissionChannelToken === undefined
        ? {}
        : { certifiedPermissionChannelToken: options.certifiedPermissionChannelToken }),
      ...(options.managedServiceUICapabilities === undefined
        ? {}
        : { managedServiceCapabilities: options.managedServiceUICapabilities }),
      ...(options.startupHostCapability === undefined ? {} : { startupHostCapability: options.startupHostCapability }),
      ...(options.pluginActivation === undefined ? {} : { pluginActivation: options.pluginActivation }),
      ...(options.initialRegistryEpoch === undefined ? {} : { initialRegistryEpoch: options.initialRegistryEpoch }),
      ...(options.channelManager === undefined ? {} : { channelManager: options.channelManager }),
      ...(serviceCapabilityOwners.length === 0 ? {} : { serviceCapabilityOwners }),
      ...(permission.bridgeToken === undefined ? {} : { permissionBridgeToken: permission.bridgeToken }),
    },
  }
}
