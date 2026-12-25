import { loadHomeConfig } from '../config/home-config.js'
import { dispatchUnifiedSession } from './unified-session-dispatch.js'
import { SessionAcpOperations } from './session-acp-operations.js'
import { SessionOperationLedger } from './session-operation-ledger.js'
import { sessionOperationStorage } from './session-operation-store.js'
import { SessionNativeOperations } from './session-native-operations.js'
import { ChannelAgentCodexSessions } from './channel-agent-codex-sessions.js'
import { ChannelAgentCodexStore } from './channel-agent-codex-store.js'
import path from 'node:path'
import type { ChannelConversationTools } from './channel-conversation-tools.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'

/** Channel-scoped agent sessions share the existing headless Host authorities. */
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
  const nativeSuite = new SessionNativeOperations(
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
    sessionOperationStorage(operationScope, 'channel-native'),
  )
  const nativeSessions = () =>
    codexSessions ??= store().then(value =>
      new ChannelAgentCodexSessions({
        store: value,
        suite: nativeSuite,
        configuration: input.configuration,
        execution: input.execution,
        catalog: input.catalog,
      })
    ).catch(error => {
      codexSessions = undefined
      throw error
    })
  const sessions = async () => {
    if (closing || input.closed() || !input.native() || !input.tools()) return undefined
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
    const argumentsObject = value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {}
    const admission = await input.tools()?.executionGuard('session-turn-control', argumentsObject, metadata)
    if (
      !admission || typeof admission !== 'object'
      || (admission as Record<string, unknown>).code !== 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE'
    ) {
      return admission ?? { status: 'rejected', reason: 'channel-session-source-required' }
    }
    return await dispatchUnifiedSession(
      {
        externalSessionOnce: ledger,
        externalSessionTools: sessions,
        channelCodexSessionTools: nativeSessions,
        channel,
        sessionTurnGuard: async (args, meta) =>
          await input.tools()?.executionGuard('session-turn-control', args, meta)
            ?? { status: 'unavailable', reason: 'channel-guard-unavailable' },
      },
      operation.slice('unified-session:'.length),
      value,
      metadata,
      undefined,
      async () => ({ status: 'unavailable' }),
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
