import { loadHomeConfig } from '../config/home-config.js'
import { prepareApprovalReviewCatalog } from '../launcher/approval-review-catalog.js'
import { managementMailboxRoot, pluginManagementRpcPaths } from '../launcher/management-rpc.js'
import { HeadlessProjectCatalog } from '../launcher/headless-project-catalog.js'
import { CodexChatConfiguration } from '../launcher/codex-chat-configuration.js'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { readServiceConfigState } from '../config/service-config.js'
import { PackagePluginServiceConfigStore } from '../launcher/package-plugin-service-config.js'
import { loadConfig } from '../launcher/config.js'
import { CHANNEL_SERVICE_CONFIG_INITIAL, createLocalChannelService } from '../launcher/channel-service.js'
import { ServiceChannelLifecycle } from '../launcher/service-channel-lifecycle.js'
import { ChannelNativeSessions } from '../launcher/channel-native-sessions.js'
import { channelExternalRuntimeHome } from '../launcher/channel-external-runtime-home.js'
import { channelSteerNotActive } from '../launcher/channel-native-steer-error.js'
import { configuredChannelCliContext } from '../launcher/channel-cli-context.js'
import { configuredPluginDocuments } from '../launcher/plugin-documents.js'
import { PluginActivationStore } from '../launcher/plugin-activation.js'
import { loadPluginComposition } from '../launcher/plugin-composition.js'
import { createConfiguredChannelConsumer } from './channel-consumer-composition.js'
import { startHeadlessCodexBackend } from '../launcher/headless-codex-backend.js'
import type { AgentBridge } from '../launcher/agent-bridge.js'
import { ChatExecutionPreferences } from '../launcher/chat-execution-preferences.js'
import { nativeExecutionControl } from '../launcher/native-execution-control.js'
import { createHeadlessNativeAuthority } from '../launcher/headless-native-authority.js'
import { headlessKnownNewThreadDefault } from '../launcher/headless-work-mode.js'
import { headlessModelSelection } from '../launcher/headless-model-selection.js'
import { headlessResumeSelection } from '../launcher/headless-resume-selection.js'
import { ContextObservations } from '../launcher/context-observations.js'
import { attachNativeContextObserver, NativeContextObserver } from '../launcher/native-context-observer.js'
import { composeHeadlessManagedMemoryConnection } from '../launcher/channel-user-memory-connection.js'
import { headlessLiveBudgetEnabled, prepareHeadlessStaticCatalog } from '../launcher/headless-static-catalog.js'
import { CHANNEL_PREPARATION_TOOLS, handlePreparationToolCall } from '../launcher/channel-live-dynamic-tools.js'
import type { ChannelConversationTools } from '../launcher/channel-conversation-tools.js'
import { createHeadlessCodexOperations } from '../launcher/headless-codex-operations.js'
import { withoutLauncherSecrets } from '../launcher/secret-resolver.js'
import { parseChannelServiceConfig } from '@cordisx/channel-runtime'
import { ManagerChannelDraftJournal } from '../launcher/manager-channel-draft-journal.js'
import { LauncherSecretStore } from '../launcher/secret-store.js'
import {
  availableHeadlessModelServices,
  channelCredentialReferences,
  prepareHeadlessModelServices,
} from '../launcher/headless-model-services.js'
import { projectModelServicesToCodex, resolveDeclaredCodexProviders } from '../launcher/model-service-projection.js'
import { buildCodexRouteEvidence, modelServiceRuntimeEnvironment } from '../launcher/model-service-runtime.js'
import { nativeOpenAiRecoveryEnabled, startResponsesRecovery } from '../launcher/responses-recovery-composition.js'
import { prepareResponsesRecoveryRequest } from '../../assets/launcher/native-responses-recovery.mjs'
import { headlessPlatformOwners } from './headless-platform-owners.js'
import { createServiceCodexPlatform } from './service-codex-platform.js'
import { ChannelExternalInputJournal } from '../launcher/channel-external-input-journal.js'
import { codexThreadMetadata } from '../launcher/agent-bridge-codex-history.js'
import { createServiceApprovalObserver } from '../launcher/service-approval-registry.js'
import type { NativeBridgeMethod } from '../launcher/native-submission-control-server.js'
import { headlessAgentSessions } from '../launcher/headless-agent-sessions.js'
import { HeadlessSessionEvents } from '../launcher/headless-session-events.js'
import { startNativeAgentModelsServer } from '../launcher/native-agent-models.js'
import { HEADLESS_SESSION_TOOLS, headlessSessionToolCall } from '../launcher/headless-session-dynamic-tools.js'
import { headlessDynamicToolsAvailable } from '../launcher/headless-dynamic-capability.js'

const execFileAsync = promisify(execFile)

/** Native approval and execution are supplied by the shared Host authority, never recreated here. */
export interface HeadlessNativeAuthority {
  request(method: string, params: unknown, id?: string | number): unknown | Promise<unknown>
  notification?(method: string, params: unknown): void
  subscribeApprovals?(listener: (event: Record<string, unknown>) => void): () => void
  subscribeContinuationEvents?(listener: (method: string, params: unknown) => void): () => void
  respondApproval?(input: Record<string, unknown>): Promise<unknown>
  execution?: ChatExecutionPreferences
  confirmedWorkMode?(threadId: string): 'default' | 'plan' | undefined
  /** Applies and records the existing execution settings around native calls when available. */
  nativeRequest?(
    method: string,
    params: Readonly<Record<string, unknown>>,
    next: (params: Readonly<Record<string, unknown>>) => Promise<unknown>,
  ): Promise<unknown>
}

/** A Channel and Codex component under the existing service profile owner. */
export async function startHeadlessService(input: {
  readonly configPath: string
  readonly homeDir: string
  readonly appId: string
  readonly profileId: string
  readonly userHome: string
  readonly codexHome: string
  readonly codexExecutable: string
  readonly cwd: string
  readonly environment: NodeJS.ProcessEnv
  readonly generation: string
  readonly managedRuntime?: Parameters<typeof createServiceCodexPlatform>[0]['managedRuntime']
  readonly profileOwnerVerified?: boolean
  readonly serviceOwnerBundledChannel?: boolean
  readonly report: (code: string) => void
}) {
  const cleanup: (() => Promise<void>)[] = []
  const platformOwners = headlessPlatformOwners(input)
  const { approvals, realtimeHub } = platformOwners
  cleanup.push(() => platformOwners.close())
  let closing: Promise<void> | undefined
  const close = () =>
    closing ??= (async () => {
      const errors: unknown[] = []
      for (const dispose of cleanup.reverse()) {
        try {
          await dispose()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Headless service cleanup failed')
    })()
  try {
    const configured = await loadConfig(input.configPath, {
      profileId: input.profileId,
      projectRoot: input.homeDir,
      serviceOwnerBundledChannel: input.serviceOwnerBundledChannel === true,
    })
    const store = new PluginActivationStore(input.homeDir, input.profileId, input.generation)
    const activated = await loadPluginComposition(store, await store.loadActive())
    const configuredIds = new Set(configured.plugins.map(plugin => plugin.id))
    if (activated.some(plugin => configuredIds.has(plugin.id))) throw new Error('PLUGIN_ID_COLLISION')
    const plugins = [...configured.plugins, ...activated]
    const plugin = plugins.find(item => item.id === 'channel' && (item.enabled || item.package !== undefined))
    if (!plugin) {
      const execution = await ChatExecutionPreferences.open({
        file: path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'chat-execution.json'),
        configPath: input.configPath,
        appId: input.appId,
        profileId: input.profileId,
      })
      cleanup.push(() => execution.close())
      const configuration = await CodexChatConfiguration.open({
        preferences: execution,
        file: path.join(
          input.homeDir,
          'apps',
          input.appId,
          'profiles',
          input.profileId,
          'codex-chat-configuration.json',
        ),
        request: async () => {
          throw new Error('CODEX_BACKEND_UNAVAILABLE')
        },
        guard: async (_operation, _args, metadata) =>
          metadata && typeof metadata === 'object'
            && (metadata as Record<string, unknown>)['cordisx/channelContext'] !== undefined
            ? { status: 'rejected', code: 'CHANNEL_CONTEXT_UNAVAILABLE' }
            : undefined,
      })
      cleanup.push(() => configuration.close())
      // The core runtime is started on first use, even when Channel is disabled.
      // It shares this service's execution preferences and never attaches to the user's desktop process.
      let backendStart:
        | Promise<{
          backend: Awaited<ReturnType<typeof startHeadlessCodexBackend>>
          authority: Awaited<ReturnType<typeof createHeadlessNativeAuthority>>
          instance: string
          codexRoute: (id: string) => { provider: unknown; credentials: Record<string, string> } | undefined
        }>
        | undefined
      let activeBackend: Awaited<NonNullable<typeof backendStart>> | undefined
      let retiredBackend = Promise.resolve()
      const ensureBackend = () => {
        if (closing) throw new Error('HEADLESS_SERVICE_CLOSED')
        if (!backendStart) {
          const attempt = (async () => {
            await retiredBackend
            if (closing) throw new Error('HEADLESS_SERVICE_CLOSED')
            const homeConfig = await loadHomeConfig(input.configPath)
            const prepared = prepareHeadlessModelServices(
              homeConfig,
              input.environment,
              await input.managedRuntime?.nativeCodexCredentialNames?.().catch(() => []),
            )
            const available = availableHeadlessModelServices(prepared, prepared.environment, input.report)
            const environment = { ...modelServiceRuntimeEnvironment(available, prepared.environment) }
            const codexRoute = buildCodexRouteEvidence(available, environment)
            delete environment.CORDISX_EXPERIMENTAL_NATIVE_OPENAI_RECOVERY
            // The lazy runtime must project the same saved services as the
            // Channel-backed runtime before Codex reads its configuration.
            if (available.length > 0) {
              const projection = await projectModelServicesToCodex(available, input.codexHome)
              if (projection.providerIds.length !== available.length) {
                throw new Error('HEADLESS_MODEL_SERVICE_PROJECTION_FAILED')
              }
            }
            const version = await execFileAsync(input.codexExecutable, ['--version'], {
              env: environment,
              timeout: 5_000,
            }).then(value => value.stdout.trim()).catch(() => '')
            const authority = await createHeadlessNativeAuthority({
              homeDir: input.homeDir,
              configPath: input.configPath,
              appId: input.appId,
              profileId: input.profileId,
              report: input.report,
              execution,
              knownNewThreadDefault: headlessKnownNewThreadDefault(version),
            })
            authority.authority.subscribeApprovals?.(createServiceApprovalObserver(
              approvals,
              async value => await authority.authority.respondApproval?.(value) ?? { status: 'unavailable' },
            ))
            try {
              const backend = await startHeadlessCodexBackend({
                reviewSessionExecution: true,
                sourceFence: platformOwners.sourceFence,
                codexExecutable: input.codexExecutable,
                codexHome: input.codexHome,
                home: input.userHome,
                configPath: input.configPath,
                environment,
                nativePlatformCatalog: input.managedRuntime?.nativeCodexCatalog,
                managedCodexRuntime: input.managedRuntime,
                declaredProviders: await resolveDeclaredCodexProviders(available, input),
                onRequest: async (method, params, id) =>
                  (method === 'item/tool/call' ? await platform.nativeContinuationToolCall?.(params) : undefined)
                    ?? await authority.authority.request(method, params, id),
                onNotification: platformOwners.forwardNotification(authority.authority.notification),
                nativeRequest: async (method, params, next) =>
                  authority.authority.nativeRequest
                    ? await authority.authority.nativeRequest(method, params, next)
                    : await next(params),
              })
              if (closing) {
                await backend.close()
                throw new Error('HEADLESS_SERVICE_CLOSED')
              }
              authority.setReader(backend.nativeRequest)
              const started = { backend, authority, instance: randomUUID(), codexRoute }
              activeBackend = started
              void backend.disconnected?.then(() => {
                if (closing || activeBackend !== started) return
                activeBackend = undefined
                backendStart = undefined
                try {
                  authority.authority.notification?.('cordisx/connection/closed', {})
                } catch {
                  input.report('CODEX_BACKEND_DISCONNECT_NOTIFY_FAILED')
                }
                retiredBackend = backend.close().finally(() => authority.close()).catch(error => {
                  input.report('CODEX_BACKEND_CLEANUP_FAILED')
                  throw error
                })
                void retiredBackend.catch(() => undefined)
              })
              return started
            } catch (error) {
              await authority.close()
              throw error
            }
          })()
          backendStart = attempt
          void attempt.catch(() => {
            if (backendStart === attempt) backendStart = undefined
          })
        }
        return backendStart
      }
      // Keep one selection fence across calls, including calls made through the
      // settings API and through the Platform router.
      const models = headlessModelSelection(
        async (operation: string, value: unknown, beforeEffect?: () => Promise<boolean>) =>
          await (await ensureBackend()).backend.models(operation, value, beforeEffect),
        () => execution,
      )
      const platform = createServiceCodexPlatform({
        backend: {
          models: async (_operation, options) =>
            (await ensureBackend()).backend.listPlatformModels(options.includeSpeed),
          nativeRequest: async (method, params, beforeEffect) =>
            await (await ensureBackend()).backend.nativeRequest(method, params, beforeEffect),
          instance: () => activeBackend?.instance,
          executionChoices: async (cwd: string) => (await ensureBackend()).backend.executionChoices(cwd),
          get sessionActions() {
            return activeBackend?.backend.sessionActions ?? []
          },
          get exactArchiveLookup() {
            return activeBackend?.backend.exactArchiveLookup === true
          },
          get subscribeNotifications() {
            const current = activeBackend
            const subscribe = current?.backend.subscribeNotifications
            return subscribe
              ? (listener: (method: string, params: unknown) => void) =>
                subscribe((method, params) => {
                  if (activeBackend === current) listener(method, params)
                })
              : undefined
          },
        },
        ...platformOwners.options(() => ({
          preferences: execution,
          backend: activeBackend?.instance,
          ...(activeBackend?.codexRoute ? { codexRoute: activeBackend.codexRoute } : {}),
          workMode: id => activeBackend?.authority.authority.confirmedWorkMode?.(id),
        })),
        taskApproval: async () => (await execution.defaults()).settings.approval,
      })
      cleanup.push(async () => {
        try {
          await platform.close()
        } finally {
          const current = await backendStart?.catch(() => undefined)
          try {
            await current?.backend.close()
          } finally {
            await current?.authority.close()
            await retiredBackend
          }
        }
      })
      return {
        channel: undefined,
        channelTasks: undefined,
        approvals,
        executionControl: async (value: Record<string, unknown>) => await nativeExecutionControl(value, execution),
        platform,
        managerChannelOwner: undefined,
        channelLifecycle: undefined,
        codex: createHeadlessCodexOperations({
          configuration: (operation, args, metadata) => configuration.call(operation, args, metadata),
          configPath: input.configPath,
          environment: input.environment,
          models,
          native: {
            executionPreferences: () => execution,
            exists: async sessionId =>
              (await codexThreadMetadata({
                nativeRequest: async (method, params) =>
                  await (await ensureBackend()).backend.nativeRequest(method, params),
              }, sessionId))?.id === sessionId,
          },
          closed: () => closing !== undefined,
        }),
        snapshot: () => undefined,
        close,
      }
    }
    const packageStore = plugin.package === undefined
      ? undefined
      : new PackagePluginServiceConfigStore(input.homeDir, input.profileId, input.generation)
    if (packageStore) {
      const credentials = new LauncherSecretStore({ homeDir: input.homeDir })
      await new ManagerChannelDraftJournal({
        homeDir: input.homeDir,
        configPath: input.configPath,
        profileId: input.profileId,
        store: credentials,
        packageStore,
        packageOwnerVerified: input.profileOwnerVerified === true,
      }).recover()
    }
    const state = await (packageStore?.persistence.read ?? readServiceConfigState)({
      profileId: input.profileId,
      pluginId: 'channel',
      serviceId: 'runtime',
      initialConfig: CHANNEL_SERVICE_CONFIG_INITIAL as unknown as Parameters<
        typeof readServiceConfigState
      >[0]['initialConfig'],
    }, input.configPath)
    const channelConfiguration = parseChannelServiceConfig(state.config)
    const homeConfig = await loadHomeConfig(input.configPath)
    const modelServices = prepareHeadlessModelServices(
      homeConfig,
      input.environment,
      await input.managedRuntime?.nativeCodexCredentialNames?.().catch(() => []),
    )
    const credentialEnvironment = withoutLauncherSecrets(
      modelServices.environment,
      channelCredentialReferences(channelConfiguration),
    )
    const availableServices = availableHeadlessModelServices(modelServices, credentialEnvironment, input.report)
    const backendEnvironment = { ...modelServiceRuntimeEnvironment(availableServices, credentialEnvironment) }
    delete backendEnvironment.CORDISX_EXPERIMENTAL_NATIVE_OPENAI_RECOVERY
    const nativeOpenAiRecovery = nativeOpenAiRecoveryEnabled(input.environment)
    let backend: Awaited<ReturnType<typeof startHeadlessCodexBackend>> | undefined
    const readRecoveryAccount = async () => {
      if (!backend) throw new Error('HEADLESS_BACKEND_UNAVAILABLE')
      return await backend.readRecoveryAccount()
    }
    let responsesRecovery: Awaited<ReturnType<typeof startResponsesRecovery>> | undefined
    const service = createLocalChannelService({
      artifactDirectory: path.dirname(plugin.entry),
      ...(plugin.configuredServiceEntry === undefined && plugin.package === undefined
        ? {}
        : { runtimeEntry: plugin.configuredServiceEntry ?? './services/runtime.mjs' as const }),
      dataDir: path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'channel-runtime'),
      source: plugin.source ?? pathToFileURL(plugin.entry).href,
      environment: input.environment,
      homeDir: input.homeDir,
    })
    // Register cleanup before starting: an early failure must not strand the transport.
    const disposeService = () => service.dispose()
    cleanup.push(disposeService)
    // Only the validated app-server version has documented fresh-session default-mode evidence.
    let executableMissing = false
    let version = await execFileAsync(input.codexExecutable, ['--version'], {
      env: backendEnvironment,
      timeout: 5_000,
    }).then(value => value.stdout.trim()).catch(error => {
      executableMissing = (error as NodeJS.ErrnoException).code === 'ENOENT'
      return ''
    })
    const nativeAuthority = await createHeadlessNativeAuthority({
      homeDir: input.homeDir,
      configPath: input.configPath,
      appId: input.appId,
      profileId: input.profileId,
      report: input.report,
      knownNewThreadDefault: headlessKnownNewThreadDefault(version),
    })
    cleanup.push(() => nativeAuthority.close())
    const authority = nativeAuthority.authority
    const contextObserver = new NativeContextObserver(new ContextObservations())
    const unsubscribeContext = authority.subscribeContinuationEvents
      ? attachNativeContextObserver(listener => authority.subscribeContinuationEvents!(listener), contextObserver)
      : undefined
    cleanup.push(async () => {
      unsubscribeContext?.()
      contextObserver.dispose()
    })
    const profileConfig = homeConfig.apps.codex?.profiles[input.profileId]
    let catalog: Awaited<ReturnType<typeof prepareHeadlessStaticCatalog>>
    let reviewCatalog: Awaited<ReturnType<typeof prepareApprovalReviewCatalog>>
    let configuredRecoveryAvailable = false, forceNativeOpenAiForRecovery = false, resourcesPrepared = false
    let dynamicToolsAvailable = false
    let backendStart: Promise<NonNullable<typeof backend>> | undefined
    let backendInstance: string | undefined
    let retiredBackend = Promise.resolve()
    cleanup.push(async () => {
      const current = await backendStart?.catch(() => undefined)
      try {
        await current?.close()
        await retiredBackend
      } finally {
        try {
          await reviewCatalog?.close()
        } finally {
          try {
            await catalog?.close()
          } finally {
            await responsesRecovery?.close()
          }
        }
      }
    })
    const prepareBackendResources = async () => {
      if (resourcesPrepared) return
      if (executableMissing) {
        version = (await execFileAsync(input.codexExecutable, ['--version'], {
          env: backendEnvironment,
          timeout: 5_000,
        })).stdout.trim()
        executableMissing = false
      }
      dynamicToolsAvailable = await headlessDynamicToolsAvailable({
        executable: input.codexExecutable,
        cwd: input.cwd,
        home: input.userHome,
        environment: input.environment,
      })
      if (availableServices.length > 0) {
        const projection = await projectModelServicesToCodex(availableServices, input.codexHome)
        if (projection.providerIds.length !== availableServices.length) {
          throw new Error('HEADLESS_MODEL_SERVICE_PROJECTION_FAILED')
        }
      }
      let preparedCatalog: typeof catalog
      let preparedReview: typeof reviewCatalog
      let preparedRecovery: typeof responsesRecovery
      try {
        preparedRecovery = await startResponsesRecovery(
          input.codexHome,
          availableServices,
          nativeOpenAiRecovery ? readRecoveryAccount : undefined,
        )
        preparedCatalog = await prepareHeadlessStaticCatalog({
          enabled: await headlessLiveBudgetEnabled(
            path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'channel-conversations.json'),
          ),
          nativeVersion: version.replace(/^codex-cli\s+/u, ''),
          executable: input.codexExecutable,
          codexHome: input.codexHome,
          userHome: input.userHome,
          cwd: input.cwd,
          environment: backendEnvironment,
        })
        if (preparedCatalog && profileConfig?.approvalReview?.settings) {
          throw new Error('REVIEW_CATALOG_BUDGET_CONFLICT')
        }
        preparedReview = await prepareApprovalReviewCatalog({
          settings: profileConfig?.approvalReview?.settings ?? undefined,
          configPath: input.configPath,
          nativeVersion: version.replace(/^codex-cli\s+/u, ''),
        })
        if (closing) throw new Error('HEADLESS_SERVICE_CLOSED')
        catalog = preparedCatalog
        reviewCatalog = preparedReview
        responsesRecovery = preparedRecovery
        if (reviewCatalog) authority.execution?.bindReviewProvider(reviewCatalog.providerId, reviewCatalog.modelIds)
        configuredRecoveryAvailable = version === 'codex-cli 0.172.0' && !catalog && !reviewCatalog
        forceNativeOpenAiForRecovery = nativeOpenAiRecovery && configuredRecoveryAvailable
        nativeAuthority.setKnownNewThreadDefault(headlessKnownNewThreadDefault(version))
        resourcesPrepared = true
      } catch (error) {
        await preparedReview?.close().catch(() => undefined)
        await preparedCatalog?.close().catch(() => undefined)
        await preparedRecovery?.close().catch(() => undefined)
        throw error
      }
    }
    const nativeRecoveryReady = async () => {
      if (!forceNativeOpenAiForRecovery || !backend || !responsesRecovery) return false
      try {
        const overrides = await responsesRecovery.prepareConfigured('openai', await readRecoveryAccount())
        return typeof overrides.openai_base_url === 'string'
      } catch {
        return false
      }
    }
    const crossProviderRecoveryReady = async (target: { providerId: string; model: string }) => {
      if (target.providerId === 'openai') return nativeRecoveryReady()
      if (!configuredRecoveryAvailable || !responsesRecovery) return false
      try {
        const overrides = await responsesRecovery.prepareConfigured(target.providerId)
        const route = overrides[`model_providers.${target.providerId}`]
        if (!route || typeof route !== 'object' || Array.isArray(route)) return false
        const value = route as Record<string, unknown>
        return value.wire_api === 'responses' && typeof value.base_url === 'string'
          && /^http:\/\/127\.0\.0\.1:\d+\//u.test(value.base_url)
      } catch {
        return false
      }
    }
    let native: ChannelNativeSessions | undefined
    let chatConfiguration: CodexChatConfiguration | undefined
    let channelTools: ChannelConversationTools | undefined
    let channelEnabled = () => false
    const activeChannelTools = () => channelEnabled() ? channelTools : undefined
    let agentSessions: ReturnType<typeof headlessAgentSessions> | undefined
    const sessionEvents = new HeadlessSessionEvents()
    cleanup.push(async () => sessionEvents.close())
    const sessionMcp = await startNativeAgentModelsServer()
    sessionMcp.bindHandler(async (operation, value, metadata) =>
      typeof operation === 'string' && operation.startsWith('unified-session:')
        ? await agentSessions?.call(operation, value, metadata)
          ?? { status: 'unavailable', reason: 'session-operations-unavailable' }
        : { status: 'unavailable', reason: 'session-operation-unsupported' }
    )
    cleanup.push(() => sessionMcp.close())
    let logicalHistory: ((params: unknown) => Promise<unknown>) | undefined
    let guardNativeSource: ((method: string, params: Readonly<Record<string, unknown>>) => () => void) | undefined
    let guardNativeHandoff: ((method: string, params: Readonly<Record<string, unknown>>) => void) | undefined
    const ensureBackend = (): Promise<NonNullable<typeof backend>> => {
      if (closing) return Promise.reject(new Error('HEADLESS_SERVICE_CLOSED'))
      if (!backendStart) {
        const attempt = (async () => {
          await retiredBackend
          if (closing) throw new Error('HEADLESS_SERVICE_CLOSED')
          if (resourcesPrepared) {
            const currentVersion = await execFileAsync(input.codexExecutable, ['--version'], {
              env: backendEnvironment,
              timeout: 5_000,
            }).then(value => value.stdout.trim()).catch(() => '')
            if (currentVersion !== version) throw new Error('CODEX_BACKEND_VERSION_CHANGED')
          }
          await prepareBackendResources()
          const started = await startHeadlessCodexBackend({
            sourceFence: platformOwners.sourceFence,
            codexExecutable: input.codexExecutable,
            codexHome: input.codexHome,
            home: input.userHome,
            configPath: input.configPath,
            environment: backendEnvironment,
            channelSessionMcpBinding: sessionMcp.bindingPath,
            nativePlatformCatalog: input.managedRuntime?.nativeCodexCatalog,
            managedCodexRuntime: input.managedRuntime,
            declaredProviders: await resolveDeclaredCodexProviders(availableServices, input),
            ...(catalog ? { modelCatalogPath: catalog.path } : {}),
            ...(reviewCatalog ? { modelCatalogPath: reviewCatalog.path, modelCatalogPreserveProvider: true } : {}),
            ...(forceNativeOpenAiForRecovery ? { forceNativeOpenAiForRecovery, nativeRecoveryReady } : {}),
            ...(catalog ? { staticCatalog: { ...catalog, nativeVersion: version.replace(/^codex-cli\s+/u, '') } } : {}),
            contextObserver,
            onRequest: (method, params, id) =>
              method === 'item/tool/call'
                ? native?.isPreparing(String((params as { threadId?: unknown })?.threadId ?? ''))
                  ? handlePreparationToolCall(params, native, activeChannelTools())
                  : (async () =>
                    await headlessSessionToolCall(
                      params,
                      (operation, value, metadata) =>
                        agentSessions?.call(operation, value, metadata)
                          ?? Promise.resolve({ status: 'unavailable', reason: 'session-operations-unavailable' }),
                      (operation, value, metadata) =>
                        activeChannelTools()?.call(operation, value, metadata)
                          ?? Promise.resolve({ status: 'unavailable', reason: 'channel-operations-unavailable' }),
                    )
                      ?? await platform.nativeContinuationToolCall?.(params)
                      ?? (channelEnabled() ? await logicalHistory?.(params) : undefined)
                      ?? { success: false, contentItems: [{ type: 'inputText', text: '{"status":"unavailable"}' }] })()
                : (async () => {
                  const handled = await sessionEvents.request(
                    method,
                    params,
                    id,
                    async threadId => await agentSessions?.isCodexSession(threadId) === true,
                  )
                  return handled.handled ? await handled.result : await authority.request(method, params, id)
                })(),
            onDispatch: (operationId, threadId, turnId) => native?.observedDispatch(operationId, threadId, turnId),
            preparationTools: operationId =>
              version === 'codex-cli 0.167.0-alpha.3.2' && native?.isPreparationOperation(operationId)
                ? CHANNEL_PREPARATION_TOOLS
                : dynamicToolsAvailable && operationId.startsWith('channel:')
                ? HEADLESS_SESSION_TOOLS
                : undefined,
            prepareProject: async (projectId, readOnly) => {
              if (!chatConfiguration) throw new Error('PROJECT_AUTHORITY_UNAVAILABLE')
              return await chatConfiguration.prepareProject(projectId, readOnly)
            },
            bindCreatedProject: async (threadId, projectId, beforeEffect, fullAccess) =>
              await chatConfiguration?.bindCreatedProject(threadId, projectId, beforeEffect, fullAccess) ?? false,
            nativeRequest: async (method, params, next) => {
              const release = guardNativeSource?.(method, params)
              let effectPossible = false, settled = false
              try {
                const guarded = async (prepared: Readonly<Record<string, unknown>>) => {
                  let recovered = prepared
                  try {
                    recovered = await prepareResponsesRecoveryRequest(method, prepared, {
                      readThread: threadId => {
                        if (!backend) throw new Error('HEADLESS_BACKEND_UNAVAILABLE')
                        return backend.nativeRequest('thread/read', { threadId, includeTurns: false }) as Promise<
                          { thread?: { modelProvider?: unknown } }
                        >
                      },
                      ...(nativeOpenAiRecovery ? { readAccount: readRecoveryAccount } : {}),
                      prepare: responsesRecovery!.prepareConfigured,
                    })
                  } catch {}
                  guardNativeHandoff?.(method, recovered)
                  effectPossible = true
                  return next(recovered)
                }
                const result =
                  await (authority.nativeRequest ? authority.nativeRequest(method, params, guarded) : guarded(params))
                settled = true
                return result
              } catch (error) {
                // An RPC error can follow an effect. Keep this writer fence until
                // the owner closes unless the failure happened before dispatch.
                if (
                  !effectPossible || method === 'turn/steer' && typeof params.expectedTurnId === 'string'
                    && channelSteerNotActive(error, params.expectedTurnId)
                ) settled = true
                throw error
              } finally {
                if (settled) release?.()
              }
            },
            onNotification: platformOwners.forwardNotification(
              authority.notification,
              (m, p) => sessionEvents.notification(m, p),
            ),
          })
          if (closing) {
            await started.close()
            throw new Error('HEADLESS_SERVICE_CLOSED')
          }
          backend = started
          backendInstance = randomUUID()
          void started.disconnected?.then(() => {
            if (closing || backend !== started) return
            backend = undefined
            backendInstance = undefined
            backendStart = undefined
            sessionEvents.disconnected()
            try {
              authority.notification?.('cordisx/connection/closed', {})
            } catch {
              input.report('CODEX_BACKEND_DISCONNECT_NOTIFY_FAILED')
            }
            retiredBackend = started.close().catch(error => {
              input.report('CODEX_BACKEND_CLEANUP_FAILED')
              throw error
            })
            void retiredBackend.catch(() => undefined)
          })
          return started
        })()
        backendStart = attempt
        void attempt.catch(() => {
          if (backendStart === attempt) backendStart = undefined
        })
      }
      return backendStart
    }
    if (plugin.enabled && !executableMissing) await ensureBackend()
    else if (plugin.enabled) input.report('CODEX_BACKEND_UNAVAILABLE')
    const nativeRequest = async (
      method: NativeBridgeMethod,
      params: Readonly<Record<string, unknown>>,
      beforeEffect?: () => boolean,
    ) => await (await ensureBackend()).nativeRequest(method, params, beforeEffect)
    nativeAuthority.setReader(nativeRequest)
    const models = headlessModelSelection(
      async (operation: string, value: unknown, beforeEffect?: () => Promise<boolean>) =>
        await (await ensureBackend()).models(operation, value, beforeEffect),
      () => authority.execution,
    )
    const bridge = {
      call: async (...args: Parameters<AgentBridge['call']>) =>
        await (await ensureBackend()).call(args[0], args[1], args[2]),
      prepareChannelSession: async (...args: Parameters<NonNullable<AgentBridge['prepareChannelSession']>>) =>
        await (await ensureBackend()).prepareChannelSession(...args),
    } as unknown as AgentBridge
    let externalTasks: import('./service-external-tasks.js').ServiceExternalTasks | undefined
    const platform = createServiceCodexPlatform({
      backend: {
        models: async (_operation, options) => (await ensureBackend()).listPlatformModels(options.includeSpeed),
        nativeRequest,
        instance: () => backendInstance,
        get sessionActions() {
          return backend?.sessionActions ?? []
        },
        get exactArchiveLookup() {
          return backend?.exactArchiveLookup === true
        },
        get subscribeNotifications() {
          const current = backend
          const subscribe = current?.subscribeNotifications
          return subscribe
            ? (listener: (method: string, params: unknown) => void) =>
              subscribe((method, params) => {
                if (backend === current) listener(method, params)
              })
            : undefined
        },
      },
      ...platformOwners.options(
        () => ({
          preferences: authority.execution,
          backend: backendInstance,
          codexRoute: buildCodexRouteEvidence(availableServices, backendEnvironment),
          workMode: id => authority.confirmedWorkMode?.(id),
        }),
        () => channel.logicalOwner?.store,
      ),
      taskApproval: async () => (await authority.execution!.defaults()).settings.approval,
      externalTasks: () => channelEnabled() ? externalTasks : undefined,
    })
    cleanup.push(() => platform.close())
    const workspace = input.environment.CORDISX_CHANNEL_WORKSPACE
    const headlessProjects = workspace ? await HeadlessProjectCatalog.open(workspace) : undefined
    chatConfiguration = await CodexChatConfiguration.open({
      preferences: authority.execution!,
      ...(headlessProjects
        ? {
          headlessProjects,
          sandboxAuxiliaryRoot: managementMailboxRoot(
            pluginManagementRpcPaths(input.homeDir, input.appId, input.profileId),
          ),
        }
        : {}),
      file: path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'codex-chat-configuration.json'),
      catalog: async () => (await models('list', {})).providers ?? [],
      request: nativeRequest,
      guard: async (operation, args, metadata) => {
        if (
          !channelTools && metadata && typeof metadata === 'object'
          && (metadata as Record<string, unknown>)['cordisx/channelContext'] !== undefined
        ) return { status: 'rejected', code: 'CHANNEL_CONTEXT_UNAVAILABLE' }
        return channelTools?.executionGuard(operation, args, metadata)
      },
    })
    cleanup.push(() => chatConfiguration.close())
    const fallbackEnv = forceNativeOpenAiForRecovery && input.environment.CORDISX_HEADLESS_PROVIDER_ID
      && input.environment.CORDISX_HEADLESS_MODEL_ID
    const externalHome = channelExternalRuntimeHome(input.homeDir, input.profileId)
    const memoryConnect = composeHeadlessManagedMemoryConnection(homeConfig, backendEnvironment, input.managedRuntime)
    const managedExternal = input.managedRuntime ? { managed: input.managedRuntime.owns, connect: memoryConnect } : {}
    native = new ChannelNativeSessions({
      memoryConnect,
      codexHome: input.codexHome,
      bridge: () => bridge,
      nativeRequest,
      logicalOwnerIdentity: async () => await (await ensureBackend()).nativeOwnerIdentity(),
      logicalHandoffWriteGuardReady: () => guardNativeHandoff !== undefined,
      models,
      configuration: chatConfiguration,
      cwd: workspace || input.cwd,
      external: {
        config: () => loadHomeConfig(input.configPath),
        env: {
          ...input.environment,
          CORDISX_HOME: input.homeDir,
          DSH_HOME: externalHome.dshHome,
          CLAUDE_CONFIG_DIR: externalHome.claudeHome,
        },
        agyAppDataDir: externalHome.agyAppDataDir,
        ...managedExternal,
        channel: (operation, value, metadata) =>
          activeChannelTools()?.call(operation, value, metadata)
            ?? Promise.resolve({ status: 'unavailable', code: 'CHANNEL_UNAVAILABLE' }),
        sessionTools: (operation, value, metadata) =>
          agentSessions?.call(operation, value, metadata)
            ?? Promise.resolve({ status: 'unavailable', reason: 'session-operations-unavailable' }),
      },
      get nativeVersion() {
        return version
      },
      get fallbackProviderId() {
        return fallbackEnv ? input.environment.CORDISX_HEADLESS_PROVIDER_ID : undefined
      },
      get fallbackModel() {
        return fallbackEnv ? input.environment.CORDISX_HEADLESS_MODEL_ID : undefined
      },
      get crossProviderForkReady() {
        return configuredRecoveryAvailable ? crossProviderRecoveryReady : undefined
      },
      get confirmedResumeTarget() {
        return configuredRecoveryAvailable
          ? (threadId: string) =>
            headlessResumeSelection({
              profileDirectory: path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId),
              threadId,
              execution: authority.execution?.read('local', threadId),
            })
          : undefined
      },
      cli: configuredChannelCliContext(input.homeDir, input.profileId),
      sectionName: () => undefined,
      name: event => service.conversationAccess()?.name?.(event) ?? Promise.resolve(undefined),
      ...(authority.execution ? { execution: authority.execution } : {}),
      contextObserver,
      ...(authority.confirmedWorkMode ? { confirmedWorkMode: authority.confirmedWorkMode } : {}),
      ...(authority.subscribeApprovals ? { subscribeApprovals: authority.subscribeApprovals } : {}),
      ...(authority.subscribeContinuationEvents
        ? { subscribeContinuationEvents: authority.subscribeContinuationEvents }
        : {}),
      ...(authority.respondApproval ? { respondApproval: authority.respondApproval } : {}),
      onApprovalSource: (reference, source, decision) => approvals.recordSource(reference, source, decision),
      answerChannelApproval: async value => {
        const result = await approvals.answerChannel(value, () => closing === undefined)
        if (result.status === 'unknown') throw new Error('HEADLESS_APPROVAL_WRITE_UNCONFIRMED')
        return result
      },
      realtimeHub,
      report: input.report,
    })
    const approvalNative = native
    const unsubscribeApprovals = approvalNative.approvalEvents?.(event =>
      approvals.observe(
        event,
        async value => await approvalNative.answerApproval(value),
      )
    )
    cleanup.push(async () => unsubscribeApprovals?.())
    cleanup.push(() => native!.close())
    agentSessions = headlessAgentSessions({
      appId: input.appId,
      home: input.homeDir,
      profile: input.profileId,
      configPath: input.configPath,
      environment: input.environment,
      execution: authority.execution!,
      configuration: chatConfiguration,
      nativeRequest,
      events: sessionEvents.events,
      catalog: async () => (await models('list', {})).providers ?? [],
      ...managedExternal,
      native: () => native,
      tools: activeChannelTools,
      closed: () => closing !== undefined,
    })
    cleanup.push(() => agentSessions!.close())
    const channel = await createConfiguredChannelConsumer({
      service,
      homeDir: input.homeDir,
      configPath: input.configPath,
      appId: input.appId,
      logicalRuntime: true,
      initiallyPaused: !plugin.enabled,
      profileId: input.profileId,
      native: () => native,
      report: input.report,
      defaultCwd: () => workspace || input.cwd,
      documents: value =>
        configuredPluginDocuments(
          plugins.map(item => item.id === 'channel' ? { ...item, enabled: channelEnabled() } : item),
          value,
        ),
    })
    const channelInputsDir = path.join(
      input.homeDir,
      'apps',
      input.appId,
      'profiles',
      input.profileId,
      'platform-runtime',
      'channel-inputs',
    )
    externalTasks = channel.consumer?.externalTasks.withJournal(new ChannelExternalInputJournal(channelInputsDir))
    channelTools = channel.tools
    channelEnabled = () => !!service.generation() && channel.consumer?.lifecycle.suspended !== true
    logicalHistory = channel.consumer ? params => channel.consumer!.logicalHistoryCall(params) : undefined
    guardNativeSource = channel.consumer
      ? (method, params) => channel.consumer!.enterNativeSourceOperation(method, params)
      : undefined
    guardNativeHandoff = channel.consumer
      ? (method, params) => channel.consumer!.assertNativeHandoff(method, params)
      : undefined
    // Consumer disposal owns service disposal from here on.
    cleanup.splice(cleanup.indexOf(disposeService), 1)
    cleanup.push(async () => {
      externalTasks = undefined
      await channel.dispose()
    })
    if (plugin.enabled) await service.start(state.config)
    const channelLifecycle = plugin.package && packageStore && channel.consumer
      ? new ServiceChannelLifecycle({
        plugin,
        service,
        consumer: channel.consumer,
        resolve: async active => (await loadPluginComposition(store, active)).find(item => item.id === 'channel'),
        readConfiguration: async () => {
          const configuration = parseChannelServiceConfig(
            (await packageStore.persistence.read({
              profileId: input.profileId,
              pluginId: 'channel',
              serviceId: 'runtime',
              initialConfig: CHANNEL_SERVICE_CONFIG_INITIAL as unknown as Parameters<
                typeof readServiceConfigState
              >[0]['initialConfig'],
            })).config,
          )
          const safeEnvironment = withoutLauncherSecrets(backendEnvironment, channelCredentialReferences(configuration))
          const exposed = Object.keys(backendEnvironment).filter(key => !(key in safeEnvironment))
          if (exposed.length) {
            await retiredBackend
            if (backendStart || backend) throw new Error('CHANNEL_CREDENTIAL_ENVIRONMENT_REQUIRES_NEW_BACKEND')
            for (const key of exposed) delete backendEnvironment[key]
          }
          return configuration
        },
      })
      : undefined
    const codex = createHeadlessCodexOperations({
      configuration: (operation, value, metadata) => chatConfiguration.call(operation, value, metadata),
      projectsAvailable: headlessProjects !== undefined,
      configPath: input.configPath,
      environment: input.environment,
      models,
      ...(authority.execution
        ? { native: { executionPreferences: () => authority.execution, exists: id => native!.exists(id) } }
        : {}),
      channelTools: activeChannelTools,
      preparing: metadata => channelEnabled() && channel.consumer?.agentAccess.preparation(metadata) === true,
      closed: () => closing !== undefined,
    })
    return {
      channel,
      channelTasks: channel.consumer === undefined ? undefined : async (
        operation: string,
        args: unknown,
        beforeEffect?: () => boolean,
      ) => {
        if (closing || !channel.consumer || !channelEnabled()) throw new Error('CHANNEL_TASK_SETTINGS_UNAVAILABLE')
        return await channel.consumer.lifecycle.callback(async () =>
          await channel.consumer!.taskSettings.call(operation, args, undefined, beforeEffect)
        )
      },
      approvals,
      executionControl: async (value: Record<string, unknown>) => {
        if (!authority.execution) throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
        return await nativeExecutionControl(value, authority.execution)
      },
      codex,
      platform,
      managerChannelOwner: { plugin, service },
      channelLifecycle,
      snapshot: () => service.snapshot(),
      close,
    }
  } catch (error) {
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Headless startup failed')
    }
    throw error
  }
}
