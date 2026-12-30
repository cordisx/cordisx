import { loadHomeConfig } from '../config/home-config.js'
import { dispatchUnifiedSession } from './unified-session-dispatch.js'
import { SessionAcpOperations } from './session-acp-operations.js'
import { SessionOperationLedger } from './session-operation-ledger.js'
import { sessionOperationStorage } from './session-operation-store.js'
import { SessionNativeOperations } from './session-native-operations.js'
import { ChannelAgentCodexSessions } from './channel-agent-codex-sessions.js'
import { ChannelAgentCodexStore } from './channel-agent-codex-store.js'
import { createCodexChatSettings } from './codex-chat-settings.js'
import { createHeadlessCodexOperations } from './headless-codex-operations.js'
import { HeadlessSessionEvents } from './headless-session-events.js'
import { startNativeAgentModelsServer } from './native-agent-models.js'
import path from 'node:path'
import type { ChannelConversationTools } from './channel-conversation-tools.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'

/** Fail-closed guard shared by headless Codex settings and unified session MCP. */
export function headlessChannelGuard(tools: () => ChannelConversationTools | undefined) {
  return async (operation: string, args: Record<string, unknown>, metadata?: unknown) => {
    const active = tools()
    if (!active) {
      const hasChannelContext = !!metadata && typeof metadata === 'object'
        && (metadata as Record<string, unknown>)['cordisx/channelContext'] !== undefined
      return hasChannelContext ? { status: 'rejected', code: 'CHANNEL_CONTEXT_UNAVAILABLE' } : undefined
    }
    return await active.executionGuard(operation, args, metadata)
  }
}

/** Start the shared headless unified session MCP server and bind it lazily to `agentSessions`. */
export async function startHeadlessSessionMcp(
  getSessions: () => { call(operation: string, value: unknown, metadata?: unknown): Promise<unknown> } | undefined,
) {
  const server = await startNativeAgentModelsServer()
  server.bindHandler(async (operation, value, metadata) =>
    typeof operation === 'string' && operation.startsWith('unified-session:')
      ? await getSessions()?.call(operation, value, metadata)
        ?? { status: 'unavailable', reason: 'session-operations-unavailable' }
      : { status: 'unavailable', reason: 'session-operation-unsupported' }
  )
  return server
}

export function createHeadlessCodexExecutionSettings(
  execution: ChatExecutionPreferences | undefined,
  exists: (sessionId: string) => Promise<boolean>,
  tools: () => ChannelConversationTools | undefined,
) {
  if (!execution) return undefined
  return createCodexChatSettings({
    native: { executionPreferences: () => execution, exists },
    guard: headlessChannelGuard(tools),
  })
}

/** Create unified headless session MCP + Codex operations for either service branch. */
export function createHeadlessSessionAndCodex(input: {
  readonly appId: string
  readonly home: string
  readonly profile: string
  readonly configPath: string
  readonly environment: NodeJS.ProcessEnv
  readonly execution: ChatExecutionPreferences | undefined
  readonly configuration: CodexChatConfiguration
  readonly nativeRequest: import('./channel-native-sessions-input.js').ChannelNativeSessionsInput['nativeRequest']
  readonly events: import('./session-event-log.js').SessionEventLog
  readonly models: (operation: string, value: unknown, beforeEffect?: () => Promise<boolean>) => Promise<{
    readonly providers?: readonly import('./native-model-provider-catalog.js').NativeModelProviderCatalogEntry[]
  }>
  readonly exists?: (sessionId: string) => Promise<boolean>
  readonly projectsAvailable?: boolean
  readonly managed?: ((id: string) => boolean) | undefined
  readonly connect?: import('./channel-user-memory-model.js').ChannelMemoryModelConnection | undefined
  readonly preparing?: (metadata: unknown) => boolean
  readonly controlPlane?: () => import('../control-plane/service.js').ControlPlaneService | undefined
  native(): ChannelNativeSessions | undefined
  tools(): ChannelConversationTools | undefined
  closed(): boolean
}) {
  const codexNative = input.execution && input.exists
    ? { executionPreferences: () => input.execution, exists: input.exists }
    : undefined
  const codex = createHeadlessCodexOperations({
    configuration: (operation, value, metadata) => input.configuration.call(operation, value, metadata),
    ...(input.projectsAvailable === undefined ? {} : { projectsAvailable: input.projectsAvailable }),
    configPath: input.configPath,
    environment: input.environment,
    models: input.models,
    ...(codexNative ? { native: codexNative } : {}),
    channelTools: input.tools,
    ...(input.preparing ? { preparing: input.preparing } : {}),
    sessionTurnControl: true,
    closed: input.closed,
  })
  const sessions = input.execution
    ? headlessAgentSessions({
      appId: input.appId,
      home: input.home,
      profile: input.profile,
      configPath: input.configPath,
      environment: input.environment,
      execution: input.execution,
      configuration: input.configuration,
      nativeRequest: input.nativeRequest,
      events: input.events,
      catalog: async () => (await input.models('list', {})).providers ?? [],
      codexExecution: input.exists
        ? createHeadlessCodexExecutionSettings(input.execution, input.exists, input.tools)
        : undefined,
      codexConfiguration: (operation, value, metadata) => input.configuration.call(operation, value, metadata),
      selectProvider: selection => codex('select', selection),
      ...(input.managed ? { managed: input.managed } : {}),
      ...(input.connect ? { connect: input.connect } : {}),
      ...(input.controlPlane ? { controlPlane: input.controlPlane } : {}),
      native: input.native,
      tools: input.tools,
      closed: input.closed,
    })
    : undefined
  return { codex, sessions }
}

/** Shared lifecycle helper for headless `SessionEvents` + MCP binding. */
export async function createHeadlessSessionMcpHost(
  getSessions: () => { call(operation: string, value: unknown, metadata?: unknown): Promise<unknown> } | undefined,
  cleanup: (() => Promise<void>)[],
) {
  const sessionEvents = new HeadlessSessionEvents()
  cleanup.push(async () => sessionEvents.close())
  const sessionMcp = await startHeadlessSessionMcp(getSessions)
  cleanup.push(() => sessionMcp.close())
  return { sessionEvents, sessionMcp }
}

/** Headless unified session authority serving both ordinary local sessions and Channel-bound sessions. */
export function headlessAgentSessions(input: {
  readonly home: string
  readonly appId: string
  readonly profile: string
  readonly configPath: string
  readonly environment: NodeJS.ProcessEnv
  readonly execution: ChatExecutionPreferences
  readonly configuration: CodexChatConfiguration
  readonly nativeRequest: import('./channel-native-sessions-input.js').ChannelNativeSessionsInput['nativeRequest']
  readonly events: import('./session-event-log.js').SessionEventLog
  readonly catalog: () => Promise<
    readonly import('./native-model-provider-catalog.js').NativeModelProviderCatalogEntry[]
  >
  readonly managed?: ((id: string) => boolean) | undefined
  readonly connect?: import('./channel-user-memory-model.js').ChannelMemoryModelConnection | undefined
  readonly codexExecution?: import('./native-agent-models.js').NativeAgentModelsAuthority['execution']
  readonly codexConfiguration?: import('./native-agent-models.js').NativeAgentModelsAuthority['configuration']
  readonly selectProvider?: (input: Record<string, unknown>) => Promise<unknown>
  readonly controlPlane?: () => import('../control-plane/service.js').ControlPlaneService | undefined
  native(): ChannelNativeSessions | undefined
  tools(): ChannelConversationTools | undefined
  closed(): boolean
}) {
  const operationScope = { homeDir: input.home, profileId: input.profile, appId: input.appId }
  const ledger = new SessionOperationLedger(sessionOperationStorage(operationScope, 'external'))
  let pending: Promise<SessionAcpOperations> | undefined
  let codexStore: Promise<ChannelAgentCodexStore> | undefined
  let codexSessions: Promise<ChannelAgentCodexSessions> | undefined
  let closing = false
  const channel = async (operation: string, value: unknown, metadata?: unknown) =>
    await input.tools()?.call(operation, value, metadata) ?? { status: 'unavailable', code: 'CHANNEL_UNAVAILABLE' }
  const store = () =>
    codexStore ??= ChannelAgentCodexStore.open(
      path.join(input.home, 'apps', input.appId, 'profiles', input.profile, 'agent-codex'),
    ).catch(error => {
      codexStore = undefined
      throw error
    })
  const createNativeSuite = (namespace: string) =>
    new SessionNativeOperations(
      { nativeRequest: (method, params) => input.nativeRequest(method, params) },
      {
        // Headless providers are projected into this owned app-server at startup.
        prepareThreadResume: async () => ({ kind: 'resume', resumeToken: 'headless', configOverrides: {} }),
        completeThreadResume: async () => true,
      },
      input.catalog,
      input.events,
      params => input.configuration.prepare('thread/start', params),
      true,
      sessionOperationStorage(operationScope, namespace),
    )
  const localSuite = createNativeSuite('headless-local')
  const channelNativeSuite = createNativeSuite('channel-native')
  const nativeSessions = () =>
    codexSessions ??= store().then(value =>
      new ChannelAgentCodexSessions({
        store: value,
        suite: channelNativeSuite,
        configuration: input.configuration,
        execution: input.execution,
        catalog: input.catalog,
      })
    ).catch(error => {
      codexSessions = undefined
      throw error
    })
  const sessions = async () => {
    if (closing || input.closed() || !input.native()) return undefined
    if (!pending) {
      const created = SessionAcpOperations.open({
        home: input.home,
        profile: input.profile,
        configuration: input.configuration,
        execution: input.execution,
        catalog: runtime => input.native()!.modelOperation('list', { runtime }),
        sourceSelection: session => input.native()!.taskSelection(session),
        agentCall: call,
        external: {
          config: () => loadHomeConfig(input.configPath),
          env: { ...input.environment, CORDISX_HOME: input.home },
          ...(input.managed ? { managed: input.managed } : {}),
          ...(input.connect ? { connect: input.connect } : {}),
        },
      }).catch(error => {
        if (pending === created) pending = undefined
        throw error
      })
      pending = created
    }
    return await pending
  }
  const call = async (operation: string, value: unknown, metadata?: unknown): Promise<unknown> => {
    if (closing || input.closed()) return { status: 'unavailable', reason: 'session-operations-unavailable' }
    if (operation.startsWith('channel:')) return channel(operation.slice('channel:'.length), value, metadata)
    if (!operation.startsWith('unified-session:')) {
      return { status: 'unavailable', reason: 'session-operation-unsupported' }
    }
    const sessionTurnGuard = (args: Record<string, unknown>, meta?: unknown) =>
      headlessChannelGuard(input.tools)('session-turn-control', args, meta)
    return await dispatchUnifiedSession(
      {
        sessionTools: localSuite,
        externalSessionOnce: ledger,
        externalSessionTools: sessions,
        channelCodexSessionTools: nativeSessions,
        channel,
        sessionTurnGuard,
        ...(input.codexExecution ? { execution: input.codexExecution } : {}),
        ...(input.codexConfiguration ? { configuration: input.codexConfiguration } : {}),
        ...(input.controlPlane ? { controlPlane: input.controlPlane } : {}),
        homeDir: input.home,
      },
      operation.slice('unified-session:'.length),
      value,
      metadata,
      undefined,
      input.selectProvider ?? (async () => ({ status: 'unavailable' })),
    )
  }
  return {
    call,
    async isCodexSession(sessionId: string) {
      return !!await (await store()).session(sessionId)
    },
    async close() {
      closing = true
      await (await pending?.catch(() => undefined))?.close()
    },
  }
}
