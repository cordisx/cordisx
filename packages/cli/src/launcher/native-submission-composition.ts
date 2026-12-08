import { nativeSubmissionEnvironment } from './native-submission-environment.js'
import { nativeImageSelectionGuard } from './native-image-capability.js'
import {
  nativeReadThreadProvider,
  nativeRemoteProviderSource,
  nativeRemoteUnmarkedGuard,
  nativeRoutedModelList,
} from './native-remote-provider-source.js'
import { nativeRemoteQueueComposition } from './native-remote-queue-composition.js'
import { nativeSubmissionStageReporter } from './native-submission-stage.js'
import { createDesktopLogicalServices } from './desktop-logical-composition.js'
import { desktopLogicalDispatchIdentity } from './desktop-logical-identity.js'
import { desktopLogicalTargetAdmission } from './desktop-logical-target.js'
import {
  bundledCodexVersion,
  resolveBundledCodexCliPath,
  resolveBundledCodexNodePath,
} from './native-bundled-runtime-paths.js'
export { resolveBundledCodexCliPath, resolveBundledCodexNodePath } from './native-bundled-runtime-paths.js'
import type { ModelProviderDisplay } from '../model-provider-display.js'
import { createNativeCliEntry, nativeAppServerIntermediaryPath } from './native-cli-entry.js'
import { RemoteTerminalProviderClient } from './remote-terminal-provider-client.js'
import type { ExistingTerminalProviderSource } from './existing-terminal-provider-rpc.js'
import { StartupRequirementsCoordinator } from '../cli/startup-requirements.js'
import { startupProviderAdmission } from './startup-provider-admission.js'
import { adapterStoreRoot } from './codex-adapter/store.js'
import { resolveHomeConfigPath } from '../config/home-config.js'
import { defaultNativeSubmissionCacheDirectory, startNativeAdapterPreparation } from './native-adapter-analysis.js'
import { selectNativeRecovery, startResponsesRecovery } from './responses-recovery-composition.js'
import { loadHomeConfig } from '../config/home-config.js'
import { exportCliModelCatalog } from './model-catalog/cli-export.js'
import { createTerminalProviderAuthority } from './terminal-provider.js'
import { constants } from 'node:fs'
import { access, realpath } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { nativeModelProviderCatalog, type NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import { createNativeProviderCredentialBroker } from './native-provider-credential-broker.js'
import { nativeManagedIdentityReader, nativeSubmissionCredentialBroker } from './native-submission-credentials.js'
import { nativeTargetModelCurrent } from './native-target-model-current.js'
import { createNativeSubmissionController, type NativeSubmissionController } from './native-submission-controller.js'
import { createNativeSubmissionCdpAuthority } from './native-submission-cdp-channel.js'
import { closeNativeSubmissionResources } from './native-submission-close.js'
import { startNativeSubmissionControlServer } from './native-submission-control-server.js'
import { startNativeAgentModelsServer } from './native-agent-models.js'
import { sessionTurnAuthority } from './session-turn-control.js'
import { SessionEventLog } from './session-event-log.js'
import { sessionNativeAuthorities } from './session-native-operations.js'
import { channelAgentCodexComposition } from './channel-agent-codex-composition.js'
import { NativeAgentTaskRouting } from './native-agent-task-routing.js'
import { nativeTaskSelectionAllowed } from './native-agent-task-effort.js'
import { NativeAgentTasks } from './native-agent-tasks.js'
import { createChannelNativeSession } from './channel-native-composition.js'
import { sessionAcpComposition } from './session-acp-composition.js'
import * as desktopContext from './desktop-native-context-observer.js'
import type { DesktopStaticCatalogLease } from './desktop-static-catalog.js'
export { nativeSubmissionTransformsForApp } from './native-adapter-analysis.js'
import { combinedNativeModelProviderCatalog } from './native-model-provider-catalog.js'
import { dynamicConfiguredCatalog } from './model-catalog/configured-source.js'
import { mergeDeclaredIntoCodexProjection } from './model-service-projection.js'
import { type AgentBridge, startAgentBridge } from './agent-bridge.js'
import { callerThreadId } from './agent-bridge-context.js'
import { startModelApiServer } from './model-api-server.js'
import {
  collectSelfModelApiPorts,
  isSelfLoopingModelServiceEndpoint,
  requiredModelServiceEnvironmentVariables,
  selfLoopEndpointError,
} from './model-service-validation.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import {
  nativeCodexSettings,
  openNativeCodexConfiguration,
  openNativeCodexExecution,
} from './native-codex-settings-composition.js'
import { nativeApiProviderRequest } from './native-api-provider-request.js'
import { codexCreationSelection } from './codex-creation-selection.js'
import { createIntegrationStatus } from './integration-status.js'
import { parseModelServicesSaveRequest, readModelServices, saveModelServices } from './model-service-store.js'
import { ManagedCatalogComposition } from './model-catalog/managed-catalog-composition.js'
import { CompositeCatalogManagement, NativeCatalogManagement } from './model-catalog/native-catalog-management.js'
import { NativeConfigCatalogDiscovery } from './model-catalog/native-config-catalog-discovery.js'
export type { NativeSubmissionCatalogOptions, NativeSubmissionCompletionStage } from './native-submission-options.js'
import { providerSyncCredentialEnvironmentKey, syncCodexProviderProfile } from './provider-profile-sync-codex.js'
import type { ProviderSyncBindingDefinition } from './provider-profile-sync-contracts.js'
import type { ManagedServiceNativeActivation } from './managed-service-plugin-lifecycle.js'
import { pluginPreferenceSource } from './model-catalog/plugin-preference-source.js'
import {
  type CatalogManagementAuthority,
  PluginPreferenceAuthority,
  PluginPreferenceManagementAdapter,
} from '../model-catalog/plugin-preference-authority.js'
import type {
  NativeSubmissionBootstrap,
  NativeSubmissionComposition,
  NativeSubmissionInstallation,
} from './native-submission-composition-contracts.js'
export type {
  NativeSubmissionActivation,
  NativeSubmissionBootstrap,
  NativeSubmissionComposition,
  NativeSubmissionInstallation,
} from './native-submission-composition-contracts.js'

const attachDesktopContext = desktopContext.attachDesktopNativeContextObserver
export { NativeSubmissionCompatibilityError } from './codex-adapter/preparation-error.js'
export { nativeAppServerIntermediaryPath } from './native-cli-entry.js'

export { createNativeSubmissionComposition } from './native-submission-convenience.js'

/** Start only the fail-closed native transport; compatibility discovery continues off the Host launch path. */
export async function prepareNativeSubmissionBootstrap(
  desktopExecutable: string,
  options: Readonly<{
    cacheDirectory?: string
    environment?: Readonly<Record<string, string | undefined>>
    signal?: AbortSignal
    remoteTerminalProvider?: ExistingTerminalProviderSource
    staticCatalog?: DesktopStaticCatalogLease
    requireLogicalFences?: boolean
    reviewCatalog?: Awaited<ReturnType<typeof import('./approval-review-catalog.js').prepareApprovalReviewCatalog>>
  }> = {},
): Promise<NativeSubmissionBootstrap> {
  options.signal?.throwIfAborted()
  if (process.platform !== 'darwin') throw new Error('Native managed routing requires a macOS app bundle')
  const executable = await realpath(desktopExecutable)
  const macos = path.dirname(executable)
  if (path.basename(macos) !== 'MacOS' || path.basename(path.dirname(macos)) !== 'Contents') {
    throw new Error('Native routing requires an app-bundle executable')
  }
  const contents = path.dirname(macos)
  const cli = await resolveBundledCodexCliPath(contents)
  const nativeVersion = options.requireLogicalFences ? await bundledCodexVersion(cli) : undefined
  const node = await resolveBundledCodexNodePath(contents)
  await access(nativeAppServerIntermediaryPath(), constants.X_OK)
  const control = await startNativeSubmissionControlServer(
    options.requireLogicalFences ? { requireLogicalFences: true } : {},
  )
  const sessionEvents = new SessionEventLog(control)
  const delegated = { nativeRequest: control.delegatedSessionRequest, inspectMessageRoute: control.inspectMessageRoute }
  const nativeEntry = await createNativeCliEntry(node, nativeAppServerIntermediaryPath()).catch(async error => {
    await control.close()
    throw error
  })
  const readThreadProvider = nativeReadThreadProvider(control)
  if (options.remoteTerminalProvider) {
    control.bindUnmarkedProviderGuard(nativeRemoteUnmarkedGuard({ localSource: () => undefined, readThreadProvider }))
  }
  const agentModels = await startNativeAgentModelsServer().catch(async error => {
    try {
      await control.close()
    } finally {
      await nativeEntry.close()
    }
    throw error
  })
  const lifetime = new AbortController()
  const abort = () => lifetime.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  const preparation = startNativeAdapterPreparation(
    contents,
    options.cacheDirectory ?? defaultNativeSubmissionCacheDirectory(),
    adapterStoreRoot(path.dirname(resolveHomeConfigPath({ env: options.environment ?? process.env }))),
    { signal: lifetime.signal },
  )
  let encryptedReplay: Awaited<ReturnType<typeof startResponsesRecovery>> | undefined
  let remote: RemoteTerminalProviderClient | undefined
  let remoteQueue: ReturnType<typeof nativeRemoteQueueComposition> | undefined
  let controller: NativeSubmissionController | undefined
  let taskRouting: NativeAgentTaskRouting | undefined
  let agentTasks: NativeAgentTasks | undefined
  let credentials: ReturnType<typeof createNativeProviderCredentialBroker> | undefined
  let terminalProviders: ReturnType<typeof createTerminalProviderAuthority> | undefined
  let terminalProviderDisplays: () => Promise<readonly ModelProviderDisplay[]> = async () => []
  let managed: ManagedCatalogComposition | undefined
  let dynamic: ReturnType<typeof dynamicConfiguredCatalog> | undefined
  let nativeDiscovery: NativeConfigCatalogDiscovery | undefined
  let nativeManagement: NativeCatalogManagement | undefined
  let management: CatalogManagementAuthority | undefined
  let pluginManagement: PluginPreferenceManagementAdapter | undefined
  let pluginCatalog: () => Promise<readonly NativeModelProviderCatalogEntry[]> = async () => []
  let completion: Promise<NativeSubmissionComposition> | undefined
  let closePromise: Promise<void> | undefined
  let agentBridge: AgentBridge | undefined
  let chatConfiguration: Awaited<ReturnType<typeof openNativeCodexConfiguration>> | undefined
  let chatExecution: ChatExecutionPreferences | undefined
  let contextObserver: import('./native-context-observer.js').NativeContextObserver | undefined
  let unsubscribeContext: (() => void) | undefined
  let modelApi: Awaited<ReturnType<typeof startModelApiServer>> | undefined
  let externalAgentSessions: ReturnType<typeof sessionAcpComposition> | undefined
  const apiAgentCredentials = new Map<string, { dispose(): void }>()
  const close = (): Promise<void> =>
    closePromise ??= (async () => {
      lifetime.abort()
      options.signal?.removeEventListener('abort', abort)
      let completed: NativeSubmissionComposition | undefined
      await closeNativeSubmissionResources([
        () => preparation.close(),
        async () => {
          completed = await completion?.catch(() => undefined)
        },
        () => externalAgentSessions?.close(),
        () => completed?.channelSession?.close(),
        () => modelApi?.close(),
        () => unsubscribeContext?.(),
        () => contextObserver?.dispose(),
        async () => {
          const leases = [...apiAgentCredentials.values()]
          apiAgentCredentials.clear()
          await closeNativeSubmissionResources(leases.map(lease => () => lease.dispose()))
        },
        () => agentBridge?.close(),
        () => chatConfiguration?.close(),
        () => chatExecution?.close(),
        () => agentModels.close(),
        () => sessionEvents.close(),
        () => taskRouting?.close(),
        () => dynamic?.dispose(),
        () => nativeDiscovery?.dispose(),
        () => management?.close?.(),
        () => remoteQueue?.close(),
        () => controller?.dispose(),
        () => remote?.close(),
        () => terminalProviders?.close(),
        () => credentials?.close(),
        () => encryptedReplay?.close(),
        () => managed?.close(),
        () => control.close(),
        () => nativeEntry.close(),
        () => options.staticCatalog?.close(),
        () => options.reviewCatalog?.close(),
      ])
    })()
  const recovery = selectNativeRecovery(
    { ...process.env, ...options.environment },
    () => control.nativeRecoveryAccount(),
  )
  const environment = nativeSubmissionEnvironment({ nativeEntry, cli, node, control, agentModels, options, recovery })
  return {
    environment,
    modelSelectionCompatibility: preparation.modelSelectionCompatibility,
    bindLogicalFenceOwner: owner => control.bindLogicalFenceOwner(owner),
    complete(activation, codexHome, completeOptions = {}) {
      if (closePromise !== undefined) return Promise.reject(new Error('Native submission bootstrap was closed'))
      completion ??= (async () => {
        const reportStage = nativeSubmissionStageReporter(completeOptions.onStage)
        reportStage('native-submission-completion-start')
        const clientScope = completeOptions.nativeClientScope ?? completeOptions.managedCatalog
        if (
          completeOptions.nativeClientScope && completeOptions.managedCatalog
          && (path.resolve(completeOptions.nativeClientScope.homeDir)
              !== path.resolve(completeOptions.managedCatalog.homeDir)
            || completeOptions.nativeClientScope.profileId !== completeOptions.managedCatalog.profileId)
        ) throw new Error('native client profile scope is ambiguous')
        let channelSession: import('./channel-native-sessions.js').ChannelNativeSessions | undefined
        if (completeOptions.contextObserver) {
          contextObserver = completeOptions.contextObserver
          const subscribe = control.subscribeContinuationEvents
          unsubscribeContext = attachDesktopContext(subscribe, contextObserver, options.staticCatalog)
        }
        let discovered: Pick<NativeSubmissionInstallation, 'transforms' | 'accountCapability' | 'adapterLifecycle'>
        try {
          discovered = await preparation.ready
        } catch (error) {
          lifetime.signal.throwIfAborted()
          // Catalog/configuration and credential delivery do not depend on rewriting
          // the native submit function. Preserve them while disabling only takeover.
          console.warn(`[cordisx] enhanced native model switching unavailable: ${String(error)}`)
          discovered = { transforms: [] }
        }
        reportStage('native-submission-resource-analysis-ready')
        if (closePromise !== undefined) throw new Error('Native submission bootstrap was closed')
        const legacyNativePreferenceFile = completeOptions.managedCatalog === undefined
          ? undefined
          : path.join(
            completeOptions.managedCatalog.homeDir,
            'apps',
            'codex',
            'profiles',
            completeOptions.managedCatalog.profileId,
            'native-catalog-management.json',
          )
        if (completeOptions.managedCatalog) {
          try {
            managed = await ManagedCatalogComposition.open({
              ...completeOptions.managedCatalog,
              responsesAvailable: true,
              ...(legacyNativePreferenceFile === undefined ? {} : { legacyNativePreferenceFile }),
            })
          } catch {
            // Preserve stored providers for a later retry without blocking unrelated native providers.
            console.warn('[cordisx] managed Provider catalog is unavailable')
          }
        }
        lifetime.signal.throwIfAborted()
        reportStage('native-submission-managed-catalog-ready')
        let providerSyncEnvironment: Readonly<Record<string, string>> = Object.freeze({})
        if (managed && completeOptions.managedCatalog && completeOptions.providerBindings?.length) {
          const targetProfileRef = Object.freeze({
            adapterId: 'codex' as const,
            hostInstanceId: `codex-${createHash('sha256').update(path.resolve(codexHome)).digest('hex').slice(0, 24)}`,
            profileId: completeOptions.managedCatalog.profileId,
            configRoot: path.resolve(codexHome),
          })
          const bindings: ProviderSyncBindingDefinition[] = completeOptions.providerBindings.map(binding => ({
            ...binding,
            targetProfileRef,
          }))
          const connectionIds = new Set(bindings.map(binding => binding.connectionId))
          const definitions = managed.providerSyncConnections(connectionIds)
          const availableConnectionIds = new Set(definitions.map(definition => definition.connectionId))
          const missing = bindings.filter(binding => !availableConnectionIds.has(binding.connectionId))
          if (missing.length > 0) {
            console.warn(`[cordisx] provider profile sync: ${
              JSON.stringify(missing.map(binding => ({
                code: 'connection-unavailable',
                severity: 'warning',
                bindingId: binding.bindingId,
                localProviderId: binding.localProviderId,
              })))
            }`)
          }
          const result = await syncCodexProviderProfile({
            stateDir: path.join(
              completeOptions.managedCatalog.homeDir,
              'apps',
              'codex',
              'profiles',
              completeOptions.managedCatalog.profileId,
              'provider-sync',
            ),
            targetProfileRef,
            connections: definitions,
            bindings: bindings.filter(binding => availableConnectionIds.has(binding.connectionId)),
          })
          if (result.diagnostics.length > 0) {
            console.warn(`[cordisx] provider profile sync: ${JSON.stringify(result.diagnostics)}`)
          }
          const environment: Record<string, string> = {}
          for (const binding of bindings) {
            const projected = result.projection.providers.find(provider => provider.bindingId === binding.bindingId)
            if (projected?.sync.applied !== true || !binding.enabled) continue
            const native = await managed.nativeConnection(
              `cordisx-${binding.connectionId.slice('cx-connection-'.length)}`,
            )
            try {
              if (native.value.endpoint.auth.scheme === 'bearer') {
                environment[providerSyncCredentialEnvironmentKey(binding.bindingId)] = native.value.endpoint.auth.token
              }
            } finally {
              native.dispose()
            }
          }
          providerSyncEnvironment = Object.freeze(environment)
        }
        nativeDiscovery = new NativeConfigCatalogDiscovery({
          environment: () => completeOptions.nativeDiscoveryEnvironment ?? {},
          enabled: completeOptions.nativeModelDiscovery !== false,
        })
        if (completeOptions.dynamicModelCatalog) {
          dynamic = dynamicConfiguredCatalog({
            codexHome,
            ...(completeOptions.configModelCatalogs === undefined
              ? {}
              : { catalogs: completeOptions.configModelCatalogs }),
            ...(completeOptions.selectorIcons === undefined
              ? {}
              : { selectorIcons: completeOptions.selectorIcons }),
            load: () =>
              nativeDiscovery!.load({
                codexHome,
                ...(completeOptions.configModelCatalogs === undefined
                  ? {}
                  : { catalogs: completeOptions.configModelCatalogs }),
                ...(completeOptions.selectorIcons === undefined
                  ? {}
                  : { selectorIcons: completeOptions.selectorIcons }),
              }),
          })
        }
        const resolveConnection = (id: string) =>
          managed?.owns(id)
            ? managed.nativeConnection(id)
            : activation.prepareNativeConnection(id)
        credentials = createNativeProviderCredentialBroker({ resolve: resolveConnection })
        if (completeOptions.remoteTerminalProvider) {
          remote = new RemoteTerminalProviderClient(completeOptions.remoteTerminalProvider)
        }
        const startupAuthority = activation.startup
        const hasPluginProvider = (providerId: string) =>
          startupAuthority?.hasProvider(providerId) === true || activation.nativeProviderIds.includes(providerId)
        let lastDiagnostic: string | undefined
        const loadConfigured = async () => {
          let projection
          if (dynamic) {
            await dynamic.refresh()
            projection = dynamic.snapshot()
          } else {
            projection = await nativeDiscovery!.load({
              codexHome,
              ...(completeOptions.configModelCatalogs === undefined
                ? {}
                : { catalogs: completeOptions.configModelCatalogs }),
              ...(completeOptions.selectorIcons === undefined
                ? {}
                : { selectorIcons: completeOptions.selectorIcons }),
            })
          }
          // The selector lists the native tables and the CordisX declarations together:
          // a declaration is the entry the user manages, its native copy the projection.
          if (completeOptions.declaredProviders !== undefined) {
            projection = mergeDeclaredIntoCodexProjection(projection, completeOptions.declaredProviders)
          }
          const diagnostic = JSON.stringify(projection.diagnostics)
          if (diagnostic !== lastDiagnostic && projection.diagnostics.length > 0) {
            console.warn(
              `[cordisx] configModelCatalogs: ${diagnostic}; check the selected CordisX profile's local catalogs`,
            )
          }
          lastDiagnostic = diagnostic
          return projection
        }
        nativeManagement = await NativeCatalogManagement.open({
          load: loadConfigured,
          shadowed: providerId => managed?.owns(providerId) === true || hasPluginProvider(providerId),
          ...(managed === undefined
            ? {}
            : {
              overlayStore: managed.preferenceStore,
            }),
          ...(managed !== undefined || legacyNativePreferenceFile === undefined
            ? {}
            : { stateFile: legacyNativePreferenceFile }),
          refreshBeforeRead: dynamic === undefined,
          discovery: nativeDiscovery,
          ...(dynamic === undefined
            ? {}
            : {
              subscribeSource: listener => dynamic!.subscribe(() => listener(dynamic!.snapshot())),
            }),
        })
        reportStage('native-submission-native-catalog-ready')
        const baseManagement = new CompositeCatalogManagement(nativeManagement, managed)
        management = baseManagement
        if (activation.subscribeNativeProviders) {
          const pluginPreferences = await PluginPreferenceAuthority.open({
            ...pluginPreferenceSource(
              activation as ManagedServiceNativeActivation,
              completeOptions.selectorIcons,
            ),
            overlayStore: nativeManagement.preferenceStore,
          })
          pluginManagement = new PluginPreferenceManagementAdapter(baseManagement, pluginPreferences)
          management = pluginManagement
          pluginCatalog = async () =>
            Object.freeze((await pluginManagement!.catalog()).map(provider =>
              Object.freeze({
                ...provider,
                models: Object.freeze(provider.models.map(model => {
                  const aliases = Reflect.get(model, 'aliases')
                  if (!Array.isArray(aliases) || !aliases.every(alias => typeof alias === 'string')) {
                    throw new Error('plugin model catalog aliases are unavailable')
                  }
                  return Object.freeze({ ...model, aliases: Object.freeze([...aliases]) })
                })),
              })
            ))
        }
        if (pluginManagement === undefined) {
          pluginCatalog = nativeModelProviderCatalog(activation, completeOptions.selectorIcons)
        }
        const localCatalog = combinedNativeModelProviderCatalog(
          combinedNativeModelProviderCatalog(async () => managed?.catalog() ?? [], pluginCatalog),
          () => nativeManagement!.catalog(),
        )
        const providerSources = nativeRemoteProviderSource({
          localCatalog,
          localSource: id =>
            managed?.owns(id) || hasPluginProvider(id)
              ? 'managed'
              : nativeManagement!.hasProvider(id)
              ? 'config'
              : undefined,
          validateLocal: async selection => {
            if (selection.providerId.startsWith('cordisx-')) {
              return await managed?.validateSelection(selection.providerId, selection.model) ?? false
            }
            if (selection.providerId === 'openai') return true
            if (hasPluginProvider(selection.providerId)) {
              const providers = await pluginCatalog()
              return providers.some(provider =>
                provider.providerId === selection.providerId
                && provider.models.some(model => model.id === selection.model)
              )
            }
            return nativeManagement!.validateSelection(selection.providerId, selection.model)
          },
          ...(remote === undefined ? {} : { remote }),
        })
        const catalog = async () =>
          (await providerSources.catalog()).flatMap(provider => {
            if (!startupAuthority?.hasProvider(provider.providerId)) return [provider]
            const target = startupAuthority.providerReference(provider.providerId)
            if (target?.pluginId !== provider.pluginId) return []
            const admission = startupAuthority.nativeCatalogAdmission(target)
            if (!admission.available) return []
            const models = provider.models.filter(model => admission.modelIds.has(model.id))
            if (models.length === 0) return []
            const defaultModelId = models.find(model => model.id === provider.defaultModelId)?.id ?? models[0]!.id
            return [{ ...provider, models, defaultModelId }]
          })
        const imageAllowed = nativeImageSelectionGuard({
          catalog,
          source: providerSources.source,
          ...(remote === undefined ? {} : { refreshRemote: () => remote!.refresh() }),
        })
        // The normal provider guard already binds the request. A second,
        // image-specific capability lookup must not block the user's attempt.
        control.bindUnmarkedImageGuard(async () => true)
        control.bindManagedModelList(nativeRoutedModelList({
          catalog,
          source: providerSources.source,
          ...(remote === undefined ? {} : { remote }),
        }))
        if (remote) {
          control.bindUnmarkedProviderGuard(nativeRemoteUnmarkedGuard({
            localSource: id => {
              if (startupAuthority?.hasProvider(id)) {
                const target = startupAuthority.providerReference(id)
                if (!target || !startupAuthority.availability(target).available) return undefined
              }
              const source = providerSources.source(id)
              return source === 'remote' ? undefined : source
            },
            readThreadProvider,
          }))
        }
        const startup = activation.startup === undefined
          ? undefined
          : startupProviderAdmission(activation.startup, activation.startupObserver)
        const taskExecutionUrl = discovered.transforms.find(transform => transform.taskExecutionUrl)?.taskExecutionUrl
        if (
          completeOptions.defaultProviderId && completeOptions.defaultModelId
          && activation.startup?.providerReference(completeOptions.defaultProviderId) === undefined
        ) {
          // Do not reject a valid service-owned selection just because its
          // first asynchronous catalog read has not returned yet.
          await providerSources.refreshForSelection()
          const launchProvider = (await catalog()).find(provider =>
            provider.providerId === completeOptions.defaultProviderId
          )
          if (!launchProvider?.models.some(model => model.id === completeOptions.defaultModelId)) {
            throw new Error('Selected launch service/model is not available in this profile')
          }
        }
        terminalProviders = createTerminalProviderAuthority({
          ...(startup === undefined ? {} : { startup }),
          waitRequirements: async (providerId, modelId, signal) => {
            const authority = activation.startup
            const target = providerId === undefined ? undefined : authority?.providerReference(providerId)
            if (providerId !== undefined && target === undefined) {
              const providers = await catalog()
              const provider = providers.find(entry => entry.providerId === providerId)
              if (!provider || (modelId !== undefined && !provider.models.some(entry => entry.id === modelId))) {
                throw new Error('Selected provider/model is not available in this profile')
              }
            }
            return authority === undefined
              ? { status: 'ready' }
              : await new StartupRequirementsCoordinator(authority).wait({
                mode: 'command',
                timeoutMs: 55_000,
                ...(target === undefined
                  ? {}
                  : { explicit: { target, ...(modelId === undefined ? {} : { modelId }) } }),
                ...(signal === undefined ? {} : { signal }),
              })
          },
          catalog,
          display: () => terminalProviderDisplays(),
          owns: id => managed?.owns(id) === true || hasPluginProvider(id),
          resolve: resolveConnection,
          currentHostConnection: (id, model, connection) =>
            managed?.owns(id) ? managed.isCurrentNativeConnection(id, model, connection.value) : undefined,
          credentials,
        })
        const homeConfigPath = completeOptions.managedCatalog === undefined
          ? undefined
          : path.join(completeOptions.managedCatalog.homeDir, 'config.json')
        if (completeOptions.ownerModelServicesRead && homeConfigPath) {
          throw new Error('model-service authority is ambiguous')
        }
        const modelServices = completeOptions.ownerModelServicesRead
          ? { read: completeOptions.ownerModelServicesRead }
          : homeConfigPath === undefined
          ? undefined
          : {
            read: () => readModelServices(homeConfigPath, completeOptions.nativeDiscoveryEnvironment ?? process.env),
            save: async (request: import('../model-service-contracts.js').ModelServicesSaveRequest) => {
              const parsed = parseModelServicesSaveRequest(request)
              return parsed === undefined
                ? { status: 'rejected' as const, code: 'invalid' as const }
                : await saveModelServices(homeConfigPath, parsed)
            },
          }
        const cdp = createNativeSubmissionCdpAuthority({
          ...(discovered.accountCapability ? { accountCapability: discovered.accountCapability } : {}),
          ...(modelServices === undefined ? {} : { modelServices }),
          taskClaim: input => agentTasks?.claim(input) ?? Promise.resolve(undefined),
          ...(taskExecutionUrl === undefined ? {} : { taskExecutionUrl }),
          submissionAvailable: discovered.transforms.length > 0,
          catalogSubscribe: (listener: () => void) => {
            const subscriptions = [
              nativeManagement!.subscribe(listener),
              remote?.subscribe(listener),
              managed?.subscribe(listener),
              pluginManagement?.catalogSubscribe(listener),
              startupAuthority?.subscribeProviderAvailability(listener),
            ]
            return () => subscriptions.forEach(unsubscribe => unsubscribe?.())
          },
          management,
          catalog,
          isStartupProvider: id => startupAuthority?.hasProvider(id) === true,
          isThreadIdle: id => control.isThreadIdle(id),
          defaults: async () => {
            const defaults = (await chatExecution?.creationDefaults())?.settings ?? {}
            if (!Object.keys(defaults).length) return completeOptions.launchSelection ?? {}
            return codexCreationSelection(
              defaults,
              completeOptions.launchSelection ?? {},
              await chatConfiguration?.catalog() ?? await catalog(),
            )
          },
          ...(completeOptions.defaultProviderId === undefined
            ? {}
            : { defaultProviderId: completeOptions.defaultProviderId }),
          ...(completeOptions.defaultModelId === undefined ? {} : { defaultModelId: completeOptions.defaultModelId }),
        })
        const { composition: logicalComposition, migration: logicalMigration } = createDesktopLogicalServices({
          control,
          owner: completeOptions.logicalOwner,
          profileId: clientScope?.profileId,
          identity: scope => cdp.desktopIdentity(scope),
          ownerIdentity: scope => cdp.desktopOwnerIdentity(scope),
          dispatchIdentity: scope =>
            desktopLogicalDispatchIdentity({
              current: () => cdp.runtime.revalidate(scope, false),
              readNativeOwner: () => control.nativeOwnerIdentity(),
            }),
          imageAllowed: async () => true,
          channelHistory: completeOptions.logicalHistory,
          native: () => channelSession,
          targetAllowed: desktopLogicalTargetAdmission(
            providerSources,
            () => chatConfiguration?.catalog() ?? catalog(),
          ),
        })
        encryptedReplay = await startResponsesRecovery(
          codexHome,
          completeOptions.declaredProviders,
          () => control.nativeRecoveryAccount(),
        )
        const prepareConfiguredProvider = encryptedReplay.prepareConfigured
        control.bindConfiguredProvider(prepareConfiguredProvider)
        controller = createNativeSubmissionController({
          ...(logicalComposition.preparation ? { logicalTurns: logicalComposition.preparation } : {}),
          ...(logicalMigration ? { logicalMigration } : {}),
          ...(startup === undefined ? {} : { startup }),
          prepareConfiguredProvider,
          ...(remote === undefined ? {} : {
            prepareRemoteProvider: async (selection, signal) => {
              const lease = await remote!.prepare(selection, signal)
              return {
                ...lease,
                provider: Object.freeze({
                  ...lease.provider,
                  base_url: encryptedReplay!.route(String(lease.provider.base_url)),
                }),
              }
            },
          }),
          selection: cdp.selection,
          runtime: cdp.runtime,
          readThreadProvider,
          readManagedIdentity: nativeManagedIdentityReader(
            resolveConnection,
            nativeTargetModelCurrent({
              managed: () => managed,
              pluginPreferencesEnabled: () => pluginManagement !== undefined,
              preferences: () => nativeManagement?.preferenceStore.snapshot(),
              startup: startupAuthority,
            }),
          ),
          existingThread: control.existingThread,
          credentials: nativeSubmissionCredentialBroker({
            credentials,
            resolveEndpoint: resolveConnection,
            routeEndpoint: encryptedReplay.route,
          }),
          providerSource: providerSources.source,
          validateSelection: providerSources.validate,
          validateImageSelection: imageAllowed,
        })
        lifetime.signal.throwIfAborted()
        control.bindController(controller)
        control.bindSourceConfigurationReader(threadId => cdp.sourceConfiguration(threadId))
        taskRouting = new NativeAgentTaskRouting(
          controller,
          async selection =>
            selection.providerId === 'openai' && !selection.reasoningExplicit && !selection.fastExplicit
            || nativeTaskSelectionAllowed(await (chatConfiguration?.catalog() ?? catalog()), selection),
          imageAllowed,
        )
        lifetime.signal.throwIfAborted()
        control.bindTaskRouting(taskRouting)
        agentTasks = new NativeAgentTasks({
          creationDefaults: async () => (await chatExecution?.creationDefaults())?.settings ?? {},
          ...(startup === undefined ? {} : { startup }),
          directory: path.join(
            clientScope?.homeDir ?? path.dirname(codexHome),
            'apps',
            'codex',
            'profiles',
            clientScope?.profileId ?? 'default',
            'agent-task-intents',
          ),
          catalog: () => chatConfiguration?.catalog() ?? catalog(),
          routing: taskRouting,
          sourceConfiguration: threadId => cdp.sourceConfiguration(threadId),
          available: () => cdp.taskCreationAvailable(),
          invoke: input => control.invokeTask(input),
        })
        cdp.bindController(controller)
        if (remote) {
          remoteQueue = nativeRemoteQueueComposition({
            attachedCodexMessages: completeOptions.attachedCodexMessages,
            directory: path.join(codexHome, '.cordisx-remote-queue'),
            remote,
            cdp,
            control,
            controller,
            source: providerSources.source,
            validate: providerSources.validate,
            validateImage: imageAllowed,
          })
        }
        terminalProviderDisplays = () => cdp.providerDisplays()
        if (completeOptions.ownerExecutionControl) {
          control.bindRemoteChatExecution(completeOptions.ownerExecutionControl)
        }
        if (completeOptions.managedCatalog !== undefined) {
          const managedHome = completeOptions.managedCatalog
          chatExecution = await openNativeCodexExecution(managedHome)
          control.bindChatExecution(chatExecution)
          chatConfiguration = await openNativeCodexConfiguration({
            execution: chatExecution,
            ...managedHome,
            catalog,
            control,
            options: completeOptions,
          })
          // The agent bridge lets Claude Code sessions read and start threads in this
          // app-server, and lets this app's agents reach Claude. Failing to start it
          // only leaves the cross-app tools unavailable.
          agentBridge = await startAgentBridge({
            cordisxHomeDir: completeOptions.managedCatalog.homeDir,
            codex: {
              catalog: () => chatConfiguration!.catalog(),
              prepareProject: (projectId, readOnly) => chatConfiguration!.prepareProject(projectId, readOnly),
              bindCreatedProject: (threadId, projectId, beforeEffect, fullAccess) =>
                chatConfiguration!.bindCreatedProject(threadId, projectId, beforeEffect, fullAccess),
              observedDispatch: (operationId, threadId, turnId) =>
                channelSession?.observedDispatch(operationId, threadId, turnId),
              nativeRequest: nativeApiProviderRequest({
                request: (method, params, overrides) => control.nativeRequest(method, params, overrides),
                prepareStart: params => chatConfiguration!.prepare('thread/start', params),
                managed: id => managed?.owns(id) === true || hasPluginProvider(id),
                prepareManaged: id =>
                  nativeSubmissionCredentialBroker({
                    credentials: credentials!,
                    resolveEndpoint: resolveConnection,
                    routeEndpoint: encryptedReplay!.route,
                  }).prepare(id),
                prepareConfigured: prepareConfiguredProvider,
                leases: apiAgentCredentials,
              }),
            },
            codexProfileId: completeOptions.managedCatalog.profileId,
            // Recorded for `integration_status`: which service this launch was started on.
            ...(completeOptions.defaultProviderId === undefined
              ? {}
              : { codexModelServiceId: completeOptions.defaultProviderId }),
            // Starts Claude, when the person allowed it, as `cordisx start claude` would.
            launchClaude: async ({ homeDir, profileId, providerId }) => {
              const { runClaudeDesktopCommand } = await import('../cli/claude-desktop-command.js')
              await runClaudeDesktopCommand(
                {
                  action: 'start',
                  profile: profileId,
                  options: { dryRun: false, ...(providerId === undefined ? {} : { provider: providerId }) },
                },
                { env: { ...process.env, CORDISX_HOME: homeDir }, stdout: () => undefined },
              )
            },
          }).catch(error => {
            console.warn(`[cordisx] agent bridge unavailable: ${String(error)}`)
            return undefined
          })
        }
        lifetime.signal.throwIfAborted()
        if (completeOptions.managedCatalog !== undefined) {
          modelApi = await startModelApiServer({
            homeDir: completeOptions.managedCatalog.homeDir,
            profileId: completeOptions.managedCatalog.profileId,
            port: Number(options.environment?.CORDISX_MODEL_API_PORT ?? process.env.CORDISX_MODEL_API_PORT ?? 8398),
            catalog,
            invocation: providerId =>
              managed?.owns(providerId) || hasPluginProvider(providerId)
                || completeOptions.declaredProviders?.some(p =>
                  p.id === providerId && p.kind === 'model-service' && p.enabled !== false
                )
                ? 'model'
                : 'agent',
            connect: async (providerId, modelId, signal) => {
              signal.throwIfAborted()
              if (managed?.owns(providerId) || hasPluginProvider(providerId)) {
                const session = await resolveConnection(providerId)
                if (!session.value.models.aliases.some(model => model.gatewayModelId === modelId)) {
                  session.dispose()
                  throw new Error('Model catalog changed; refresh /v1/models')
                }
                const endpoint = session.value.endpoint
                return {
                  baseUrl: `${endpoint.origin}${endpoint.apiPath}`,
                  headers: endpoint.auth.scheme === 'bearer' ? { authorization: `Bearer ${endpoint.auth.token}` } : {},
                  // Managed publication guarantees Responses. Other paths are forwarded
                  // to the gateway, which returns its own unsupported-protocol response.
                  dispose: () => session.dispose(),
                }
              }
              const declared = completeOptions.declaredProviders?.find(p =>
                p.id === providerId && p.kind === 'model-service' && p.enabled !== false
              )
              if (declared?.kind !== 'model-service') {
                throw new Error('This provider is available through /agents, with the app account and tools')
              }
              const selfPorts = collectSelfModelApiPorts({
                ...(modelApi ? { explicitPorts: [Number(new URL(modelApi.baseUrl).port)] } : {}),
                environment: options.environment ?? process.env,
              })
              if (isSelfLoopingModelServiceEndpoint(declared.baseUrl, selfPorts)) {
                throw selfLoopEndpointError(declared.id, declared.baseUrl)
              }
              const home = await loadHomeConfig(path.join(completeOptions.managedCatalog!.homeDir, 'config.json'))
              const missing = requiredModelServiceEnvironmentVariables(declared).filter(name => {
                const stored = home.environmentVariables.find(entry => entry.name === name)
                const value = completeOptions.nativeDiscoveryEnvironment?.[name]
                  ?? (stored?.enabled ? stored.value : undefined)
                  ?? process.env[name]
                return !value?.trim()
              })
              if (missing.length > 0) throw new Error(`Provider credential is unavailable: ${missing.join(', ')}`)
              const token = completeOptions.nativeDiscoveryEnvironment?.[declared.apiKeyEnv]
                ?? home.environmentVariables.find(entry => entry.name === declared.apiKeyEnv && entry.enabled)?.value
                ?? process.env[declared.apiKeyEnv]
              if (!token) throw new Error(`Provider credential is unavailable: ${declared.apiKeyEnv}`)
              return {
                baseUrl: declared.baseUrl,
                headers: { authorization: `Bearer ${token}` },
                protocols: declared.protocols,
                dispose() {},
              }
            },
            agents: async (app, operation, input) => {
              if (!agentBridge) throw new Error('The CordisX agent bridge is unavailable')
              return agentBridge.call(app, operation, input)
            },
            interrupt: (threadId, turnId) => control.nativeRequest('turn/interrupt', { threadId, turnId }),
          }).catch(error => {
            console.warn(`[cordisx] model API unavailable: ${String(error)}`)
            return undefined
          })
        }
        lifetime.signal.throwIfAborted()
        externalAgentSessions = sessionAcpComposition({
          home: completeOptions.managedCatalog,
          environment: completeOptions.nativeDiscoveryEnvironment,
          active: () => closePromise === undefined && !!completeOptions.managedCatalog,
          managed: id => managed?.owns(id) === true || hasPluginProvider(id),
          prepare: resolveConnection,
          configuration: () => chatConfiguration,
          execution: () => chatExecution,
          channel: () => channelSession,
          agentCall: (operation, input, metadata) => agentModels.call(operation, input, metadata),
        })
        const nativeSessions = sessionNativeAuthorities(
          delegated,
          controller,
          catalog,
          sessionEvents,
          chatConfiguration,
          clientScope,
        )
        const modelHandler = agentModels.bind({
          attachedCodexMessages: completeOptions.attachedCodexMessages,
          preparing: metadata => {
            const threadId = callerThreadId(metadata)
            return threadId ? channelSession?.isPreparing(threadId) === true : channelSession?.hasPreparation() === true
          },
          ...(completeOptions.channel === undefined ? {} : { channel: completeOptions.channel }),
          ...(startup === undefined ? {} : { startup }),
          catalog,
          controller,
          channelModelSelection: (input, metadata) =>
            completeOptions.channel?.('task-model-select', input, metadata) ?? Promise.resolve(undefined),
          sessionExecutionGuard: async (a, m) => completeOptions.chatSettingsGuard?.('session-start-execution', a, m),
          ...sessionTurnAuthority(delegated, completeOptions, clientScope),
          ...nativeSessions.desktop,
          channelCodexSessionTools: channelAgentCodexComposition({
            home: completeOptions.managedCatalog,
            configuration: () => closePromise === undefined ? chatConfiguration : undefined,
            execution: () => chatExecution,
            suite: nativeSessions.channel,
            catalog,
          }),
          externalSessionTools: () => externalAgentSessions!.sessions(),
          externalSessionOnce: nativeSessions.external,
          externalSessionToolsAvailable: () => externalAgentSessions!.available(),
          sessions: async (app, operation, input) => {
            if (agentBridge === undefined) throw new Error('The CordisX agent bridge is unavailable')
            return await agentBridge.call(app, operation, input)
          },
          // Answers even without a bridge: the report names that as the problem rather than failing.
          integrationStatus: async input =>
            agentBridge === undefined
              ? await createIntegrationStatus({
                cordisxHomeDir: clientScope?.homeDir ?? path.dirname(codexHome),
                caller: 'codex',
              })(input)
              : await agentBridge.status(input),
          createTask: (input, metadata) => agentTasks!.create(input, metadata),
          taskCreationAvailable: () => cdp.taskCreationAvailable(),
          taskCreationStatus: () => cdp.taskCreationStatus(),
          ...nativeCodexSettings({
            execution: chatExecution,
            configuration: chatConfiguration,
            configPath: homeConfigPath,
            options: completeOptions,
            control,
          }),
          ...cdp.agentSelection,
          switchThread: async input => {
            if (closePromise !== undefined) throw new Error('Native model tools were closed')
            await control.switchAgentThread(input)
          },
        })
        lifetime.signal.throwIfAborted()
        reportStage('native-submission-controller-bound')
        channelSession = createChannelNativeSession({
          managedProvider: id => managed?.owns(id) === true || hasPluginProvider(id),
          memoryConnect: externalAgentSessions.memoryConnect,
          options: completeOptions,
          codexHome,
          ...(nativeVersion ? { nativeVersion } : {}),
          selection: threadId => cdp.sourceConfiguration(threadId),
          bridge: () => agentBridge,
          control,
          execution: chatExecution,
          configuration: chatConfiguration,
          models: modelHandler,
        })
        if (completeOptions.logicalOwner && options.requireLogicalFences) {
          control.bindLogicalHandoffPermits(channelSession.logicalHandoffPermits)
        }
        logicalComposition.bindNative(channelSession)
        return {
          codex: (operation, input, metadata) => agentModels.call(operation, input, metadata),
          ...(chatExecution === undefined ? {} : { chatExecution }),
          terminalProvider: request => terminalProviders!.request(request),
          channelSession,
          async modelExport(request) {
            if (closePromise !== undefined || !management || !managed || !completeOptions.managedCatalog) {
              throw new Error('Model export catalog unavailable')
            }
            const home = await loadHomeConfig(path.join(completeOptions.managedCatalog.homeDir, 'config.json'))
            if (closePromise !== undefined) throw new Error('Model export catalog retired')
            return exportCliModelCatalog(management, request, home.environmentVariables)
          },
          installation: { authority: cdp, ...discovered },
          environment: Object.freeze({ ...environment, ...providerSyncEnvironment }),
          ...(remote === undefined ? {} : {
            suspendRemoteProvider: () => remote!.suspend(),
            reconnectRemoteProvider: async owner => await remote!.reconnect(owner),
          }),
          close,
        }
      })()
      return completion
    },
    close,
  }
}
