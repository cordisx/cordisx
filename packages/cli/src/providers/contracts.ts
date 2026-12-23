import type {
  CordisXModelDescriptor,
  CordisXNativeGroupSummary,
  CordisXNativeProjectSummary,
  CordisXPlatformDiagnostic,
  CordisXPlatformModelRef,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTaskControlOutcome,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
} from '../contracts.js'

/** Launcher-owned definition. Credential values are read only by the provider process boundary. */
export interface CliProxyProviderConfig {
  readonly id: string
  readonly kind: 'cli-proxy-api'
  readonly displayName: string
  readonly baseUrl: string
  /** Opaque Host-owned credential reference. The value never crosses into renderer configuration. */
  readonly credentialRef?: string
  /** Legacy environment-name import retained only until a plugin-owned service config is saved. */
  readonly apiKeyEnv?: string
  readonly codexExecutable: string
  readonly codexHome: string
  readonly enabled: boolean
  readonly timeoutMs: number
  readonly modelMappings?: readonly {
    readonly sourceModelId: string
    readonly modelId: string
    readonly displayName?: string
    readonly enabled: boolean
    readonly isDefault: boolean
  }[]
}

/** Explicit opt-in provider backed by the user's locally authenticated Codex CLI. */
export interface LocalCodexProviderConfig {
  readonly id: string
  readonly kind: 'local-codex'
  readonly remoteWorkspace?: import('./ssh-workspace-config.js').SshWorkspace
  readonly displayName: string
  /** App-server provider id. This remains private to the Node adapter. */
  readonly sourceProviderId: string
  readonly codexExecutable: string
  readonly codexHome: string
  readonly enabled: boolean
  readonly timeoutMs: number
  readonly modelMappings?: CliProxyProviderConfig['modelMappings']
}

export interface LocalPlatformRuntimeConfig {
  readonly id: string
  readonly displayName: string
  readonly kind: 'local-acp'
  readonly enabled: true
  readonly stateDirectory: string
  /** Omitted only for the built-in AGY account. */
  readonly runtime?: 'dsh' | 'claude-code' | 'agy'
  readonly serviceId?: string
  readonly configPath?: string
}

export interface NativeCliRuntimeConfig {
  readonly id: string
  readonly displayName: string
  readonly kind: 'native-cli-acp'
  readonly enabled: true
  readonly stateDirectory: string
  readonly runtime: 'claude-code' | 'aiden'
  readonly serviceId: string
  readonly serviceLabel: string
}

export type AnyLocalRuntimeConfig = LocalPlatformRuntimeConfig | NativeCliRuntimeConfig

export type CodexProviderConfig =
  | CliProxyProviderConfig
  | LocalCodexProviderConfig
  | LocalPlatformRuntimeConfig
  | NativeCliRuntimeConfig

export type ProviderConnectionState = 'idle' | 'starting' | 'ready' | 'draining' | 'unavailable' | 'closed'

export interface ProviderConnectionStatus {
  readonly providerId: string
  readonly displayName: string
  readonly generation: string
  readonly state: ProviderConnectionState
  readonly diagnostic?: CordisXPlatformDiagnostic
  readonly external: boolean
  readonly nativeCurrentConnection: false
  readonly rawBridgeExposed: false
}

/** Adapter-local operations. A complete provider ref is checked before any remote id is used. */
export interface ProviderConnection {
  readonly providerId: string
  readonly generation: string
  status(): ProviderConnectionStatus
  readonly reviewedExecution?: import('../session-execution-review.js').SessionExecutionReviewer
  reviewMcpCatalog?(): Promise<
    CordisXPlatformResult<readonly import('../platform-creation-settings.js').HostMcpReviewEntry[]>
  >
  listModels(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>>
  listSessions(input: Omit<CordisXTasksListInput, 'providerIds'>): Promise<
    CordisXPlatformResult<{
      readonly sessions: readonly CordisXSessionSummary[]
      readonly nextCursor?: string
      readonly nativeGroups?: readonly CordisXNativeGroupSummary[]
      readonly nativeProjects?: readonly CordisXNativeProjectSummary[]
    }>
  >
  readSession(
    ref: CordisXPlatformSessionRef,
    options?: { readonly limit?: number; readonly beforeCursor?: string },
  ): Promise<CordisXPlatformResult<CordisXSessionProjection>>
  createSession(input: {
    readonly model: CordisXPlatformModelRef
    readonly cwd: string
    readonly settings?: import('../platform-creation-settings.js').CordisXCreationSettings
    /** Host-private projection; never accepted by ctx.platform. */
    readonly developerInstructions?: string
    readonly effort?: 'low' | 'medium' | 'high' | 'xhigh'
    /** Host-private policy; public Platform callers cannot set it. */
    readonly approvalPolicy?: 'never' | 'on-request' | 'untrusted'
    /** Host-private execution tier; public Platform callers cannot set it. */
    readonly executionTier?: 'read-only' | 'workspace-write' | 'full-access'
  }, beforeEffect?: () => boolean): Promise<CordisXPlatformResult<CordisXSessionSummary>>
  configureModel?(
    input: import('../platform-creation-settings.js').ConfigureIdleModelV1,
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
  controlSession(
    input: CordisXTaskControlInput,
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
  readonly acceptsTurnFiles?: true
  readonly acceptsSteerFiles?: true
  submitTurn(input: {
    readonly files?: import('../platform-turn-files.js').PlatformTurnFilesV1
    readonly stagedAttachments?: readonly import('../platform-attachments.js').CordisXStagedAttachment[]
    readonly fileReferences?: readonly import('../platform-attachments.js').CordisXFileReference[]
    readonly session: CordisXPlatformSessionRef
    readonly message: string
    readonly operationId?: string
    readonly operationDigest?: string
  }, beforeEffect?: () => boolean): Promise<CordisXPlatformResult<CordisXTurnStart>>
  decideApproval(input: {
    readonly session: CordisXPlatformSessionRef
    readonly turnId: string
    readonly approvalId: string
    readonly decision: 'approved' | 'denied' | 'cancelled'
    readonly operationId: string
    readonly operationDigest: string
  }): Promise<
    CordisXPlatformResult<
      { readonly turnId: string; readonly approvalId: string; readonly decision: 'approved' | 'denied' | 'cancelled' }
    >
  >
  requestMemberSelfIntroduction(input: {
    readonly session: CordisXPlatformSessionRef
    readonly operationId: string
    readonly operationDigest: string
    readonly participantId: string
    readonly memberId: string
    readonly runId: string
  }): Promise<CordisXPlatformResult<{ readonly turnId: string; readonly messageId: string }>>
  cancelMemberSelfIntroduction(input: {
    readonly session: CordisXPlatformSessionRef
    readonly turnId: string
    readonly operationId: string
    readonly operationDigest: string
  }): Promise<CordisXPlatformResult<{ readonly turnId: string }>>
  controlTurn(
    input: CordisXTurnControlInput,
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
  /** Node-only normalized signal source; raw App Server frames never cross this seam. */
  subscribeLifecycle?(listener: (event: ProviderLifecycleSignal) => void): () => void
  close(): Promise<void>
}

export interface ProviderLifecycleSignal {
  readonly session: CordisXPlatformSessionRef
  readonly turnId: string
  readonly type: 'turn.started' | 'turn.completed' | 'turn.failed' | 'approval.required' | 'approval.resolved'
  readonly output?: readonly { readonly type: 'text'; readonly text: string }[]
  readonly failure?: { readonly code: string; readonly retryable: boolean }
  readonly approval?: {
    readonly approvalId: string
    readonly kind: 'command' | 'file-change' | 'external-action' | 'other'
    readonly state: 'pending' | 'resolved'
    readonly outcome?: 'approved' | 'denied' | 'expired' | 'cancelled'
  }
}
