import type { NormalizedNativeSubmissionAction } from './native-provider-submission-policy.js'
import type { CatalogManagementChannel } from '../model-catalog-management.js'
import type { ModelReasoningEffort } from '../model-reasoning-capabilities.js'
import type { LogicalChain } from './native-provider-confirmation-types.js'

export interface NativeSubmissionScope {
  readonly targetId: string
  readonly rendererGeneration: string
  readonly navigationGeneration: number
  readonly composerId?: string
  readonly threadId?: string
}

export interface NativeProviderSelection {
  readonly providerId: string
  readonly model: string
}

export interface NativeProviderContinuation {
  readonly sourceThreadId: string
  readonly threadId: string
}

export interface PendingNativeProviderSelection extends NativeProviderSelection {
  readonly generation: number
  readonly sendOnly?: boolean
  readonly blockedReason?: import('../launcher/native-thread-switch-error.js').NativeThreadSwitchReason
}

export interface NativeProviderSelectionProjection {
  readonly available: boolean
  readonly revision: number
  readonly effective?: NativeProviderSelection
  readonly pending?: PendingNativeProviderSelection
  readonly pendingProviderIntent?: Readonly<{ providerId: string; generation: number }>
  readonly nextSend?: NativeProviderSelection & { readonly reasoningEffort?: ModelReasoningEffort }
  readonly draftPreference?: Readonly<{
    readonly model?: string
    readonly reasoningEffort?: string
    readonly providerId: string
    readonly generation: number
  }>
}

export interface NativeProviderSelectionCommandChannel extends Partial<CatalogManagementChannel> {
  catalogRead?(): Promise<readonly import('./model-providers.js').NativeProviderProjection[]>
  catalogSubscribe?(listener: () => void): () => void
  catalogSnapshotRead?(): Promise<{
    epoch: string
    sequence: number
    providers: readonly import('./model-providers.js').NativeProviderProjection[]
  }>
  selectionRead(
    input: Readonly<{ scope: NativeSubmissionScope; effective?: NativeProviderSelection }>,
  ): Promise<NativeProviderSelectionProjection>
  selectionProviderIntent?(
    input: Readonly<{ scope: NativeSubmissionScope; providerId: string; expectedRevision: number }>,
  ): Promise<NativeProviderSelectionProjection>
  selectionCancelProviderIntent?(
    input: Readonly<{ scope: NativeSubmissionScope; expectedRevision: number }>,
  ): Promise<NativeProviderSelectionProjection>
  selectionSelect(
    input: Readonly<{
      scope: NativeSubmissionScope
      providerId: string
      model: string
      source?: 'user' | 'preference'
      mode?: 'stage-send'
      expectedRevision?: number
    }>,
  ): Promise<
    | Readonly<{
      status: 'accepted'
      revision: number
      effective: NativeProviderSelection
      pending?: PendingNativeProviderSelection
    }>
    | Readonly<
      NativeProviderSelectionProjection & {
        status: 'reject'
        reason: import('../launcher/native-thread-switch-error.js').NativeThreadSwitchReason
      }
    >
  >
  selectionDiscard(
    input: Readonly<{ scope: NativeSubmissionScope; expectedRevision: number }>,
  ): Promise<NativeProviderSelectionProjection>
  logicalPrevious?(input: Readonly<{ scope: NativeSubmissionScope }>): Promise<string | null>
  logicalNext?(input: Readonly<{ scope: NativeSubmissionScope }>): Promise<string | null>
  logicalSourceNavigation?(input: Readonly<{ scope: NativeSubmissionScope; sessionId: string }>): Promise<boolean>
  submissionPrepare(
    input: Readonly<{
      scope: NativeSubmissionScope
      action: NormalizedNativeSubmissionAction
      diagnosticRequestRef?: string
      queueTextDigest?: string
      queuePayloadDigest?: string
    }>,
  ): Promise<
    | Readonly<{ status: 'pass-through' }>
    | Readonly<{ status: 'allow-queue'; queueAdmission: string; kind: 'queue' | 'steer' }>
    | Readonly<{ status: 'allow-logical-turn'; operationToken: string }>
    | Readonly<
      {
        status: 'confirm-logical'
        confirmationId: string
        expectedSelectionRevision: number
        recommended: 'linked' | 'fork'
        forkAvailable: boolean
        linkedAvailable: boolean
        legacyFreshPreference?: boolean
        channelBound?: boolean
        channelChallenge?: string
        chain?: LogicalChain
      }
    >
    | Readonly<{ status: 'confirm'; confirmationId: string; expectedSelectionRevision: number }>
    | Readonly<{
      status: 'allow-original'
      operationToken: string
      projection?: NativeProviderSelectionProjection
      continuation?: NativeProviderContinuation
    }>
    | Readonly<{ status: 'reject'; reason: string; projection?: NativeProviderSelectionProjection }>
  >
  submissionConfirm(
    input: Readonly<{
      scope: NativeSubmissionScope
      confirmationId: string
      expectedSelectionRevision: number
    }>,
  ): Promise<
    | Readonly<{
      status: 'allow-original'
      operationToken: string
      projection: NativeProviderSelectionProjection
      continuation?: NativeProviderContinuation
    }>
    | Readonly<{ status: 'reject'; reason: string; projection?: NativeProviderSelectionProjection }>
  >
  submissionConfirmLogical?(
    input: Readonly<{
      scope: NativeSubmissionScope
      confirmationId: string
      expectedSelectionRevision: number
      mode: 'linked' | 'fork'
      historyConsent: 'on-demand' | 'inherit'
      remember?: 'conversation' | 'profile' | 'inherit'
      channelCode?: string
    }>,
  ): Promise<
    | Readonly<
      { status: 'allow-logical-continuation'; operationToken: string; continuation: NativeProviderContinuation }
    >
    | Readonly<{ status: 'reject'; reason: string; projection?: NativeProviderSelectionProjection }>
  >
  submissionCancel(input: Readonly<{ scope: NativeSubmissionScope; id: string }>): Promise<unknown>
  queueBind?(
    input: Readonly<{
      scope: NativeSubmissionScope
      admission: string
      threadId: string
      queueId: string
      payloadDigest: string
      textDigest: string
      contextDigest: string
      diagnosticRequestRef?: string
      diagnosticKind?: 'queue' | 'steer'
      previous?: { ticket: string; contextDigest: string }
    }>,
  ): Promise<string | undefined>
}

export interface NativeProviderSelectionOwner {
  readonly targetId: string
  readonly rendererGeneration: string
}

export interface MutableNativeSubmitAuthority {
  readonly restoredReasoningEffort?: ModelReasoningEffort
  readonly scope: NativeSubmissionScope
  readonly idle: boolean
  readonly effective?: NativeProviderSelection
  readonly reasoningEffort?: ModelReasoningEffort
  readonly serviceTier?: 'priority' | 'default' | undefined
  readonly nativeControlSignature?: string | undefined
  readonly unavailableReason?: 'config-read-timeout' | undefined
}

export type NativeSubmitHookResult =
  | Readonly<{ allow: false }>
  | Readonly<
    {
      allow: true
      operationToken?: string
      queueAdmission?: string
      queueKind?: 'queue' | 'steer'
      reasoningEffort?: ModelReasoningEffort
      serviceTier?: 'priority' | 'default'
      continuation?: NativeProviderContinuation
    }
  >
export type NativeSubmissionRejection =
  | import('./native-send-failure.js').NativeSendFailureCode
  | 'unsupported-submission-intent'
  | 'submission-rejected'
  | import('../launcher/native-thread-switch-error.js').NativeThreadSwitchReason
