import type { NativeUnmarkedProviderGuard } from './native-remote-provider-source.js'
import type { NativeExistingThreadSwitch, NativeSubmissionController } from './native-submission-controller.js'
import type { NativeAgentTaskRouting } from './native-agent-task-routing.js'
import type { ProfileLogicalConversationOwner } from './profile-logical-conversation-owner.js'
import type { DesktopLogicalTurnAuthority } from './desktop-logical-turn-authority.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { NativeManagedModelListRequest } from './native-managed-model-list.js'
import type { ChannelLogicalHandoffPermits } from './channel-logical-handoff-permits.js'
import type { ConfiguredProviderPreparation } from './native-configured-recovery.js'
import type { NativeBridgeMethod } from './native-bridge-methods.js'
import type { NativeQueueControl } from './native-queue-control.js'

// Requests stay small; authenticated native responses may contain history.
export interface NativeSubmissionControlServer {
  readonly socketPath: string
  readonly nonce: string
  readonly existingThread: NativeExistingThreadSwitch
  switchAgentThread(
    input: Readonly<{
      threadId: string
      providerId: string
      model: string
      configOverrides: Readonly<Record<string, unknown>>
    }>,
  ): Promise<void>
  isThreadIdle(threadId: string): Promise<boolean>
  remoteThreadRoute(threadId: string, providerId: string): Promise<boolean>
  acquireLogicalFence(threadId: string): Promise<string | undefined>
  releaseLogicalFence(threadId: string, lease: string): Promise<boolean>
  restoreLogicalFences(revision: number, sources: readonly string[]): Promise<boolean>
  bindLogicalFenceOwner(owner: ProfileLogicalConversationOwner): void
  bindLogicalHandoffPermits(permits: ChannelLogicalHandoffPermits): void
  logicalHandoffReady(): boolean
  createFencedLogicalDestination(
    method: 'thread/start' | 'thread/fork',
    params: Readonly<Record<string, unknown>>,
    sourceThreadId: string,
    logicalFenceLease: string,
    configuredProviderOverrides?: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<{ result: unknown; destinationLease: string }>>
  /** One allowlisted method on the desktop's own app-server; see `native-app-server-protocol.mjs`. */
  nativeRequest(
    method: NativeBridgeMethod,
    params: Readonly<Record<string, unknown>>,
    configuredProviderOverrides?: Readonly<Record<string, unknown>>,
    logicalFenceLease?: string,
  ): Promise<unknown>
  /** Agent-delegated calls carry no native composer grant. Turn writes use the current provider policy. */
  readonly delegatedSessionRequest: NativeSubmissionControlServer['nativeRequest']
  /** An opaque digest only; native account records do not cross this bridge. */
  nativeOwnerIdentity(): Promise<string | undefined>
  /** Sanitized routing and identity digests only; no native credentials or profile details. */
  nativeRecoveryAccount(): Promise<unknown>
  bindSourceConfigurationReader(
    read: (
      threadId: string,
    ) => Promise<import('./native-source-configuration.js').NativeSourceConfiguration | undefined>,
  ): void
  bindConfiguredProvider(prepare: ConfiguredProviderPreparation): void
  bindManagedModelList(read: (input: NativeManagedModelListRequest) => Promise<unknown | undefined>): void
  inspectMessageRoute(
    scope: import('./attached-codex-messages.js').NativeMessageScope,
  ): Promise<import('./native-message-discovery.js').NativeDeliveryRoute>
  bindDelegatedScope(
    check: (
      input: { threadId: string; providerId: string; model?: string; source: string; turn: string },
    ) => Promise<string | undefined>,
  ): void
  bindDirectSteerScope(
    check: (
      input: { threadId: string; providerId: string; model?: string; turn: string },
    ) => Promise<string | undefined>,
  ): void
  bindDirectStartScope(
    check: (
      input: { threadId: string; providerId: string; model?: string; turn: string; source?: string },
    ) => Promise<string | undefined>,
  ): void
  bindDirectTargetScope?(check: (input: { threadId: string; turn: string; source?: string }) => Promise<boolean>): void
  bindUnmarkedProviderGuard(guard: NativeUnmarkedProviderGuard): void
  bindUnmarkedImageGuard(
    guard: (input: { threadId?: string; providerId?: string; model?: string }) => Promise<boolean>,
  ): void
  bindController(controller: NativeSubmissionController): void
  bindQueueAuthority: NativeQueueControl['bind']
  bindTaskRouting(routing: NativeAgentTaskRouting): void
  bindChatExecution(preferences: ChatExecutionPreferences): void
  bindRemoteChatExecution(call: (value: Record<string, unknown>) => Promise<unknown>): void
  bindLogicalHistory(handler: (params: unknown) => Promise<unknown>): void
  bindLogicalTurns(authority: DesktopLogicalTurnAuthority): void
  subscribeNativeApprovals(listener: (event: Record<string, unknown>) => void): () => void
  subscribeSessionEvents(listener: (event: Record<string, unknown>) => void): () => void
  respondSessionRequest(input: Record<string, unknown>): Promise<unknown>
  subscribeContinuationEvents(listener: (method: string, params: unknown) => void): () => void
  respondNativeApproval(input: Record<string, unknown>): Promise<unknown>
  invokeCodexTool(
    input: {
      tool: string
      sourceThreadId: string
      sourceTurnId?: string | undefined
      arguments: Record<string, unknown>
    },
  ): Promise<unknown>
  invokeTask(
    input: { callId: string; sourceThreadId: string; sourceTurnId: string; arguments: Record<string, unknown> },
  ): Promise<unknown>
  close(): Promise<void>
}
