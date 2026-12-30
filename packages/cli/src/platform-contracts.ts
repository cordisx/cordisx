import type { CordisXCreationSettings } from './platform-creation-settings.js'
export type {
  CordisXCreationSettings,
  CordisXCreationSettingsV1,
  PlatformCreationSettingsV2,
  PlatformFastModeChangeV1,
} from './platform-creation-settings.js'
import type { CordisXPlatformConversationContinuationV1 } from './platform-continuation.js'
export type {
  CordisXContinuationHistoryCategoryV1,
  CordisXPlatformContinuationDestinationInfoV1,
  CordisXPlatformContinuationDisclosureV1,
  CordisXPlatformContinuationEventsV1,
  CordisXPlatformContinuationModelRefV1,
  CordisXPlatformContinuationModeV1,
  CordisXPlatformContinuationOmissionV1,
  CordisXPlatformContinuationPreviewRequestV1,
  CordisXPlatformContinuationReconcileInputV1,
  CordisXPlatformContinuationRequestV1,
  CordisXPlatformContinuationResultV1,
  CordisXPlatformContinuationSessionRefV1,
  CordisXPlatformConversationContinuationV1,
} from './platform-continuation.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CordisXLocalizedText } from './contracts-extension-navigation.js'

export const CORDISX_PLUGIN_MANIFEST_SCHEMA_V1 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v1.schema.json'
export const CORDISX_PERMISSION_POLICY_SCHEMA_V1 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-policy.v1.schema.json'
export const CORDISX_PERMISSION_AUTHORIZATION_PLAN_SCHEMA_V1 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-plan.v1.schema.json'
export const CORDISX_PERMISSION_AUTHORIZATION_DECISION_SCHEMA_V1 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v1.schema.json'

export const CORDISX_PLATFORM_CAPABILITIES = [
  'models.read',
  'tasks.catalog.read',
  'tasks.content.read',
  'tasks.create',
  'tasks.control',
  'turns.submit',
  'turns.control',
  'turns.introduce',
  'approvals.decide',
  'agent.events.read',
  'agent.history.read',
  'agent.messages.append',
  'agent.steps.reject',
  'agent.messages.transform',
  'agent.prompt.section',
  'agent.prompt.context',
] as const

export type CordisXPlatformCapability = typeof CORDISX_PLATFORM_CAPABILITIES[number]
export type CordisXPermissionPolicy = 'ask' | 'deny' | 'allow'
export type CordisXPermissionDecision = CordisXPermissionPolicy | 'allow-once'

/** Host-bound identity. Plugin calls never supply or override this value. */
export interface CordisXPluginIdentity {
  readonly source: string
  readonly id: string
}

/** Maximum authority requested by one manifest declaration. */
export interface CordisXCapabilityScope {
  readonly providers?: readonly string[]
  readonly cwdRoots?: readonly string[]
  readonly sessions?: readonly CordisXPlatformSessionRef[]
  readonly sessionIds?: readonly string[]
}

export interface CordisXCapabilityDeclaration {
  readonly name: CordisXPlatformCapability
  readonly required: boolean
  readonly reason: CordisXLocalizedText
  readonly scope: CordisXCapabilityScope
}

export interface CordisXPermissionIdentityV1 {
  readonly source: string
  readonly pluginId: string
}

export interface CordisXPermissionAuthorizationKeyV1 {
  readonly profileId: string
  readonly identity: CordisXPermissionIdentityV1
  readonly capability: CordisXPlatformCapability
  readonly scope: CordisXCapabilityScope
}

/** Launcher-owned durable policy. `allow-once` is intentionally absent. */
export interface CordisXPermissionPolicyRecordV1 {
  readonly $schema: typeof CORDISX_PERMISSION_POLICY_SCHEMA_V1
  readonly schemaVersion: 1
  readonly key: CordisXPermissionAuthorizationKeyV1
  readonly policy: CordisXPermissionPolicy
}

export interface CordisXPermissionAuthorizationItemV1 {
  readonly capability: CordisXPlatformCapability
  readonly required: boolean
  readonly reason: CordisXLocalizedText
  readonly scope: CordisXCapabilityScope
  readonly policy: CordisXPermissionPolicy
  readonly decisionRequired: boolean
}

export interface CordisXPermissionAuthorizationPlanV1 {
  readonly $schema: typeof CORDISX_PERMISSION_AUTHORIZATION_PLAN_SCHEMA_V1
  readonly schemaVersion: 1
  readonly planId: string
  readonly operation: 'install' | 'update' | 'enable'
  readonly profileId: string
  readonly identity: CordisXPermissionIdentityV1
  readonly defaultDecision: 'allow'
  readonly declarations: readonly CordisXPermissionAuthorizationItemV1[]
}

export interface CordisXPermissionAuthorizationDecisionItemV1 {
  readonly capability: CordisXPlatformCapability
  readonly scope: CordisXCapabilityScope
  readonly decision: CordisXPermissionDecision
}

export interface CordisXPermissionAuthorizationDecisionV1 {
  readonly $schema: typeof CORDISX_PERMISSION_AUTHORIZATION_DECISION_SCHEMA_V1
  readonly schemaVersion: 1
  readonly planId: string
  readonly operation: 'install' | 'update' | 'enable'
  readonly profileId: string
  readonly identity: CordisXPermissionIdentityV1
  readonly decisions: readonly CordisXPermissionAuthorizationDecisionItemV1[]
}

export interface CordisXPluginManifestV1 {
  readonly $schema: typeof CORDISX_PLUGIN_MANIFEST_SCHEMA_V1
  readonly schemaVersion: 1
  readonly id: string
  readonly name?: string
  readonly capabilities: readonly CordisXCapabilityDeclaration[]
}

export type CordisXPlatformDiagnosticCode =
  | 'permission-undeclared'
  | 'permission-denied'
  | 'permission-scope-denied'
  | 'invalid-request'
  | 'invalid-provider'
  | 'invalid-model'
  | 'task-not-found'
  | 'turn-not-found'
  | 'adapter-unavailable'
  | 'adapter-read-only'
  | 'current-connection-client-unavailable'
  | 'initial-turn-failed'
  | 'interrupted'
  | 'timeout'
  | 'adapter-failure'

export interface CordisXPlatformDiagnostic {
  readonly code: CordisXPlatformDiagnosticCode
  readonly message: string
  readonly retryable?: boolean
  readonly fileInput?: {
    readonly kind: 'image'
    readonly reason: 'unsupported' | 'capability-unconfirmed'
    readonly dispatch: 'not-dispatched'
  }
}

export type CordisXPlatformResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: CordisXPlatformDiagnostic }

export interface CordisXPlatformAdapterStatus {
  readonly hostId: string
  readonly hostName: string
  readonly mode: 'unavailable' | 'read-only' | 'read-write'
  readonly supportedCapabilities: readonly CordisXPlatformCapability[]
  readonly diagnostics: readonly CordisXPlatformDiagnostic[]
  readonly secondConnectionCreated: false
  readonly rawBridgeExposed: false
}

export interface CordisXPlatformModelRef {
  readonly providerId: string
  readonly modelId: string
}

export interface CordisXPlatformSessionRef {
  readonly providerId: string
  readonly remoteSessionId: string
}

export interface CordisXModelDescriptor {
  readonly contract: 'cordisx.platform-model/v1'
  readonly schemaVersion: 1
  readonly ref: CordisXPlatformModelRef
  readonly hostId: string
  readonly accountId?: string
  readonly label: string
  readonly isDefault?: boolean
  readonly features?: readonly string[]
}

export interface CordisXModelPage {
  readonly contract: 'cordisx.platform-model-page/v1'
  readonly schemaVersion: 1
  readonly providerIds: readonly string[]
  readonly models: readonly CordisXModelDescriptor[]
}

/** Explicit runtime and service metadata for a Host-issued model reference. */
export interface CordisXRuntimeModelTarget {
  readonly workspace?: { readonly kind: 'ssh'; readonly cwd: string }
  readonly runtimeId: string
  readonly runtimeLabel: string
  readonly serviceId: string
  readonly serviceLabel: string
  readonly canonicalServiceId?: string
  readonly nodeId?: string
  readonly model: CordisXModelDescriptor
}

export type { RuntimeDefaultExecutionPolicy } from './providers/runtime-default-execution-policy-contract.js'

export interface CordisXRuntimeModelCatalog {
  readonly contract: 'cordisx.platform-runtime-catalog/v1'
  readonly schemaVersion: 1
  readonly targets: readonly CordisXRuntimeModelTarget[]
  /** Host-read runtime configured default execution policies (e.g. from config.toml / settings.json). */
  readonly runtimeDefaultPolicies?: Readonly<
    Record<string, import('./providers/runtime-default-execution-policy-contract.js').RuntimeDefaultExecutionPolicy>
  >
}

export type CordisXSessionState = 'active' | 'archived' | 'deleted' | 'unknown'

export type CordisXLocalRuntimeId = 'codex' | 'agy' | 'claude-code' | 'aiden' | 'dsh' | 'codex-ssh'

export interface CordisXNativeGroupSummary {
  readonly id: string
  readonly name: string
  readonly runtime: string
  readonly position?: number
  readonly sessionCount?: number
}

export interface CordisXNativeProjectSummary {
  readonly id: string
  readonly name: string
  readonly rootPath?: string
  readonly pinned?: boolean
  readonly position?: number
  readonly sessionCount?: number
  readonly totalSessionCount?: number
}

export type CordisXChannelTaskStatus =
  | 'creating'
  | 'running'
  | 'awaiting-approval'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface CordisXChannelTaskProjection {
  readonly role: 'coordinator' | 'task'
  readonly taskId?: string
  readonly parentSessionRef?: CordisXPlatformSessionRef
  readonly channelLabel?: string
  readonly triggeredByName?: string
  readonly triggeredByRole?: string
  readonly status?: CordisXChannelTaskStatus
  readonly replyToMessageId?: string
  readonly activeChildCount?: number
}

export type CordisXSessionRunState = 'idle' | 'running' | 'awaiting-approval' | 'interrupted' | 'error'

export interface CordisXSessionSummary {
  /** Journal-owner continuation edges for this session, when present and authorized. */
  readonly continuationEvents?: import('./platform-continuation.js').CordisXPlatformContinuationEventsV1
  /** Optional Host projection for Channel Coordinator and spawned independent Channel Task sessions. */
  readonly channelTask?: CordisXChannelTaskProjection
  /** Current runtime-projected setting, when known for this model and session. */
  readonly reasoningEffort?: string
  readonly fastMode?: boolean
  /** Optional Host SDK projection. Absence means action support was not established. */
  readonly supportedControlActions?: readonly import('./platform-session-actions.js').PlatformSessionAction[]
  readonly contract: 'cordisx.platform-session/v1'
  readonly schemaVersion: 1
  readonly ref: CordisXPlatformSessionRef
  readonly hostId: string
  /** Runtime identity remains available even when its model service is offline or removed. */
  readonly runtime?: string
  readonly runtimeId?: string
  readonly runtimeLabel?: string
  readonly accountId?: string
  readonly model: CordisXPlatformModelRef
  readonly cwd: string
  readonly title?: string
  readonly preview?: string
  readonly state: CordisXSessionState
  /** Live execution state detected without connecting/resuming the session when known. */
  readonly runState?: CordisXSessionRunState
  readonly activeTurn?: boolean
  readonly lastTurnState?: CordisXTurnProjection['state']
  readonly pendingApproval?: boolean
  readonly pinned?: boolean
  readonly pinnedOrder?: number
  readonly archived?: boolean
  readonly projectId?: string
  readonly projectName?: string
  readonly groupId?: string
  readonly groupName?: string
  readonly groupOrder?: number
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface CordisXTokenUsage {
  /** Total input tokens for this turn (normalized across providers to include cachedInputTokens + cacheCreationTokens). */
  readonly inputTokens?: number
  /** Total output tokens for this turn (normalized across providers to include reasoningTokens when present). */
  readonly outputTokens?: number
  /** Cache-read subset of inputTokens (0 <= cachedInputTokens <= inputTokens). */
  readonly cachedInputTokens?: number
  /** Cache-write/creation subset of inputTokens. */
  readonly cacheCreationTokens?: number
  /** Reasoning/thinking subset of outputTokens. */
  readonly reasoningTokens?: number
  /** Total tokens (inputTokens + outputTokens, or provider-reported total). */
  readonly totalTokens?: number
  /** Model context window size in tokens when reported by the runtime. */
  readonly contextWindow?: number
}

export type CordisXMessageAttestationStatus =
  | 'verified'
  | 'legacy-unsigned'
  | 'tampered'
  | 'unverified'
  | 'spoofed'

export interface CordisXMessageAttestationProjection {
  readonly status: CordisXMessageAttestationStatus
  readonly verified: boolean
  readonly keyId?: string
  readonly issuedAt?: string
  readonly spoofDetected?: boolean
}

export interface CordisXTaskImageRolloutRef {
  readonly sessionId: string
  readonly lineOffset: number
  readonly imageIndex: number
}

export interface CordisXTaskImagePreviewRef {
  readonly id: string
  readonly stagedId?: string
  readonly stagedProfileId?: string
  readonly rolloutImage?: CordisXTaskImageRolloutRef
  readonly dataUrl?: string
  readonly mediaType?: string
  readonly alt?: string
}

export interface CordisXTaskContentItem {
  readonly activity?: import('@cordisx/protocol/platform-history-activity/v1').PlatformHistoryActivityV1
  readonly attachmentSummary?: import('@cordisx/protocol/platform-history-activity/v1').PlatformImageAttachmentSummaryV1
  readonly imageAttachments?: readonly CordisXTaskImagePreviewRef[]
  readonly inputAssociation?: {
    readonly contract: 'cordisx.platform-history-input-association/v1'
    readonly schemaVersion: 1
    readonly inputId: string
  }
  /** Optional MCP Apps tool-call metadata when the host knows MCP server/tool details. */
  readonly mcpApp?: import('./platform-mcp-apps.js').CordisXMcpAppToolHint
  /** Optional server-verified cryptographic sender attestation status for user-message envelopes. */
  readonly senderAttestation?: CordisXMessageAttestationProjection
  readonly id: string
  readonly kind: 'user-message' | 'assistant-message' | 'reasoning' | 'tool' | 'unknown'
  readonly text?: string
  /** Optional ISO-8601 start timestamp for this item (e.g. tool call invocation or message creation). */
  readonly startedAt?: string
  /** Optional ISO-8601 completion timestamp for this item (e.g. tool call output arrival). */
  readonly completedAt?: string
  /** Optional measured duration in non-negative finite milliseconds. */
  readonly durationMs?: number
  /** Optional measured token usage for the LLM step associated with this item. */
  readonly usage?: {
    readonly inputTokens?: number
    readonly cachedInputTokens?: number
    readonly outputTokens?: number
    readonly totalTokens?: number
  }
}

export interface CordisXTurnProjection {
  readonly id: string
  readonly state: 'in-progress' | 'completed' | 'interrupted' | 'failed' | 'unknown'
  readonly items: readonly CordisXTaskContentItem[]
  /** Optional ISO-8601 start timestamp for this turn. */
  readonly startedAt?: string
  /** Optional ISO-8601 completion timestamp for this turn. */
  readonly completedAt?: string
  /** Optional measured turn duration in non-negative finite milliseconds. */
  readonly durationMs?: number
  /** Optional measured token usage aggregated for this turn. */
  readonly usage?: CordisXTokenUsage
}

export interface CordisXTimelineTurnIndexEntry {
  /** 1-based chronological turn index within the session. */
  readonly index: number
  /** Canonical turn ID matching `CordisXTurnProjection['id']` when known. */
  readonly turnId?: string
  /** Primary user message ID when known. */
  readonly messageId?: string
  /** Compact single-line sanitized preview of the turn prompt (<= 96 chars). */
  readonly preview: string
  /** Optional ISO-8601 timestamp for the turn start. */
  readonly timestamp?: string
  /** Optional opaque cursor pointing to the start of this turn for O(1) seek via `beforeCursor`. */
  readonly cursor?: string
  /** Optional latest observed active context input tokens for this turn. */
  readonly activeContextTokens?: number
  /** Optional observed model context window size for this turn. */
  readonly contextWindow?: number
  /** Optional marker indicating this turn experienced a context compaction event. */
  readonly isCompaction?: boolean
  /** Optional number of compaction events recorded in this turn. */
  readonly compactionCount?: number
}

export type CordisXContextSourceCategory =
  | 'base-instructions'
  | 'agents-md'
  | 'developer-instructions'
  | 'skills'
  | 'tools'
  | 'environment'
  | 'runtime-context'
  | 'compacted-history'

export interface CordisXContextSourceItem {
  readonly id: string
  readonly category: CordisXContextSourceCategory
  readonly label: string
  readonly detail?: string
  readonly byteSize: number
  readonly estTokens: number
  readonly count?: number
  readonly itemNames?: readonly string[]
  readonly content?: string
  readonly truncated?: boolean
}

export interface CordisXSessionTimelineIndex {
  readonly totalTurns: number
  readonly turns: readonly CordisXTimelineTurnIndexEntry[]
}

export interface CordisXSessionProjection extends CordisXSessionSummary {
  readonly executionPolicy?: import('@cordisx/protocol/platform-execution-policy/v1').PlatformExecutionPolicyV1
  readonly defaultExecutionPolicy?:
    import('./providers/runtime-default-execution-policy-contract.js').RuntimeDefaultExecutionPolicy
  readonly executionPolicyRecovery?:
    import('@cordisx/protocol/platform-execution-policy/v1').PlatformExecutionPolicyRecoveryV1
  readonly connectionState?: 'resume-required'
  readonly pendingQuestions?: readonly import('./platform-question.js').PendingQuestionV1[]
  readonly turns: readonly CordisXTurnProjection[]
  readonly hasOlderTurns?: boolean
  readonly nextBeforeCursor?: string
  readonly totalTurnCount?: number
  readonly historySource?: 'live' | 'raw-transcript'
  readonly timelineIndex?: CordisXSessionTimelineIndex
  readonly contextSources?: readonly CordisXContextSourceItem[]
}

export type CordisXPlatformInputReceiptV1 = import('@cordisx/protocol/platform-input-receipt/v1').PlatformInputReceiptV1

export interface CordisXTurnStart {
  readonly inputReceipt?: CordisXPlatformInputReceiptV1
  readonly session: CordisXPlatformSessionRef
  readonly turnId: string
}

export type CordisXSessionCreateOutcome =
  | {
    readonly status: 'created'
    readonly session: CordisXSessionSummary
    readonly settingsStatus?: 'applied' | 'unconfirmed'
    readonly initialTurn?: CordisXTurnStart
  }
  | {
    readonly status: 'created-initial-turn-failed'
    readonly session: CordisXSessionSummary
    readonly error: CordisXPlatformDiagnostic
  }

export interface CordisXModelsListInput {
  readonly providerIds?: readonly string[]
}

export interface CordisXTasksListInput {
  readonly providerIds?: readonly string[]
  readonly nodeIds?: readonly string[]
  readonly cwd?: string
  readonly searchTerm?: string
  readonly cursor?: string
  readonly limit?: number
  readonly includeArchived?: boolean
  readonly includePinned?: boolean
  readonly groupName?: string
  readonly projectName?: string
  readonly ungroupedOnly?: boolean
}

export interface CordisXSessionPage {
  readonly contract: 'cordisx.platform-session-page/v1'
  readonly schemaVersion: 1
  readonly query: Omit<CordisXTasksListInput, 'cursor'>
  readonly snapshotId: string
  readonly nextCursor?: string
  readonly totalCount?: number
  readonly ungroupedCount?: number
  readonly nativeGroups?: readonly CordisXNativeGroupSummary[]
  readonly nativeProjects?: readonly CordisXNativeProjectSummary[]
  readonly sessions: readonly CordisXSessionSummary[]
}

export interface CordisXTaskReadInput {
  readonly session: CordisXPlatformSessionRef
  readonly limit?: number
  readonly beforeCursor?: string
}

export interface CordisXTaskCreateInput {
  readonly model: CordisXPlatformModelRef
  /** Absolute workspace path, or omitted / empty string for no-workspace mode. */
  readonly cwd?: string
  readonly initialMessage?: string
  readonly stagedAttachments?: readonly import('./platform-attachments.js').CordisXStagedAttachment[]
  readonly fileReferences?: readonly import('./platform-attachments.js').CordisXFileReference[]
  readonly settings?: CordisXCreationSettings
}

export type CordisXTaskControlInput =
  | import('./platform-session-actions.js').RenameSessionV1
  | import('./platform-creation-settings.js').ConfigureIdleModelV1
  | import('./platform-creation-settings.js').PlatformFastModeChangeV1
  | { readonly action: 'continue'; readonly session: CordisXPlatformSessionRef }
  | { readonly action: 'fork'; readonly session: CordisXPlatformSessionRef }
  | { readonly action: 'archive'; readonly session: CordisXPlatformSessionRef }
  | { readonly action: 'restore'; readonly session: CordisXPlatformSessionRef }
  | { readonly action: 'delete'; readonly session: CordisXPlatformSessionRef }

export type CordisXTaskControlOutcome =
  | { readonly action: 'configure-model-v1'; readonly session: CordisXSessionSummary; readonly effort?: string }
  | {
    readonly action: 'continue' | 'fork' | 'archive' | 'restore' | 'rename-v1' | 'configure-fast-mode-v1'
    readonly session: CordisXSessionSummary
  }
  | { readonly action: 'delete'; readonly session: CordisXPlatformSessionRef; readonly deleted: true }

export interface CordisXTurnSubmitInput {
  readonly files?: import('@cordisx/protocol/platform-turn-files/v1').PlatformTurnFilesV1
  readonly stagedAttachments?: readonly import('./platform-attachments.js').CordisXStagedAttachment[]
  readonly fileReferences?: readonly import('./platform-attachments.js').CordisXFileReference[]
  readonly session: CordisXPlatformSessionRef
  readonly message: string
}

export type CordisXTurnControlInput =
  | import('./platform-question.js').AnswerQuestionV1
  | {
    readonly action: 'steer'
    readonly session: CordisXPlatformSessionRef
    readonly turnId?: string
    readonly message: string
    readonly files?: import('@cordisx/protocol/platform-turn-files/v1').PlatformTurnFilesV1
    readonly stagedAttachments?: readonly import('./platform-attachments.js').CordisXStagedAttachment[]
    readonly fileReferences?: readonly import('./platform-attachments.js').CordisXFileReference[]
  }
  | { readonly action: 'interrupt'; readonly session: CordisXPlatformSessionRef; readonly turnId?: string }

export interface CordisXTurnControlOutcome {
  readonly inputReceipt?: CordisXPlatformInputReceiptV1
  readonly action: 'steer' | 'interrupt' | 'answer-question-v1'
  readonly requestKey?: string
  readonly session: CordisXPlatformSessionRef
  readonly turnId?: string
}

export type {
  CordisXDraftFileMetadata,
  CordisXDraftFileResult,
  CordisXDraftFileScope,
  CordisXPlatformDraftFiles,
} from './platform-draft-files.js'

export type {
  CordisXMcpAppCallToolInput,
  CordisXMcpAppCallToolResult,
  CordisXMcpAppCsp,
  CordisXMcpAppResolveInput,
  CordisXMcpAppResolveResult,
  CordisXMcpAppServerSource,
  CordisXMcpAppToolCallResult,
  CordisXMcpAppToolHint,
  CordisXMcpAppToolSummary,
  CordisXMcpAppVisibility,
  CordisXPlatformMcpApps,
} from './platform-mcp-apps.js'

export {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TURN_FILES,
  ATTACHMENT_MAX_TURN_TOTAL_BYTES,
  CORDISX_PLATFORM_ATTACHMENTS_CONTRACT,
  CORDISX_PLATFORM_WORKSPACE_CONTRACT,
  FILE_REFERENCE_MAX_PER_TURN,
} from './platform-attachments.js'

export type {
  CordisXAttachmentRemoveResult,
  CordisXAttachmentUploadInput,
  CordisXAttachmentUploadResult,
  CordisXFileReference,
  CordisXPlatformAttachments,
  CordisXPlatformWorkspace,
  CordisXStagedAttachment,
  CordisXWorkspaceSearchEntriesInput,
  CordisXWorkspaceSearchEntriesResult,
} from './platform-attachments.js'

export {
  CORDISX_STREAM_AUTH_PREFIX,
  CORDISX_STREAM_PATHNAME,
  CORDISX_STREAM_SUBPROTOCOL,
} from './platform-task-stream.js'

export type {
  CordisXStreamClientMessage,
  CordisXStreamServerMessage,
  CordisXStreamSubscribeAuth,
  CordisXTaskStreamCatalogChangeReason,
  CordisXTaskStreamDeltaChannel,
  CordisXTaskStreamEvent,
  CordisXTaskStreamItemStatus,
  CordisXTaskStreamItemType,
  CordisXTaskStreamMessageRole,
  CordisXTaskStreamResyncReason,
  CordisXTaskStreamSessionStatus,
  CordisXTaskStreamSubscribeRequest,
  CordisXTaskStreamSubscribeResult,
  CordisXTaskStreamSubscription,
  CordisXTaskStreamTarget,
  CordisXTaskStreamTurnStatus,
} from './platform-task-stream.js'

export interface CordisXPlatform {
  /** Omitted by Hosts that do not provide owner-scoped durable draft files. */
  readonly draftFiles?: import('./platform-draft-files.js').CordisXPlatformDraftFiles | undefined
  /** Omitted by Hosts that do not provide local path-based binary attachment staging. */
  readonly attachments?: import('./platform-attachments.js').CordisXPlatformAttachments | undefined
  /** Omitted by Hosts that do not provide workspace file and directory search. */
  readonly workspace?: import('./platform-attachments.js').CordisXPlatformWorkspace | undefined
  /** Omitted by Hosts that do not provide SEP-1865 MCP Apps Host resolution/tool execution. */
  readonly mcpApps?: import('./platform-mcp-apps.js').CordisXPlatformMcpApps | undefined
  status(): CordisXPlatformAdapterStatus
  readonly models: {
    list(input?: CordisXModelsListInput): Promise<CordisXPlatformResult<CordisXModelPage>>
    /** Omitted by Hosts without explicit runtime/service identity. */
    listRuntimeTargets?(): Promise<CordisXPlatformResult<CordisXRuntimeModelCatalog>>
  }
  readonly tasks: {
    list(input?: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>>
    read(input: CordisXTaskReadInput): Promise<CordisXPlatformResult<CordisXSessionProjection>>
    /** Read only when the exact scope is already authorized, without prompting. */
    readIfAuthorized?(input: CordisXTaskReadInput): Promise<CordisXPlatformResult<CordisXSessionProjection>>
    create(input: CordisXTaskCreateInput): Promise<CordisXPlatformResult<CordisXSessionCreateOutcome>>
    control(input: CordisXTaskControlInput): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
    /** Omitted by Hosts that do not provide live WebSocket task event streaming. */
    subscribe?(
      request: import('./platform-task-stream.js').CordisXTaskStreamSubscribeRequest,
      listener: (event: import('./platform-task-stream.js').CordisXTaskStreamEvent) => void,
    ): Promise<import('./platform-task-stream.js').CordisXTaskStreamSubscribeResult>
    readonly continuation?: CordisXPlatformConversationContinuationV1
  }
  readonly turns: {
    submitWithFiles?(
      input: CordisXTurnSubmitInput & Required<Pick<CordisXTurnSubmitInput, 'files'>>,
    ): Promise<CordisXPlatformResult<CordisXTurnStart>>
    submit(input: Omit<CordisXTurnSubmitInput, 'files'>): Promise<CordisXPlatformResult<CordisXTurnStart>>
    steerWithFiles?(input: {
      readonly session: CordisXPlatformSessionRef
      readonly turnId: string
      readonly message: string
      readonly files: import('@cordisx/protocol/platform-turn-files/v1').PlatformTurnFilesV1
    }): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
    control(
      input: CordisXTurnControlInput & { readonly files?: never },
    ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Permission-brokered adapter-neutral host capabilities. */
    platform: CordisXPlatform
  }
}

// Keep Context in this module's public type graph so augmentation is emitted.
export type CordisXPlatformContext = Context
