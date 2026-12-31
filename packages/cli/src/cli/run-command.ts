import { productionStartupReady } from './production-startup-ready.js'
import { startupTerminalRequests } from '../launcher/startup-provider-admission.js'
import { abortable } from '../launcher/cdp-session.js'
import { createProductionManagedServiceLifecycle } from './production-managed-services.js'
import { createDesktopManagerOwnerIfEligible } from './desktop-manager-owner.js'
import { createCliProxyStartupMarker } from './cli-proxy-startup.js'
import { kernelOperationLockSupported } from '../launcher/kernel-operation-lock.js'
import { acquireProfileRuntimeOwner } from '../launcher/profile-runtime-owner.js'
import { createStartupLifetime } from './startup-lifetime.js'
import { createStartupHostBridge } from './startup-host-bridge.js'
import { recordRuntimeGeneration, runWithLaunchDiagnostics } from './launch-diagnostics.js'
import { loadManagedSourceTrustNow } from '../launcher/managed-source-trust.js'
import path from 'node:path'
import { configuredPluginDocuments } from '../launcher/plugin-documents.js'
import {
  createNativeSubmissionComposition,
  NativeSubmissionCompatibilityError,
  type NativeSubmissionComposition,
} from '../launcher/native-submission-composition.js'
import { nativeSubmissionCatalogOptions } from './native-submission-catalog-options.js'
import { codexHomeOfPlan, modelServiceLaunchHook } from '../launcher/model-service-projection.js'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { rendererAgentContext } from './renderer-agent-context.js'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { loadHomeConfig } from '../config/home-config.js'
import { buildRendererBundle, type BuildRendererBundleOptions } from '../launcher/bundle.js'
import { CdpPluginLifecycleRuntime } from '../launcher/cdp.js'
import { findPackageRoot, localDevelopmentPluginIdentity } from '../launcher/development.js'
import { createNativeViteEntityGenerationHandler, startNativeViteServer } from '../launcher/vite-development.js'
import { createPublisherGrantForHome } from './publisher-grant-composition.js'
import {
  type CordisXConfig,
  findCordisXProjectConfig,
  loadConfig,
  resolveCordisXProjectConfig,
} from '../launcher/config.js'
import {
  acquireCodexProfileLaunchLease,
  type IsolatedCodexProfile,
  prepareIsolatedCodexProfile,
  resolveCodexExecutable,
  terminateIsolatedCodex,
} from '../launcher/process.js'
import { cleanupPrelaunch } from './injected-host-cleanup.js'
import { type CordisXDevInvocation, type CordisXLauncherOptions } from './parse.js'
import { ProviderFleet } from '../providers/fleet.js'
import { resolveLocalCodexProviderConfig } from '../providers/config.js'
import type { CodexProviderConfig } from '../providers/contracts.js'
import { CodexAgentHistoryHost } from '../launcher/agent-history.js'
import { type ConfigBridgeHandler, createConfigBridgeHandler } from '../launcher/config-rpc.js'
import { type HostSecretState, HostServiceConfigNarrowApi } from '../launcher/service-config.js'
import { createServiceConfigBridgeHandler, type ServiceConfigBridgeHandler } from '../launcher/service-config-rpc.js'
import { type ChannelCredentialBridgeHandler } from '../launcher/channel-credential-rpc.js'
import type { ChannelActionsBridgeHandler } from '../launcher/channel-actions-rpc.js'
import {
  CLI_PROXY_PROVIDER_RUNTIME_CONFIG_CONTRACT,
  CLI_PROXY_PROVIDER_RUNTIME_CONFIG_INITIAL,
  CLI_PROXY_PROVIDER_RUNTIME_SERVICE_ID,
  CLI_PROXY_PROVIDER_STARTUP_CONFIG_CONTRACT,
  parseCliProxyProviderStartupConfig,
  resolveCliProxyProviderConfigs,
} from '../providers/cli-proxy-service-config.js'
import type { CordisXPluginIdentity } from '../platform-contracts.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { CordisXCertifiedPermissionProjectionV1 } from '../permission-contracts.js'
import { type PermissionPersistenceContext, PluginPermissionIdentityRegistry } from '../launcher/permission-rpc.js'
import { OfficialPluginProvenanceAuthority } from '../launcher/official-plugin-provenance.js'
import type { IconThemePreferencePersistenceContext } from '../launcher/icon-theme-rpc.js'
import { PluginActivationStore } from '../launcher/plugin-activation.js'
import { PluginLifecycleCoordinator } from '../launcher/plugin-lifecycle.js'
import type { PluginLifecycleBridgeHandler } from '../launcher/plugin-lifecycle-rpc.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  type CordisXPluginActivationRecordV1,
} from '../plugin-lifecycle-contracts.js'
import type { CordisXPluginBundleManagerSnapshotV1 } from '../plugin-bundle-contracts.js'
import type { RollbackPlan } from '../launcher/packages/authority.js'
import { bundledPluginEntry } from '../launcher/bundled-plugin.js'
import { OwnerDocumentStore } from '../launcher/owner-document-store.js'
import { EntityDirectoryAuthority } from '../launcher/entity-directory.js'
import { createEntityBridgeHandler } from '../launcher/entity-rpc.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import {
  type PluginGenerationArtifactServer,
  startPluginGenerationArtifactServer,
} from '../launcher/plugin-generation-loader.js'
import { AgentLoopAuthority } from '../launcher/agent-loop-authority.js'
import { createCliProxyPlatformProviderBatch } from '../launcher/cli-proxy-platform-provider-batch.js'
import { PackagePluginServiceConfigStore } from '../launcher/package-plugin-service-config.js'
import { PlatformProviderPluginLifecycleRuntime } from '../launcher/platform-provider-plugin-lifecycle.js'
import { stagePluginPackageSourceV1 } from '../launcher/packages/index.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13, normalizePluginManifestV13 } from '../runtime-exact-request-permissions.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V14, normalizePluginManifestV14 } from '../launcher/latest-runtime-manifest.js'
import { deployBundledCordisXSkill, deployBundledCordisXSkills } from '../launcher/builtin-skill.js'
import {
  createOwnerDocumentBridgeHandler,
  entityInstallationId,
  type OwnerDocumentBridgeHandler,
  OwnerDocumentLeaseRegistry,
} from '../launcher/owner-document-rpc.js'
import { ManagedServicePluginLifecycleRuntime } from '../launcher/managed-service-plugin-lifecycle.js'
import {
  agentHistoryHost,
  assertProductionGraphLaunchOwnership,
  cliProxyServiceConfigApis,
  codexHome,
  type CordisXCliRuntime,
  deployBuiltinSkillsWithoutOverwritingUserChanges,
  deployBuiltinSkillWithoutOverwritingUserChanges,
  localDevelopmentHostConfig,
  pluginIdentities,
  printPlan,
  providerConfigs,
  recoveredActivation,
  rootFromConfigPath,
  runInjectedHost,
  waitForAbort,
  waitForExit,
  waitForHostExitAfterReadiness,
} from './run-support.js'
import {
  buildRendererComposition,
  createProductionGraphBootstrap,
  createRendererLifecycleProjection,
  loadActiveBrowserGraphs,
  type RendererComposition,
} from './renderer-composition.js'
import type { PreparedRunCommand } from './run-command-dispatch.js'
import { shouldEnableNativeSubmission } from './native-submission-launch-policy.js'
import { createChannelLaunchBridges, createRendererChannelComposition } from './renderer-channel-composition.js'
import { createManagerChannelCredentials, managerUserAuthorities } from './manager-channel-credentials-composition.js'
import {
  configuredChannelManagementToolHandler,
  configuredLaunchCleanup,
  createDesktopChannelConsumer,
  desktopChannelCatalogOptions,
} from './channel-consumer-composition.js'
import { chatExecutionOperation } from '../launcher/chat-execution-operation.js'
import { createSupervisorRuntime } from './supervisor-runtime.js'
import {
  managerNativeAppVersion,
  prepareProductionHostBootstrap,
  type ProductionHostBootstrap,
} from './production-host-bootstrap.js'
import {
  nativeCatalogExport,
  nativeCodexOperations,
  openProductionPluginManagementComposition,
  type ProductionPluginManagementComposition,
} from './production-plugin-management.js'

export async function runCordisXCli(argv: readonly string[], runtime: CordisXCliRuntime = {}): Promise<void> {
  await runWithLaunchDiagnostics(argv, runtime, runPreparedCordisXCli)
}
async function runPreparedCordisXCli(prepared: PreparedRunCommand, runtime: CordisXCliRuntime): Promise<void> {
  const { invocation, stdout, environment, configPath, selection, adapter, appId } = prepared
  const startupLifetime = createStartupLifetime(runtime.internalSignal)
  let hasManagedBackends = false
  const supervisorRuntime = await createSupervisorRuntime(environment, {
    enableManagedConsole: () => hasManagedBackends,
  })
  let releaseRuntimeOwner: (() => Promise<void>) | undefined
  let startupBridge: ReturnType<typeof createStartupHostBridge> | undefined
  const runHost = runtime.internalRunInjectedHost ?? runInjectedHost
  let bootstrap: ProductionHostBootstrap | undefined
  let plan: ProductionHostBootstrap['plan']
  let debugPort: ProductionHostBootstrap['debugPort']
  let profile: ProductionHostBootstrap['profile']
  let certifiedPermissionAuthority: OfficialPluginProvenanceAuthority | undefined
  let certifiedPermissionChannelToken: string | undefined
  let pluginGenerationArtifactServer: PluginGenerationArtifactServer | undefined
  let managedServiceLifecycleRuntime: ManagedServicePluginLifecycleRuntime | undefined
  let nativeSubmission: NativeSubmissionComposition | undefined
  let nativeSubmissionCompletion: Promise<void> | undefined
  let nativeSubmissionBootstrap: ProductionHostBootstrap['nativeSubmissionBootstrap']
  let nativeSubmissionUnavailable = false
  let rendererComposition: RendererComposition | undefined
  let productionPluginManagement: ProductionPluginManagementComposition | undefined
  let desktopManager: Awaited<ReturnType<typeof createDesktopManagerOwnerIfEligible>>
  let profileLease: ProductionHostBootstrap['profileLease']
  let prelaunchedHost: ProductionHostBootstrap['prelaunchedHost']
  let profileLeaseHandedOff = false
  let prelaunchedHostHandedOff = false
  try {
    if (runHost === runInjectedHost && !invocation.options.dryRun && kernelOperationLockSupported()) {
      releaseRuntimeOwner = await acquireProfileRuntimeOwner(rootFromConfigPath(configPath), selection.profileId)
    }
    const logicalFenceRecovery = environment.CORDISX_EXPERIMENTAL_LOGICAL_CONTINUATION === '1'
      && releaseRuntimeOwner !== undefined
    bootstrap = await prepareProductionHostBootstrap(prepared, runtime, {
      logicalFenceRecovery,
      prelaunch: runHost === runInjectedHost && supervisorRuntime.mainInspector
        && (selection.profile.providerBindings?.length ?? 0) === 0
        && environment.CORDISX_SUPERVISOR_HOME !== undefined,
      prepareNativeSubmission: runHost === runInjectedHost,
      signal: startupLifetime.signal,
      mainInspector: supervisorRuntime.mainInspector,
      markHostLaunched: async (pid, inspectorUrl, port) =>
        await supervisorRuntime.markHostLaunched(pid, inspectorUrl, port),
    })
    ;({
      plan,
      debugPort,
      profile,
      profileLease,
      prelaunchedHost,
      nativeSubmissionBootstrap,
    } = bootstrap)
    nativeSubmissionUnavailable = bootstrap.nativeSubmissionUnavailable === true
    certifiedPermissionAuthority = await OfficialPluginProvenanceAuthority.open({
      homeDir: rootFromConfigPath(configPath),
      configPath,
      profileId: selection.profileId,
    }).catch(error => {
      stdout(`[cordisx] Certified permission authority unavailable; explicit review remains required: ${String(error)}`)
      return undefined
    })
    certifiedPermissionChannelToken = certifiedPermissionAuthority === undefined
      ? undefined
      : randomBytes(32).toString('hex')
    const activeCertifiedPermissionAuthority = certifiedPermissionAuthority
    pluginGenerationArtifactServer = await startPluginGenerationArtifactServer()
    const activePluginGenerationArtifactServer = pluginGenerationArtifactServer
    const configuredComposition = await loadConfig(configPath, {
      profileId: selection.profileId,
      projectRoot: rootFromConfigPath(configPath),
    })
    const currentHomeConfig = await loadHomeConfig(configPath)
    const publisherGrant = await createPublisherGrantForHome(
      rootFromConfigPath(configPath),
      currentHomeConfig.publisherGrantIssuers,
    )
    const permissionPolicies = currentHomeConfig.permissions.filter(policy =>
      policy.key.profileId === selection.profileId
    )
    const lifecycleGeneration = randomBytes(16).toString('hex')
    await recordRuntimeGeneration(lifecycleGeneration, plan?.executable)
    const lifecycleStore = new PluginActivationStore(
      rootFromConfigPath(configPath),
      selection.profileId,
      lifecycleGeneration,
    )
    const lifecycleRuntime = new CdpPluginLifecycleRuntime()
    desktopManager = await createDesktopManagerOwnerIfEligible({
      homeDir: rootFromConfigPath(configPath),
      configPath,
      appId,
      profileId: selection.profileId,
      generation: lifecycleGeneration,
      ownerStartupConfig: selection.profile.managedServiceStartupConfig,
      cdp: lifecycleRuntime,
      artifactServer: activePluginGenerationArtifactServer,
      store: lifecycleStore,
      management: () => productionPluginManagement,
      ownerVerified: releaseRuntimeOwner !== undefined,
      attach: invocation.options.attach,
      configuredPlugins: configuredComposition.plugins,
      codex: nativeCodexOperations(() => nativeSubmission),
    })
    const platformRuntime = new PlatformProviderPluginLifecycleRuntime(desktopManager?.lifecycle ?? lifecycleRuntime)
    managedServiceLifecycleRuntime = createProductionManagedServiceLifecycle({
      runtime: platformRuntime,
      homeDir: rootFromConfigPath(configPath),
      profileId: selection.profileId,
      generation: lifecycleGeneration,
      environment: runtime.env ?? process.env,
      store: lifecycleStore,
      startupConfig: selection.profile.managedServiceStartupConfig,
      managedServiceOptions: selection.profile.managedServiceOptions,
      nativeManagedConsole: supervisorRuntime.managedConsole,
      dryRun: invocation.options.dryRun,
    })
    const lifecycleTransactionRuntime = managedServiceLifecycleRuntime
    const disposeLifecycle = () => void lifecycleTransactionRuntime.dispose().catch(() => undefined)
    startupLifetime.signal.addEventListener('abort', disposeLifecycle, { once: true })
    startupLifetime.signal.throwIfAborted()
    const configuredIds = new Set(configuredComposition.plugins.map(plugin => plugin.id))
    const pluginLifecycleCoordinator = new PluginLifecycleCoordinator({
      homeDir: rootFromConfigPath(configPath),
      profileId: selection.profileId,
      runtimeGeneration: lifecycleGeneration,
      permissionPolicies,
      loadPermissionPolicies: async () =>
        (await loadHomeConfig(configPath)).permissions
          .filter(policy => policy.key.profileId === selection.profileId),
      runtime: desktopManager?.coordinateLifecycle(lifecycleTransactionRuntime) ?? lifecycleTransactionRuntime,
      pluginGenerationArtifactServer: activePluginGenerationArtifactServer,
      reservedPluginIds: [...configuredIds],
      ...(activeCertifiedPermissionAuthority === undefined ? {} : {
        certifiedPermissionForArtifact: async (
          artifact: Readonly<{
            source: string
            pluginId: string
            version: string
            integrity: `sha256:${string}`
          }>,
        ) => {
          try {
            // Marketplace validates sha256 at its Launcher boundary; the public type is wider.
            return (await activeCertifiedPermissionAuthority.lookupOrRefreshOfficial(artifact)).projection as
              | CordisXCertifiedPermissionProjectionV1
              | undefined
          } catch (error) {
            stdout(
              `[cordisx] Certified permission lookup unavailable; explicit review remains required: ${String(error)}`,
            )
            return undefined
          }
        },
      }),
    })
    const pluginManagementToken = randomBytes(32).toString('hex')
    const recoveryPlans = await pluginLifecycleCoordinator.prepareRecovery()
    if (recoveryPlans.length > 1) {
      throw new Error('multiple shared registry rollback recoveries require separate launcher runs')
    }
    const recoveryPlan = recoveryPlans[0]
    const initialActivation = recoveryPlan === undefined
      ? undefined
      : recoveredActivation(recoveryPlan, lifecycleGeneration)
    const packageGraphs = await loadActiveBrowserGraphs(lifecycleStore, initialActivation, {
      homeDir: rootFromConfigPath(configPath),
      artifactServer: activePluginGenerationArtifactServer,
      lifecycleRuntime,
    })
    const { activatedPlugins } = packageGraphs
    hasManagedBackends = packageGraphs.hasManagedBackends
    const activeLifecycleActivation = initialActivation ?? await lifecycleStore.loadActive()
    desktopManager?.initialize(activeLifecycleActivation, recoveryPlan !== undefined, managedServiceLifecycleRuntime)
    const startupSession = await managedServiceLifecycleRuntime.initialize(activeLifecycleActivation)
    startupBridge = createStartupHostBridge(managedServiceLifecycleRuntime, selection.profileId, lifecycleGeneration)
    const permissionIdentities = new PluginPermissionIdentityRegistry([
      ...pluginIdentities(configuredComposition),
      ...pluginIdentities({ ...configuredComposition, plugins: activatedPlugins }),
    ])
    lifecycleRuntime.setPermissionIdentities(permissionIdentities)
    const collision = activatedPlugins.find(plugin => configuredIds.has(plugin.id))
    if (collision !== undefined) throw new Error(`launcher-configured plugin already owns package id ${collision.id}`)
    const composition: CordisXConfig = {
      ...configuredComposition,
      plugins: [...configuredComposition.plugins, ...activatedPlugins],
    }
    const channel = await createRendererChannelComposition({
      composition,
      dryRun: invocation.options.dryRun,
      appId,
      profileId: selection.profileId,
      configPath,
      homeDir: rootFromConfigPath(configPath),
      generation: lifecycleGeneration,
      environment: runtime.env ?? process.env,
    }, { runtimeGeneration: lifecycleGeneration, profileOwnerVerified: releaseRuntimeOwner !== undefined })
    if (channel.plugin && channel.service) desktopManager?.bindConfiguredChannel(channel.plugin, channel.service)
    const channelService = channel.service
    const { consumer: channelConsumer, tools: channelTools, logicalOwner, dispose: disposeChannel } =
      await createDesktopChannelConsumer({
        documents: input => configuredPluginDocuments(composition.plugins, input),
        service: channelService,
        logicalRecovery: logicalFenceRecovery,
        ...(nativeSubmissionBootstrap ? { nativeBootstrap: nativeSubmissionBootstrap } : {}),
        homeDir: rootFromConfigPath(configPath),
        configPath,
        appId,
        profileId: selection.profileId,
        native: () => nativeSubmission?.channelSession,
        report: code => stdout('[cordisx-channel] ' + JSON.stringify({ event: 'consumer-error', code })),
      })
    const channelManager = channel.manager
    const channelCredentialBridgeToken = channel.credentialBridgeToken
    const channelActionsBridgeToken = channel.actionsBridgeToken
    const agentContext = rendererAgentContext()
    const rendererLifecycle = createRendererLifecycleProjection({
      homeDir: rootFromConfigPath(configPath),
      profileId: selection.profileId,
      generation: lifecycleGeneration,
      pluginLifecycleCoordinator,
      lifecycleRuntime,
      managedServiceLifecycleRuntime,
    })
    const {
      token: pluginLifecycleBridgeToken,
      pluginBundleCoordinator,
      pluginLifecycle,
      managedServiceActivation,
      managedServiceUICapabilities,
    } = rendererLifecycle
    const managedServiceUI = startupBridge
    const nativeCatalogOptions = {
      contextObserver: agentContext.observer,
      ...desktopChannelCatalogOptions(channelService, channelConsumer, channelTools, logicalOwner),
      ...(runtime.internalRemoteTerminalProvider === undefined
        ? {}
        : { remoteTerminalProvider: runtime.internalRemoteTerminalProvider }),
      ...nativeSubmissionCatalogOptions(
        rootFromConfigPath(configPath),
        selection.profileId,
        selection.profile,
        environment,
        plan?.environment,
        undefined,
        currentHomeConfig.environmentVariables,
        currentHomeConfig.providers,
        invocation.options,
      ),
    }
    if (
      nativeSubmissionBootstrap !== undefined && plan !== undefined
      && shouldEnableNativeSubmission({
        platform: runtime.internalNativeSubmissionPlatform ?? process.platform,
        adapterId: adapter.id,
        preference: (runtime.env ?? process.env).CORDISX_EXPERIMENTAL_NATIVE_SUBMISSION,
      })
    ) {
      nativeSubmissionCompletion = nativeSubmissionBootstrap.complete(
        managedServiceActivation,
        codexHome({ ...environment, ...plan.environment }),
        {
          ...nativeCatalogOptions,
          onStage: event => stdout('[cordisx-startup] ' + JSON.stringify({ event, at: Date.now() })),
        },
      ).then(composition => {
        nativeSubmission = composition
        channelConsumer?.setNativeExtras(() => nativeSubmission?.channelSession)
      })
      void nativeSubmissionCompletion.catch(() => undefined)
    }
    const nativeAppVersion = await managerNativeAppVersion(environment, plan?.executable)
    const compatibility = await nativeSubmissionBootstrap?.modelSelectionCompatibility
    rendererComposition = await buildRendererComposition(composition, stdout, {
      ...(compatibility === undefined ? {} : { nativeModelSelectionCompatibility: compatibility }),
      ...(environment.CORDISX_EXPERIMENTAL_MANAGER_WORKSPACE === '1'
        ? { managerPresentationMode: 'workspace' as const }
        : {}),
      ...(nativeAppVersion === undefined ? {} : { nativeAppVersion }),
      appId,
      profileId: selection.profileId,
      ...(selection.profile.iconTheme === undefined ? {} : { iconThemePreference: selection.profile.iconTheme }),
      writable: true,
      permission: {
        profileId: selection.profileId,
        policies: permissionPolicies,
        persistent: true,
      },
      generation: lifecycleGeneration,
      pluginLifecycle: {
        token: pluginLifecycleBridgeToken,
        activation: activeLifecycleActivation,
        ...(recoveryPlan === undefined ? {} : { registryEpoch: recoveryPlan.rollbackRegistryEpoch }),
      },
      pluginManagement: { token: pluginManagementToken, profileId: selection.profileId },
      pluginBundles: await pluginBundleCoordinator.snapshot(),
      ...(certifiedPermissionChannelToken === undefined ? {} : { certifiedPermissionChannelToken }),
      ...(channelManager === undefined ? {} : { channelManager }),
      ...(channel.serviceCapabilityOwners === undefined
        ? {}
        : { serviceCapabilityOwners: channel.serviceCapabilityOwners }),
      ...(channelCredentialBridgeToken === undefined ? {} : { channelCredentialBridgeToken }),
      ...(channelActionsBridgeToken === undefined ? {} : { channelActionsBridgeToken }),
      agentContextBridgeToken: agentContext.token,
      managedServiceUICapabilities,
      startupHostCapability: startupBridge.capability,
      productionGraph: !invocation.options.attach,
      ...(runtime.internalBuildRendererBundle === undefined
        ? {}
        : { internalBuildRendererBundle: runtime.internalBuildRendererBundle }),
    })
    const productionGraphBootstrap = createProductionGraphBootstrap({
      rendererComposition,
      configuredComposition,
      configPath,
      profileId: selection.profileId,
      lifecycleStore,
      lifecycleRuntime,
      pluginBundleCoordinator,
      managedServiceLifecycleRuntime,
      loadChannelManagerProjection: channel.loadManagerProjection,
    })
    const documentLeases = new OwnerDocumentLeaseRegistry({
      stable: pluginIdentities(configuredComposition).map(identity => ({
        source: identity.source,
        pluginId: identity.id,
      })),
      active: activatedPlugins.flatMap(plugin =>
        plugin.enabled && plugin.package !== undefined
          ? [{
            source: plugin.source ?? pathToFileURL(plugin.entry).href,
            pluginId: plugin.id,
            moduleGeneration: plugin.package.moduleGeneration,
          }]
          : []
      ),
    })
    const configBridge = rendererComposition.configBridgeToken === undefined
      ? undefined
      : createConfigBridgeHandler({
        token: rendererComposition.configBridgeToken,
        profileId: selection.profileId,
        generation: rendererComposition.generation,
        configPath,
        composition,
        packagePlugins: {
          homeDir: rootFromConfigPath(configPath),
          runtimeGeneration: lifecycleGeneration,
          ...(desktopManager === undefined ? {} : {
            mutate: async (request, seat, action) =>
              await desktopManager!.packageConfigWrites.handle(request, seat, action),
          }),
        },
      })
    if (configBridge && desktopManager) desktopManager.enablePackageConfigWrites(configBridge.generation)
    const ownerDocumentHandler = createOwnerDocumentBridgeHandler({
      onDiagnostic: event => stdout(`[cordisx] HTTP transport ${JSON.stringify(event)}`),
      localWalletHomeDir: rootFromConfigPath(configPath),
      managedSourcesNow: () => loadManagedSourceTrustNow(rootFromConfigPath(configPath), selection.profileId),
      managedSources: async () =>
        (await import('../launcher/managed-source-trust.js')).loadManagedSourceTrust(
          rootFromConfigPath(configPath),
          selection.profileId,
        ),
      plugins: composition.plugins,
      secret: rendererComposition.ownerDocumentSecret,
      profileId: selection.profileId,
      generation: rendererComposition.generation,
      store: new OwnerDocumentStore(rootFromConfigPath(configPath)),
      principalAllowed: principal => documentLeases.allowed(principal),
    })
    const entityAuthority = new EntityDirectoryAuthority(rootFromConfigPath(configPath), selection.profileId)
    for (const plugin of composition.plugins.filter(item => item.enabled)) {
      const installationId = entityInstallationId(selection.profileId, plugin.id)
      const binding = { profileId: selection.profileId, installationId, pluginId: plugin.id, pluginGeneration: 1 }
      if (plugin.package === undefined) {
        entityAuthority.register(binding, [])
        continue
      }
      const staged = await loadStagedPluginPackage(rootFromConfigPath(configPath), plugin.package.digest)
      const declarations = staged.entityTemplates.map(template => template.declaration)
      entityAuthority.register(binding, declarations)
      const materialized = await entityAuthority.materialize(
        binding,
        staged.manifest.version,
        staged.digest,
        staged.entityTemplates,
      )
      const rejected = materialized.find(result => result.status === 'rejected')
      if (rejected !== undefined) throw new Error(`entity template ${rejected.agentId} was rejected: ${rejected.code}`)
    }
    const entityBridge = createEntityBridgeHandler({
      secret: rendererComposition.ownerDocumentSecret,
      profileId: selection.profileId,
      generation: rendererComposition.generation,
      authority: entityAuthority,
      principalAllowed: principal => documentLeases.allowed(principal),
    })
    const ownerDocuments = Object.assign(ownerDocumentHandler, { entities: entityBridge })
    lifecycleRuntime.setOwnerDocumentAuthority({ leases: documentLeases, issue: ownerDocuments.issue })
    lifecycleRuntime.setEntityAuthority(selection.profileId, entityAuthority)
    await runtime.internalObserveOwnerDocuments?.({
      bootstrapSource: rendererComposition.source,
      source: rendererComposition.authoritySource(),
      handler: ownerDocuments,
    })
    const permissionPersistence = rendererComposition.permissionBridgeToken === undefined ? undefined : {
      configPath,
      profileId: selection.profileId,
      token: rendererComposition.permissionBridgeToken,
      identities: pluginIdentities(configuredComposition),
      identityAllowed: (identity: CordisXPluginIdentity) => permissionIdentities.allowed(identity),
    }
    const iconThemePreferencePersistence = rendererComposition.iconThemePreferenceBridgeToken === undefined
      ? undefined
      : {
        configPath,
        appId,
        profileId: selection.profileId,
        hostGeneration: rendererComposition.generation,
        token: rendererComposition.iconThemePreferenceBridgeToken,
      } satisfies IconThemePreferencePersistenceContext
    const fleetConfigs = providerConfigs(composition, runtime.env ?? process.env)
      .filter(provider => provider.kind === 'local-codex')
    const cliProxyConfigured = composition.plugins.some(plugin => plugin.id === 'cli-proxy-api' && plugin.enabled)
    const cliProxyPackageOwned = activatedPlugins.some(plugin => plugin.id === 'cli-proxy-api' && plugin.enabled)
    const cliProxyPackageServiceConfig = cliProxyPackageOwned
      ? new PackagePluginServiceConfigStore(
        rootFromConfigPath(configPath),
        selection.profileId,
        lifecycleGeneration,
      )
      : undefined
    const markCliProxyStartupConfigApplied = createCliProxyStartupMarker({
      configured: cliProxyConfigured,
      configPath,
      profileId: selection.profileId,
      stdout,
      ...(cliProxyPackageServiceConfig === undefined ? {} : { persistence: cliProxyPackageServiceConfig.persistence }),
    })
    const launcherCliProxy = cliProxyConfigured
      ? await (async () => {
        const entry = bundledPluginEntry('plugin-cli-proxy-api')
        const staged = await stagePluginPackageSourceV1({
          kind: 'local-directory',
          location: pathToFileURL(await findPackageRoot(entry)).href,
        }, {
          homeDir: rootFromConfigPath(configPath),
          runtimeValidators: {
            [CORDISX_PLUGIN_MANIFEST_SCHEMA_V13]: value => normalizePluginManifestV13(value, 'cli-proxy-api'),
            [CORDISX_PLUGIN_MANIFEST_SCHEMA_V14]: value => normalizePluginManifestV14(value, 'cli-proxy-api'),
          },
        })
        return {
          id: staged.manifest.id,
          version: staged.manifest.version,
          digest: staged.digest,
          moduleGeneration: `launcher-cli-proxy:${lifecycleGeneration}`,
          enabled: true,
          dependencies: staged.manifest.dependencies,
          ...(staged.manifest.canonicalSource === undefined
            ? {}
            : { canonicalSource: staged.manifest.canonicalSource }),
        }
      })()
      : undefined
    const providerFleet = rendererComposition.providerBridgeToken === undefined
      ? undefined
      : await ProviderFleet.create(fleetConfigs, {
        appServer: { environment: runtime.env ?? process.env },
        agentLoopAuthority: await AgentLoopAuthority.open(rootFromConfigPath(configPath), selection.profileId),
      })
    const platformProviderServices = providerFleet === undefined
      ? undefined
      : createCliProxyPlatformProviderBatch({
        homeDir: rootFromConfigPath(configPath),
        profileId: selection.profileId,
        hostGeneration: lifecycleGeneration,
        configPath,
        rootDir: rootFromConfigPath(configPath),
        environment: runtime.env ?? process.env,
        activation: async () => await lifecycleStore.bindRuntimeGeneration(),
        ...(launcherCliProxy === undefined ? {} : { launcherCandidates: [launcherCliProxy] }),
        ...(cliProxyPackageServiceConfig === undefined
          ? {}
          : { serviceConfigPersistence: cliProxyPackageServiceConfig.persistence }),
      })
    if (providerFleet !== undefined && platformProviderServices !== undefined) {
      platformRuntime.connect(async activation =>
        await platformProviderServices.reconfigure(
          providerFleet,
          fleetConfigs,
          undefined,
          activation,
        )
      )
      try {
        if (await platformProviderServices.hasCandidates()) {
          const initialProviders = await platformProviderServices.reconfigure(
            providerFleet,
            fleetConfigs,
          )
          await initialProviders.finalize()
        }
      } catch (error) {
        await platformProviderServices.close()
        await providerFleet.close()
        throw error
      }
    }
    const closeProviderFleet = async (): Promise<void> => {
      await platformProviderServices?.close()
      await providerFleet?.close()
    }
    const serviceConfigToken = rendererComposition.serviceConfigBridgeToken
    const services: Array<
      { readonly pluginId: string; readonly serviceId: string; readonly api: HostServiceConfigNarrowApi }
    > = []
    if (serviceConfigToken !== undefined && providerFleet !== undefined) {
      services.push(...cliProxyServiceConfigApis({
        token: serviceConfigToken,
        profileId: selection.profileId,
        generation: rendererComposition.generation,
        configPath,
        rootDir: rootFromConfigPath(configPath),
        environment: runtime.env ?? process.env,
        fleet: providerFleet,
        ...(platformProviderServices === undefined ? {} : { platformProviderServices }),
        ...(cliProxyPackageServiceConfig === undefined
          ? {}
          : { persistence: cliProxyPackageServiceConfig.persistence }),
      }))
    }
    const { configApi: channelConfigApi, credentials: channelCredentialBridge, actions: channelActionsBridge } =
      createChannelLaunchBridges({
        channel,
        token: serviceConfigToken,
        profileId: selection.profileId,
        generation: rendererComposition.generation,
        configPath,
        consumer: channelConsumer,
        execution: (operation, args) => chatExecutionOperation(nativeSubmission?.channelSession, operation, args),
      })
    if (channelConfigApi) services.push({ pluginId: 'channel', serviceId: 'runtime', api: channelConfigApi })
    const managerChannel = createManagerChannelCredentials({
      ...channel,
      lifecycle: managedServiceLifecycleRuntime,
      configPath,
      profileId: selection.profileId,
      generation: lifecycleGeneration,
    }, releaseRuntimeOwner !== undefined)
    const serviceConfigBridge = serviceConfigToken === undefined || services.length === 0
      ? undefined
      : createServiceConfigBridgeHandler({
        token: serviceConfigToken,
        profileId: selection.profileId,
        generation: rendererComposition.generation,
        services,
      })
    const disposeConfiguredLaunch = configuredLaunchCleanup({
      documents: ownerDocuments,
      credentials: channelCredentialBridge,
      ...(managerChannel === undefined ? {} : { managerCredentials: managerChannel }),
      channel: disposeChannel,
      providers: closeProviderFleet,
    })
    const openManagement = () =>
      openProductionPluginManagementComposition({
        configPath,
        homeDir: rootFromConfigPath(configPath),
        appId,
        profileId: selection.profileId,
        runtimeGeneration: lifecycleGeneration,
        token: pluginManagementToken,
        coordinator: pluginLifecycleCoordinator,
        ...(certifiedPermissionAuthority === undefined ? {} : { certifiedAuthority: certifiedPermissionAuthority }),
        ...(desktopManager === undefined ? {} : desktopManager.managementOptions),
        rendererConfiguration: operation =>
          desktopManager === undefined
            ? lifecycleRuntime.pluginConfiguration(operation)
            : desktopManager.lifecycle.pluginConfiguration(operation),
        ...managerUserAuthorities(managedServiceLifecycleRuntime!, managerChannel),
        modelExport: nativeCatalogExport(() => nativeSubmission),
        codex: nativeCodexOperations(() => nativeSubmission),
        ...configuredChannelManagementToolHandler(channelTools),
        terminalProvider: startupTerminalRequests(startupSession.authority, () => nativeSubmission),
      })
    if (invocation.options.attach) {
      try {
        assertProductionGraphLaunchOwnership(true, rendererComposition.hasLoopbackGraph)
      } catch (error) {
        await disposeConfiguredLaunch()
        throw error
      }
      const debugPort = invocation.options.debugPort ?? composition.codex.debugPort
      if (invocation.options.dryRun) {
        stdout(JSON.stringify({ status: 'ready', mode: 'attach', appId, debugPort }, null, 2))
        await disposeConfiguredLaunch()
        return
      }
      productionPluginManagement = await openManagement()
      stdout('[cordisx] built-in Skill deployment skipped for --attach because the Host HOME is unknown')
      try {
        await runHost({
          source: rendererComposition.source,
          hasLoopbackGraph: rendererComposition.hasLoopbackGraph,
          pluginArtifactOrigin: activePluginGenerationArtifactServer.origin,
          productionGraphBootstrap,
          ...(rendererComposition.newDocumentSource === undefined ? {} : {
            newDocumentSource: rendererComposition.newDocumentSource,
          }),
          agentHistoryHost: agentHistoryHost(
            runtime.env ?? process.env,
            configPath,
            `${appId}:${selection.profileId}:attach`,
          ),
          agentHistoryBridgeToken: rendererComposition.agentHistoryBridgeToken,
          ...(rendererComposition.providerBridgeToken === undefined ? {} : {
            providerFleet: providerFleet!,
            providerBridgeToken: rendererComposition.providerBridgeToken,
          }),
          ...(configBridge === undefined ? {} : { configBridge }),
          ownerDocuments,
          ...(serviceConfigBridge === undefined ? {} : { serviceConfigBridge }),
          ...(channelCredentialBridge === undefined ? {} : { channelCredentialBridge }),
          ...(channelActionsBridge === undefined ? {} : { channelActionsBridge }),
          managedServiceUI,
          ...(permissionPersistence === undefined ? {} : { permissionPersistence }),
          ...(iconThemePreferencePersistence === undefined ? {} : { iconThemePreferencePersistence }),
          pluginLifecycle,
          pluginManagement: productionPluginManagement.handler,
          ...(certifiedPermissionAuthority === undefined || certifiedPermissionChannelToken === undefined ? {} : {
            certifiedPermission: {
              authority: certifiedPermissionAuthority,
              token: certifiedPermissionChannelToken,
              profileId: selection.profileId,
              runtimeGeneration: lifecycleGeneration,
            },
          }),
          debugPort,
          hostArgs: invocation.hostArgs,
          launcher: invocation.options,
          signal: startupLifetime.signal,
          onReady: productionStartupReady(startupSession, markCliProxyStartupConfigApplied, async signal => {
            await supervisorRuntime.markReady(debugPort, nativeSubmission?.installation.accountCapability, signal)
          }),
          onHostLaunched: async (pid, inspectorUrl) =>
            await supervisorRuntime.markHostLaunched(pid, inspectorUrl, debugPort),
          mainInspector: supervisorRuntime.mainInspector,
          stdout,
        })
      } finally {
        await disposeConfiguredLaunch()
      }
      return
    }
    if (plan === undefined) throw new Error('host launch plan was not resolved')
    if (selection.created) stdout(`[cordisx] created ${appId}/${selection.profileId} (${selection.profile.dataMode})`)
    printPlan(plan, stdout, invocation.options.dryRun ? 'ready' : 'launching')
    if (invocation.options.dryRun) {
      stdout(`[cordisx] loopback CDP port: ${invocation.options.debugPort ?? 'automatic'}`)
      await disposeConfiguredLaunch()
      return
    }
    if (debugPort === undefined) throw new Error('loopback CDP port was not resolved')
    const resolvedDebugPort = debugPort
    if (nativeSubmissionCompletion !== undefined) {
      stdout('[cordisx-startup] ' + JSON.stringify({ event: 'native-submission-completion-wait', at: Date.now() }))
      try {
        await abortable(nativeSubmissionCompletion, startupLifetime.signal)
        stdout(
          '[cordisx-startup] ' + JSON.stringify({ event: 'native-submission-completion-resolved', at: Date.now() }),
        )
      } catch (error) {
        if (!(error instanceof NativeSubmissionCompatibilityError)) throw error
        stdout(`[cordisx] native Desktop model providers unavailable: ${String(error)}`)
        nativeSubmissionUnavailable = true
        if (prelaunchedHost !== undefined) {
          await terminateIsolatedCodex(prelaunchedHost.child, profile)
          prelaunchedHost = undefined
        }
        await nativeSubmissionBootstrap?.close()
        nativeSubmissionBootstrap = undefined
        nativeSubmissionCompletion = undefined
      }
    }
    if (profile !== undefined && profileLease === undefined && runHost === runInjectedHost) {
      profileLease = await acquireCodexProfileLaunchLease(profile.userDataDir, { stdout })
    }
    try {
      if (
        !nativeSubmissionUnavailable
        && shouldEnableNativeSubmission({
          platform: runtime.internalNativeSubmissionPlatform ?? process.platform,
          adapterId: adapter.id,
          preference: (runtime.env ?? process.env).CORDISX_EXPERIMENTAL_NATIVE_SUBMISSION,
        })
      ) {
        try {
          if (nativeSubmissionBootstrap === undefined) {
            nativeSubmission =
              await (runtime.internalCreateNativeSubmissionComposition ?? createNativeSubmissionComposition)(
                managedServiceActivation,
                plan.executable,
                codexHome({ ...environment, ...plan.environment }),
                nativeCatalogOptions,
              )
            channelConsumer?.setNativeExtras(() => nativeSubmission?.channelSession)
          }
        } catch (error) {
          if (invocation.options.service) throw error
          stdout(`[cordisx] native Desktop model providers unavailable: ${String(error)}`)
        }
      }
      if (
        runtime.internalBuiltinSkillSourceDir !== undefined
        && runtime.internalBuiltinSkillsSourceRootDir === undefined
      ) {
        await deployBuiltinSkillWithoutOverwritingUserChanges(
          deployBundledCordisXSkill(plan, {
            sourceDir: runtime.internalBuiltinSkillSourceDir,
            ...(runtime.internalSharedHomeDir === undefined
              ? {}
              : { sharedHomeOverride: runtime.internalSharedHomeDir }),
          }),
          stdout,
        )
      } else {
        await deployBuiltinSkillsWithoutOverwritingUserChanges(
          deployBundledCordisXSkills(plan, {
            ...(runtime.internalBuiltinSkillsSourceRootDir === undefined
              ? {}
              : { sourceRootDir: runtime.internalBuiltinSkillsSourceRootDir }),
            ...(runtime.internalSharedHomeDir === undefined
              ? {}
              : { sharedHomeOverride: runtime.internalSharedHomeDir }),
          }),
          stdout,
        )
      }
      productionPluginManagement = await openManagement()
      stdout(`[cordisx] loopback CDP port: ${resolvedDebugPort}`)
      const createAgentHistoryHost = runtime.internalAgentHistoryHost ?? agentHistoryHost
      const runHostInput: Parameters<typeof runHost>[0] = {
        ...(nativeSubmission === undefined ? {} : { nativeSubmission: nativeSubmission.installation }),
        source: rendererComposition.source,
        hasLoopbackGraph: rendererComposition.hasLoopbackGraph,
        pluginArtifactOrigin: activePluginGenerationArtifactServer.origin,
        productionGraphBootstrap,
        ...(rendererComposition.newDocumentSource === undefined ? {} : {
          newDocumentSource: rendererComposition.newDocumentSource,
        }),
        agentHistoryHost: createAgentHistoryHost(
          { ...(runtime.env ?? process.env), ...plan.environment },
          configPath,
          `${appId}:${selection.profileId}:${selection.dataMode}`,
        ),
        agentHistoryBridgeToken: rendererComposition.agentHistoryBridgeToken,
        ...(rendererComposition.providerBridgeToken === undefined ? {} : {
          providerFleet: providerFleet!,
          providerBridgeToken: rendererComposition.providerBridgeToken,
        }),
        ...(configBridge === undefined ? {} : { configBridge }),
        ownerDocuments,
        ...(serviceConfigBridge === undefined ? {} : { serviceConfigBridge }),
        ...(channelCredentialBridge === undefined ? {} : { channelCredentialBridge }),
        ...(channelActionsBridge === undefined ? {} : { channelActionsBridge }),
        agentContext: agentContext.binding,
        managedServiceUI,
        ...(permissionPersistence === undefined ? {} : { permissionPersistence }),
        ...(iconThemePreferencePersistence === undefined ? {} : { iconThemePreferencePersistence }),
        pluginLifecycle,
        pluginManagement: productionPluginManagement.handler,
        ...(certifiedPermissionAuthority === undefined || certifiedPermissionChannelToken === undefined ? {} : {
          certifiedPermission: {
            authority: certifiedPermissionAuthority,
            token: certifiedPermissionChannelToken,
            profileId: selection.profileId,
            runtimeGeneration: lifecycleGeneration,
          },
        }),
        publisherGrant,
        executable: plan.executable,
        ...(hasManagedBackends ? { browserConsole: managedServiceLifecycleRuntime.browserConsoleLaunch } : {}),
        ...(prelaunchedHost === undefined ? {} : { prelaunchedHost }),
        beforeHostLaunch: modelServiceLaunchHook(currentHomeConfig, codexHomeOfPlan(plan), invocation.options, stdout),
        debugPort: resolvedDebugPort,
        hostArgs: invocation.hostArgs,
        launcher: invocation.options,
        signal: startupLifetime.signal,
        onReady: productionStartupReady(startupSession, markCliProxyStartupConfigApplied, async signal => {
          await supervisorRuntime.markReady(resolvedDebugPort, nativeSubmission?.installation.accountCapability, signal)
        }),
        onHostLaunched: async (pid, inspectorUrl) =>
          await supervisorRuntime.markHostLaunched(pid, inspectorUrl, resolvedDebugPort),
        mainInspector: supervisorRuntime.mainInspector,
        ...(supervisorRuntime.startupNavigation === undefined
          ? {}
          : { startupNavigation: supervisorRuntime.startupNavigation }),
        ...(profile === undefined ? {} : { profile }),
        ...(profileLease === undefined ? {} : { profileLease }),
        environment: {
          ...nativeCatalogOptions.nativeDiscoveryEnvironment,
          ...nativeSubmission?.environment,
        },
        stdout,
      }
      profileLeaseHandedOff = profileLease !== undefined
      prelaunchedHostHandedOff = prelaunchedHost !== undefined
      await runHost(runHostInput)
    } finally {
      await disposeConfiguredLaunch()
    }
  } catch (error) {
    await supervisorRuntime.markFailed(error instanceof Error ? error.message : String(error)).catch(() => undefined)
    throw error
  } finally {
    try {
      startupLifetime.abort()
      if (desktopManager) await productionPluginManagement?.close().catch(() => undefined)
      if (desktopManager && !await desktopManager.close()) {
        stdout('[cordisx] Manager resource retirement could not be confirmed.')
      }
      const serviceCleanup = managedServiceLifecycleRuntime?.dispose()
      await nativeSubmissionBootstrap?.close().catch(() => undefined)
      const host = prelaunchedHostHandedOff ? undefined : prelaunchedHost
      await cleanupPrelaunch(host?.child, profile, profileLeaseHandedOff ? undefined : profileLease?.release)
      await productionPluginManagement?.close().catch(() => undefined)
      await rendererComposition?.close().catch(() => undefined)
      await supervisorRuntime.close()
      await nativeSubmissionCompletion?.catch(() => undefined)
      await nativeSubmission?.close().catch(() => undefined)
      await serviceCleanup?.catch(() => undefined)
      await pluginGenerationArtifactServer?.close()
      await certifiedPermissionAuthority?.dispose()
      await startupBridge?.close()
    } finally {
      await releaseRuntimeOwner?.()
      startupLifetime.close()
    }
  }
}
