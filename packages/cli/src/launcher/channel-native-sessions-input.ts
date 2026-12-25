import type { AgentBridge } from './agent-bridge.js'
import type { NativeBridgeMethod } from './native-submission-control-server.js'
import type { ChannelMemoryModelConnection } from './channel-user-memory-model.js'
import type { ChannelNativeCliContext } from './channel-cli-context.js'
import { type ChatExecutionSettings, mergeChatExecutionSettings } from '../chat-execution-settings.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'

export interface ChannelNativeSessionsInput {
  readonly bridge: () => AgentBridge | undefined
  readonly nativeRequest: (method: NativeBridgeMethod, params: Readonly<Record<string, unknown>>) => Promise<unknown>
  readonly cwd: string
  readonly codexHome?: string
  readonly external?: {
    readonly config: () => Promise<import('../config/home-config.js').HomeConfig>
    readonly env: NodeJS.ProcessEnv
    readonly agyAppDataDir?: string
    readonly managed?: (id: string) => boolean
    readonly connect?: ChannelMemoryModelConnection
    readonly channel?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
    readonly sessionTools?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
  }
  readonly nativeVersion?: string
  readonly logicalHandoffWriteGuardReady?: () => boolean
  readonly logicalMigrationLease?: (
    source: string,
  ) => ReturnType<typeof import('./channel-logical-native-lease.js').acquireChannelLogicalNativeLease>
  readonly logicalOwnerIdentity?: () => Promise<string | undefined>
  readonly providerId?: string
  readonly model?: string
  readonly fallbackProviderId?: string | undefined
  readonly fallbackModel?: string | undefined
  readonly crossProviderForkReady?: ((target: { providerId: string; model: string }) => Promise<boolean>) | undefined
  readonly confirmedResumeTarget?:
    | ((threadId: string) => Promise<{ providerId: string; model: string } | undefined>)
    | undefined
  readonly memoryConnect?: ChannelMemoryModelConnection | undefined
  readonly cli?: ChannelNativeCliContext
  readonly execution?: ChatExecutionPreferences
  readonly configuration?: import('./codex-chat-configuration.js').CodexChatConfiguration
  readonly contextObserver?: import('./native-context-observer.js').NativeContextObserver
  readonly confirmedWorkMode?: (threadId: string) => 'default' | 'plan' | undefined
  readonly models?: (operation: string, input: unknown, beforeEffect?: () => Promise<boolean>) => Promise<unknown>
  readonly sourceConfiguration?: (
    threadId: string,
  ) => Promise<import('./native-source-configuration.js').NativeSourceConfiguration | undefined>
  readonly name?: (event: import('@cordisx/channel-runtime').ChannelEventRef) => Promise<string | undefined>
  readonly sectionName?: () => string | undefined
  readonly report?: (code: string) => void
  readonly subscribeApprovals?: (listener: (event: Record<string, unknown>) => void) => () => void
  readonly subscribeContinuationEvents?: (listener: (method: string, params: unknown) => void) => () => void
  readonly respondApproval?: (input: Record<string, unknown>) => Promise<unknown>
  /** Called only after Channel has verified the actor, binding and exact approval. */
  readonly answerChannelApproval?: (input: Record<string, unknown>) => Promise<unknown>
  readonly onApprovalSource?: (
    reference: string,
    source: 'channel',
    decision: 'accept' | 'acceptForSession' | 'decline',
  ) => void
  readonly realtimeHub?: import('./session-realtime-hub.js').SessionRealtimeHub
}

/** Build start_session execution args and opt into fullAccessProject only when explicitly configured. */
export function channelAutoCreateExecutionArgs(
  defaults: ChatExecutionSettings | undefined,
  creationOverrides: ChatExecutionSettings | undefined,
  effort: ChatExecutionSettings['effort'] | undefined,
  projectId: string | undefined,
): { readonly execution?: ChatExecutionSettings; readonly fullAccessProject?: true } {
  const execution = mergeChatExecutionSettings(
    mergeChatExecutionSettings(defaults ?? {}, creationOverrides ?? {}),
    effort === undefined ? {} : { effort },
  )
  const fullAccess = Boolean(
    projectId && execution.execution === 'full-access'
      && (defaults?.execution === 'full-access' || creationOverrides?.execution === 'full-access'),
  )
  return {
    ...(Object.keys(execution).length ? { execution } : {}),
    ...(fullAccess ? { fullAccessProject: true } : {}),
  }
}

/** Grant AGY --dangerously-skip-permissions only when both runtime-managed and full-access/never are active. */
export function channelExternalAgySkipPermissions(
  store: import('./channel-conversation-store.js').ChannelConversationStore,
  execution: ChatExecutionPreferences | undefined,
): { readonly agySkipPermissions?: () => Promise<boolean> } {
  if (!execution) return {}
  return {
    agySkipPermissions: async () => {
      if (store.snapshot().taskConfig.externalRuntimePermissions !== 'runtime-managed') return false
      const settings = (await execution.defaults()).settings
      return settings.execution === 'full-access' && settings.approval === 'never'
    },
  }
}

/** Combined realtime and AGY permission hooks for Channel-owned external ACP sessions. */
export function channelExternalHooks(
  store: import('./channel-conversation-store.js').ChannelConversationStore,
  input: Pick<ChannelNativeSessionsInput, 'realtimeHub' | 'execution' | 'report'>,
  onObservedDispatch: (operationId: string, sessionId: string, turnId: string) => void,
) {
  return {
    ...channelExternalRealtimeHooks(store, input.realtimeHub, onObservedDispatch),
    ...channelExternalAgySkipPermissions(store, input.execution),
    ...(input.report ? { report: input.report } : {}),
  }
}

/** Forward Channel-owned external ACP session lifecycle events into the realtime hub. */
export function channelExternalRealtimeHooks(
  store: import('./channel-conversation-store.js').ChannelConversationStore,
  hub: import('./session-realtime-hub.js').SessionRealtimeHub | undefined,
  onObservedDispatch: (operationId: string, sessionId: string, turnId: string) => void,
) {
  const providerFor = (sessionId: string): string | undefined =>
    store.snapshot().externalSessions?.[sessionId]?.providerId
  return {
    onDispatch: (operationId: string, sessionId: string, turnId: string) => {
      onObservedDispatch(operationId, sessionId, turnId)
      const providerId = providerFor(sessionId)
      if (hub && providerId) hub.ingestTurnStatus(providerId, sessionId, turnId, 'running')
    },
    ...(hub
      ? {
        onUpdate: (sessionId: string, turnId: string, update: unknown) => {
          const providerId = providerFor(sessionId)
          if (providerId) hub.ingestAcpUpdate(providerId, sessionId, turnId, update)
        },
        onComplete: (sessionId: string, turnId: string, state: 'completed' | 'failed' | 'unknown') => {
          const providerId = providerFor(sessionId)
          if (providerId) {
            hub.ingestTurnStatus(
              providerId,
              sessionId,
              turnId,
              state === 'failed' ? 'failed' : state === 'unknown' ? 'interrupted' : 'completed',
            )
          }
        },
      }
      : {}),
  }
}
