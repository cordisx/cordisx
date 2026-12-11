import { HeadlessSessionPolicyFence } from './headless-session-policy-fence.js'
import { readNativeExecutionChoices } from '../providers/local-execution-choices.js'
import { nativeModelHasFast } from '../providers/native-account-speed.js'
import { platformNativeSpeedCatalog } from './platform-native-speed-catalog.js'
import { headlessConfiguredProviders } from './headless-configured-providers.js'
import { type AgentBridgeCodexAuthority, createCodexBridgeHandler } from './agent-bridge.js'
import { type ChannelPreparedCodexRequest, prepareChannelCodexSession } from './agent-bridge-channel-prepare.js'
import { type CodexAppServerRpc, startLocalCodexAppServer } from '../providers/codex-app-server.js'
import { nativeResumeProviderMismatch } from './native-resume-provider-mismatch.js'
import { parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import { channelNativeIdle } from './channel-native-idle.js'
import type { NativeBridgeMethod } from './native-submission-control-server.js'
import { bindHeadlessCatalog } from './headless-catalog-binding.js'
import { HeadlessContextCapture } from './headless-context-capture.js'
import { HeadlessSettingsObserver } from './headless-settings-observer.js'
import { nativeOwnerIdentity } from '../../assets/launcher/native-owner-account.mjs'
import {
  createHeadlessManagedCodexRoutes,
  type HeadlessManagedCodexAuthority,
} from './headless-managed-codex-routes.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { ModelPreferencesMap } from '../model-service-contracts.js'
import { loadModelPreferencesMap, projectProviderCatalogEntries } from './model-preferences-store.js'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

/** A native preflight refusal is safe to report; transport failures remain uncertain. */
function providerSwitchRefused(error: unknown, current: unknown, requested: string): boolean {
  return typeof current === 'string' && nativeResumeProviderMismatch(error, requested) === current
}

export type NativePlatformCatalog = (
  effective: Readonly<Record<string, { readonly wire_api?: string; readonly base_url?: string }>>,
  environment: NodeJS.ProcessEnv,
) => Promise<readonly NativeModelProviderCatalogEntry[]>

/** A launch-owned CLI app-server; it never attaches to a Desktop process. */
export async function startHeadlessCodexBackend(input: {
  readonly codexExecutable: string
  readonly codexHome: string
  readonly home: string
  readonly configPath?: string
  readonly readModelPreferences?: () => Promise<ModelPreferencesMap>
  readonly timeoutMs?: number
  readonly environment?: NodeJS.ProcessEnv
  readonly declaredProviders?: readonly NativeModelProviderCatalogEntry[]
  readonly nativePlatformCatalog?: NativePlatformCatalog | undefined
  readonly managedCodexRuntime?: HeadlessManagedCodexAuthority | undefined
  readonly modelCatalogPath?: string
  readonly modelCatalogPreserveProvider?: boolean
  readonly forceNativeOpenAiForRecovery?: boolean
  readonly nativeRecoveryReady?: () => Promise<boolean>
  readonly channelSessionMcpBinding?: string
  readonly staticCatalog?: {
    readonly path: string
    readonly bytes: Uint8Array
    readonly sha256: string
    readonly nativeVersion: string
  }
  readonly contextObserver?: import('./native-context-observer.js').NativeContextObserver
  /** The launch's existing approval authority owns responses to native requests. */
  readonly onRequest: (method: string, params: unknown, id?: string | number) => unknown | Promise<unknown>
  readonly onNotification?: (method: string, params: unknown) => void
  readonly onDispatch?: (operationId: string, threadId: string, turnId?: string) => void
  readonly preparationTools?: (operationId: string) => readonly unknown[] | undefined
  readonly prepareProject?: (projectId: string, readOnly?: boolean) => Promise<Record<string, unknown>>
  readonly bindCreatedProject?: (
    threadId: string,
    projectId: string,
    beforeEffect?: () => Promise<boolean>,
    fullAccess?: true,
  ) => Promise<boolean>
  readonly nativeRequest?: (
    method: NativeBridgeMethod,
    params: Readonly<Record<string, unknown>>,
    next: (params: Readonly<Record<string, unknown>>) => Promise<unknown>,
  ) => Promise<unknown>
  readonly reviewSessionExecution?: true
  readonly sourceFence?: <T>(
    method: string,
    params: Readonly<Record<string, unknown>>,
    send: (markDispatched: () => void) => Promise<T>,
  ) => Promise<T>
  readonly startServer?: typeof startLocalCodexAppServer
}) {
  const server = await (input.startServer ?? startLocalCodexAppServer)({
    id: 'headless-local',
    kind: 'local-codex',
    displayName: 'Local Codex',
    sourceProviderId: 'codex',
    codexExecutable: input.codexExecutable,
    codexHome: input.codexHome,
    enabled: true,
    timeoutMs: input.timeoutMs ?? 30_000,
  }, {
    environment: { ...input.environment ?? process.env, HOME: input.home },
    experimentalApi: true,
    ...(input.channelSessionMcpBinding
      ? {
        channelSessionMcp: {
          serverName: `cordisx_channel_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
          command: process.execPath,
          script: fileURLToPath(new URL('../../assets/launcher/native-agent-models-mcp.mjs', import.meta.url)),
          binding: input.channelSessionMcpBinding,
        },
      }
      : {}),
    ...(input.forceNativeOpenAiForRecovery ? { forceNativeOpenAi: true } : {}),
    ...(input.modelCatalogPath ? { modelCatalogPath: input.modelCatalogPath } : {}),
    ...(input.modelCatalogPreserveProvider ? { modelCatalogPreserveProvider: true } : {}),
  })
  try {
    const catalogReceipt = input.staticCatalog && server.requestWithReceipt
      ? await bindHeadlessCatalog({
        server,
        catalog: input.staticCatalog,
        nativeVersion: input.staticCatalog.nativeVersion,
        cwd: input.codexHome,
      })
      : undefined
    const contextCapture = catalogReceipt && input.contextObserver
      ? new HeadlessContextCapture(server, catalogReceipt, input.contextObserver)
      : undefined
    if (!server.subscribeRequests) throw new Error('App-server request handling is unavailable')
    const unsubscribeRequests = server.subscribeRequests(input.onRequest)
    const settingsObserver = new HeadlessSettingsObserver(server)
    const policyFence = input.reviewSessionExecution && new HeadlessSessionPolicyFence(async threadId => {
      const { thread } = await server.request<{ thread?: { id?: string; status?: { type?: string } } }>(
        'thread/read',
        { threadId, includeTurns: false },
      )
      return thread?.id === threadId && (thread.status?.type === 'idle' || thread.status?.type === 'active')
    })
    const unsubscribeNotifications = input.onNotification === undefined
      ? undefined
      : server.subscribeNotifications?.(input.onNotification)
    const readPreferences = async (): Promise<ModelPreferencesMap> =>
      input.readModelPreferences
        ? await input.readModelPreferences().catch(() => ({}))
        : await loadModelPreferencesMap(input.configPath)
    const managedRoutes = createHeadlessManagedCodexRoutes(
      input.managedCodexRuntime,
      input.declaredProviders,
      readPreferences,
    )
    const nativeConfigProviderIds = new Set<string>()
    const authority: AgentBridgeCodexAuthority = {
      ...(input.onDispatch ? { observedDispatch: input.onDispatch } : {}),
      ...(input.preparationTools ? { preparationTools: input.preparationTools } : {}),
      ...(input.prepareProject ? { prepareProject: input.prepareProject } : {}),
      ...(input.bindCreatedProject ? { bindCreatedProject: input.bindCreatedProject } : {}),
      nativeRequest: async (method: NativeBridgeMethod, params, beforeEffect) => {
        const dispatch = async (value: Readonly<Record<string, unknown>>) => {
          const preparedManaged = await managedRoutes.prepareRequest(
            method,
            value,
            async threadId => {
              const res = await server.request<{ thread?: { modelProvider?: unknown } }>(
                'thread/read',
                { threadId, includeTurns: false },
              )
              return typeof res.thread?.modelProvider === 'string' ? res.thread.modelProvider : undefined
            },
            nativeConfigProviderIds,
          )
          let selected = preparedManaged
          if (method === 'thread/start' && selected.model == null && selected.modelProvider == null) {
            const config = await server.request<{ config?: Record<string, unknown> }>('config/read', {
              includeLayers: false,
              ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
            })
            const native = config.config ?? {}
            if (native.model_provider == null || native.model_provider === 'openai') {
              const provider = projectProviderCatalogEntries(await listBaseProviders(), await readPreferences())
                .find(item => item.providerId === 'openai')
              if (typeof native.model === 'string' && !provider?.models.some(row => row.id === native.model)) {
                throw new Error('MODEL_NOT_IN_NATIVE_CATALOG')
              }
              if (native.model == null) {
                if (!provider?.defaultModelId) throw new Error('NATIVE_DEFAULT_MODEL_UNAVAILABLE')
                selected = { ...selected, model: provider.defaultModelId }
              }
            }
          }
          let sent = false
          const run = (markDispatched: () => void) => {
            const send = (params: Readonly<Record<string, unknown>>) => {
              const write = (markSent: () => void) => {
                if (beforeEffect && !beforeEffect()) throw new Error('PROVIDER_AUTHORIZATION_CHANGED')
                markDispatched()
                markSent()
                sent = true
                return server.request(method, params)
              }
              return policyFence ? policyFence.run(method, params, write) : write(() => {})
            }
            return contextCapture ? contextCapture.dispatch(method, selected, send) : send(selected)
          }
          try {
            const result = input.sourceFence ? await input.sourceFence(method, selected, run) : await run(() => {})
            managedRoutes.bindCreatedThread(preparedManaged, result)
            return result
          } catch (error) {
            if (!sent) managedRoutes.releasePendingStart(preparedManaged)
            throw error
          }
        }
        return input.nativeRequest ? input.nativeRequest(method, params, dispatch) : dispatch(params)
      },
      catalog: async () => (await models('list', {})).providers ?? [],
    }
    const listBaseProviders = async (): Promise<readonly NativeModelProviderCatalogEntry[]> => {
      const rows: Record<string, unknown>[] = []
      let cursor: string | undefined
      const cursors = new Set<string>()
      let pages = 0
      do {
        if (++pages > 8) throw new Error('MODEL_CATALOG_PAGINATION_LIMIT')
        const page = await server.request<{ data: Record<string, unknown>[]; nextCursor?: string | null }>(
          'model/list',
          { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) },
        )
        if (!Array.isArray(page.data)) throw new Error('MODEL_CATALOG_UNAVAILABLE')
        rows.push(...page.data)
        cursor = page.nextCursor ?? undefined
        if (cursor && cursors.has(cursor)) throw new Error('MODEL_CATALOG_UNAVAILABLE')
        if (cursor) cursors.add(cursor)
      } while (cursor)
      const visible = rows.filter(row =>
        row.hidden === false && typeof row.id === 'string'
        && typeof row.model === 'string' && row.model.length > 0
      )
      if (
        new Set(visible.map(row => row.model)).size !== visible.length
        || new Set(visible.map(row => row.id)).size !== visible.length
      ) throw new Error('MODEL_CATALOG_AMBIGUOUS')
      const catalog = visible.map(row => {
        const efforts = Array.isArray(row.supportedReasoningEfforts)
          ? row.supportedReasoningEfforts.map(item =>
            item && typeof item === 'object'
              ? (item as Record<string, unknown>).reasoningEffort
              : undefined
          )
          : []
        const reasoningCapabilities = parseModelReasoningCapabilities({
          efforts,
          ...(typeof row.defaultReasoningEffort === 'string'
            ? { defaultEffort: row.defaultReasoningEffort }
            : {}),
        })
        return {
          id: row.model as string,
          label: typeof row.displayName === 'string' ? row.displayName : row.model as string,
          aliases: [] as string[],
          supportsFastMode: nativeModelHasFast(row),
          ...(reasoningCapabilities ? { reasoningCapabilities } : {}),
        }
      })
      const defaults = visible.filter(row => row.isDefault === true)
      const configuredProviders = headlessConfiguredProviders(
        input.environment ?? process.env,
        catalog,
        input.declaredProviders,
        defaults.length === 1 ? defaults[0]!.model as string : undefined,
        input.forceNativeOpenAiForRecovery === true && await input.nativeRecoveryReady?.() === true,
      )
      return configuredProviders ?? [{
        providerId: 'openai',
        pluginId: 'codex',
        models: catalog,
        ...(defaults.length === 1 ? { defaultModelId: defaults[0]!.model as string } : {}),
      }]
    }
    const models = async (operation: string, value: unknown, beforeEffect?: () => Promise<boolean>) => {
      const rawBaseProviders = await listBaseProviders()
      const rawBaseIds = new Set(rawBaseProviders.map(provider => provider.providerId))
      const includeManaged = !input.staticCatalog && !input.modelCatalogPath
      if (operation === 'list') {
        const projectedBase = projectProviderCatalogEntries(rawBaseProviders, await readPreferences())
        const providers = includeManaged
          ? [...projectedBase, ...await managedRoutes.listProviders(rawBaseIds)]
          : projectedBase
        return { providers }
      }
      const providers = includeManaged
        ? [...rawBaseProviders, ...await managedRoutes.listProviders(rawBaseIds)]
        : rawBaseProviders
      const selection = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {}
      if (
        operation !== 'select'
        || typeof selection.threadId !== 'string' || typeof selection.model !== 'string'
        || typeof selection.providerId !== 'string'
        || !providers.some(provider =>
          provider.providerId === selection.providerId && provider.models.some(model => model.id === selection.model)
        )
      ) {
        return { status: 'rejected', reason: 'selection-outside-catalog' }
      }
      let observed = await channelNativeIdle(authority, selection.threadId)
      if (!observed) return { status: 'rejected', reason: 'thread-not-idle' }
      if (beforeEffect && !await beforeEffect()) return { status: 'rejected', reason: 'selection-changed' }
      observed = await channelNativeIdle(authority, selection.threadId)
      if (!observed) return { status: 'rejected', reason: 'thread-not-idle' }
      const status = (observed.status as { type?: string } | undefined)?.type
      if (status !== 'notLoaded' && observed.modelProvider !== selection.providerId) {
        return { status: 'rejected', reason: 'provider-switch-unavailable' }
      }
      try {
        if (status !== 'notLoaded') {
          const revision = settingsObserver.revision(selection.threadId)
          await authority.nativeRequest('thread/settings/update', {
            threadId: selection.threadId,
            model: selection.model,
          })
          const settings = await settingsObserver.wait(selection.threadId, revision)
          if (status === 'idle' && settings) {
            return settings.model === selection.model && settings.modelProvider === selection.providerId
              ? { status: 'selected' }
              : { status: 'reconciliation-required', reason: 'native-selection-unconfirmed' }
          }
        }
        let resumed: { thread?: { id?: string }; model?: string; modelProvider?: string }
        try {
          resumed = await authority.nativeRequest('thread/resume', {
            threadId: selection.threadId,
            excludeTurns: true,
            modelProvider: selection.providerId,
            model: selection.model,
          }) as typeof resumed
        } catch (error) {
          if (status === 'notLoaded' && providerSwitchRefused(error, observed.modelProvider, selection.providerId)) {
            return { status: 'rejected', reason: 'provider-switch-unavailable' }
          }
          throw error
        }
        if (
          resumed.thread?.id !== selection.threadId || resumed.model !== selection.model
          || resumed.modelProvider !== selection.providerId
        ) {
          return { status: 'reconciliation-required', reason: 'native-selection-unconfirmed' }
        }
        return { status: 'selected' }
      } catch {
        return { status: 'reconciliation-required', reason: 'native-selection-unavailable' }
      }
    }
    const handler = createCodexBridgeHandler(authority, input.home)
    let closed: Promise<void> | undefined
    return {
      executionChoices: (cwd: string) => readNativeExecutionChoices(server, cwd),
      sessionActions: server.sessionActions ?? [],
      exactArchiveLookup: server.exactArchiveLookup === true,
      ...(catalogReceipt ? { catalogReceipt } : {}),
      ...(server.disconnected ? { disconnected: server.disconnected } : {}),
      ...(server.subscribeNotifications ? { subscribeNotifications: server.subscribeNotifications.bind(server) } : {}),
      nativeRequest: authority.nativeRequest,
      readRecoveryAccount: () => server.request('account/read', { refreshToken: false }),
      async nativeOwnerIdentity() {
        try {
          const first = nativeOwnerIdentity(
            await server.request('accountSession/list', { refreshWorkspaceMetadata: false }),
          )
          const second = nativeOwnerIdentity(
            await server.request('accountSession/list', { refreshWorkspaceMetadata: false }),
          )
          return first && first === second ? first : undefined
        } catch {
          return undefined
        }
      },
      models,
      async listPlatformModels(includeSpeed = false) {
        const rawBaseProviders = await listBaseProviders()
        const preferences = await readPreferences()
        const projectedBase = projectProviderCatalogEntries(rawBaseProviders, preferences)
        const base = {
          providers: includeSpeed
            ? await platformNativeSpeedCatalog(projectedBase, server)
            : projectedBase,
        }
        if (input.staticCatalog || input.modelCatalogPath) return base
        let merged = [...base.providers]
        if (input.nativePlatformCatalog) {
          try {
            const result = await server.request<
              { config?: { model_providers?: Parameters<NativePlatformCatalog>[0] } }
            >(
              'config/read',
              { includeLayers: false, cwd: input.codexHome },
            )
            if (result.config?.model_providers) {
              const configured = projectProviderCatalogEntries(
                await input.nativePlatformCatalog(
                  result.config.model_providers,
                  input.environment ?? process.env,
                ),
                preferences,
              )
              nativeConfigProviderIds.clear()
              for (const provider of configured) nativeConfigProviderIds.add(provider.providerId)
              const existing = new Set(merged.map(provider => provider.providerId))
              merged = [...merged, ...configured.filter(provider => !existing.has(provider.providerId))]
            }
          } catch {
            // Preserve base catalog when config/read is unavailable.
          }
        }
        const existingAfterNative = new Set([
          ...rawBaseProviders.map(provider => provider.providerId),
          ...merged.map(provider => provider.providerId),
        ])
        const managedProviders = await managedRoutes.listProviders(existingAfterNative)
        return {
          providers: [...merged, ...managedProviders],
        }
      },
      prepareChannelSession: (
        request: ChannelPreparedCodexRequest,
        allowed: () => Promise<boolean>,
        current: () => boolean,
      ) => prepareChannelCodexSession({ authority, request, allowed, current, keyAvailable: async () => true }),
      call: (app: string, operation: unknown, args: unknown) => {
        if (app !== 'codex') throw new Error('Unsupported backend')
        return handler(operation, args)
      },
      close: () =>
        closed ??= closeServer(
          server,
          unsubscribeRequests,
          unsubscribeNotifications,
          () => settingsObserver.close(),
          () => managedRoutes.close(),
        ),
    }
  } catch (error) {
    await server.close().catch(() => undefined)
    throw error
  }
}

async function closeServer(server: CodexAppServerRpc, ...unsubscribe: (((() => void) | undefined))[]) {
  try {
    for (const dispose of unsubscribe) dispose?.()
  } finally {
    await server.close()
  }
}
