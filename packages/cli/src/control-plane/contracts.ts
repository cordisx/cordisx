/**
 * Host Control Plane v1 contracts and runtime validation helpers.
 *
 * Structurally matches `@cordisx/protocol/control-plane/v1` (`cordisx-protocol`).
 */

export type ControlPlaneOperationIdV1 = string

export const CONTROL_PLANE_RUNTIMES = ['codex', 'claude-code', 'agy', 'dsh', 'aiden'] as const
export type ControlPlaneRuntimeIdV1 = typeof CONTROL_PLANE_RUNTIMES[number]

export const CONTROL_PLANE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ControlPlaneReasoningEffortV1 = typeof CONTROL_PLANE_EFFORTS[number]

export type ControlPlaneProtocolIdV1 =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'google-generative-ai'

export type ControlPlaneErrorCodeV1 =
  | 'unauthorized'
  | 'forbidden-origin'
  | 'invalid-request'
  | 'operation-conflict'
  | 'runtime-unavailable'
  | 'provider-unavailable'
  | 'model-unavailable'
  | 'workspace-unavailable'
  | 'task-not-found'
  | 'turn-not-active'
  | 'turn-changed'
  | 'task-busy'
  | 'unsupported-operation'
  | 'plugin-not-found'
  | 'permission-review-required'
  | 'revision-conflict'
  | 'reconciliation-required'
  | 'internal-error'

export interface ControlPlaneErrorDetailV1 {
  readonly code: ControlPlaneErrorCodeV1
  readonly message: string
  readonly retryable: boolean
  readonly operationId?: ControlPlaneOperationIdV1
}

export interface ControlPlaneErrorEnvelopeV1 {
  readonly contract: 'cordisx.control-plane.error/v1'
  readonly schemaVersion: 1
  readonly ok: false
  readonly error: ControlPlaneErrorDetailV1
}

export type ControlPlaneResultV1<Value> = Value | ControlPlaneErrorEnvelopeV1

export type ControlPlaneWorkspaceBindingV1 =
  | {
    readonly kind: 'local'
    readonly cwd: string
  }
  | {
    readonly kind: 'ssh'
    readonly workspaceId: string
    readonly cwd: string
    readonly label?: string
    readonly host?: string
    readonly port?: number
    readonly user?: string
  }

export interface ControlPlaneRuntimeCapabilitiesV1 {
  readonly create: boolean
  readonly send: boolean
  readonly steer: boolean
  readonly interrupt: boolean
  readonly resume: boolean
  readonly events: boolean
  readonly sshWorkspace: boolean
}

export interface ControlPlaneRuntimeDescriptorV1 {
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly label: string
  readonly state: 'ready' | 'unavailable'
  readonly capabilities: ControlPlaneRuntimeCapabilitiesV1
  readonly diagnostic?: string
}

export interface ControlPlaneModelCapabilityV1 {
  readonly modelId: string
  readonly label: string
  readonly isDefault?: boolean
  readonly supportsFastMode?: boolean
  readonly supportsImageInput?: boolean
  readonly reasoningEfforts?: readonly ControlPlaneReasoningEffortV1[]
  readonly defaultReasoningEffort?: ControlPlaneReasoningEffortV1
}

export interface ControlPlaneRuntimeTargetV1 {
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly runtimeLabel: string
  readonly providerId: string
  readonly serviceId: string
  readonly serviceLabel: string
  readonly workspace?: ControlPlaneWorkspaceBindingV1
  readonly model: ControlPlaneModelCapabilityV1
}

export interface ControlPlaneSshWorkspaceSummaryV1 {
  readonly id: string
  readonly label: string
  readonly host: string
  readonly port: number
  readonly user: string
  readonly cwd: string
  readonly modelProvider: string
  readonly state: 'ready' | 'unavailable'
  readonly diagnostic?: string
}

export interface ControlPlaneRuntimesListResultV1 {
  readonly contract: 'cordisx.control-plane.runtimes/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly runtimes: readonly ControlPlaneRuntimeDescriptorV1[]
  readonly targets: readonly ControlPlaneRuntimeTargetV1[]
  readonly sshWorkspaces: readonly ControlPlaneSshWorkspaceSummaryV1[]
}

export interface ControlPlaneTaskSummaryV1 {
  readonly taskId: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly providerId: string
  readonly sessionId: string
  readonly modelId: string
  readonly cwd: string
  readonly workspace: ControlPlaneWorkspaceBindingV1
  readonly title?: string
  readonly state: 'active' | 'archived' | 'deleted' | 'unknown'
  readonly turnState?: 'idle' | 'in-progress' | 'unknown'
  readonly activeTurnId?: string
  readonly reasoningEffort?: ControlPlaneReasoningEffortV1
  readonly fastMode?: boolean
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface ControlPlaneTurnItemV1 {
  readonly id: string
  readonly kind: 'user-message' | 'assistant-message' | 'reasoning' | 'tool' | 'unknown'
  readonly text?: string
}

export interface ControlPlaneTurnProjectionV1 {
  readonly id: string
  readonly state: 'in-progress' | 'completed' | 'interrupted' | 'failed' | 'unknown'
  readonly items: readonly ControlPlaneTurnItemV1[]
}

export interface ControlPlaneTaskDetailV1 extends ControlPlaneTaskSummaryV1 {
  readonly connectionState?: 'ready' | 'resume-required'
  readonly turns: readonly ControlPlaneTurnProjectionV1[]
}

export interface ControlPlaneTaskListRequestV1 {
  readonly runtimeId?: ControlPlaneRuntimeIdV1
  readonly providerIds?: readonly string[]
  readonly cwd?: string
  readonly searchTerm?: string
  readonly cursor?: string
  readonly limit?: number
}

export interface ControlPlaneTaskListResultV1 {
  readonly contract: 'cordisx.control-plane.tasks-list/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly tasks: readonly ControlPlaneTaskSummaryV1[]
  readonly nextCursor?: string
}

export interface ControlPlaneTaskLookupV1 {
  readonly taskId?: string
  readonly sessionId?: string
  readonly providerId?: string
  readonly runtimeId?: ControlPlaneRuntimeIdV1
}

export interface ControlPlaneTaskGetResultV1 {
  readonly contract: 'cordisx.control-plane.task-detail/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly task: ControlPlaneTaskDetailV1
}

export const CONTROL_PLANE_EXECUTION_TIERS = ['read-only', 'workspace-write', 'full-access'] as const
export type ControlPlaneExecutionTierV1 = typeof CONTROL_PLANE_EXECUTION_TIERS[number]

export const CONTROL_PLANE_APPROVAL_POLICIES = ['on-request', 'untrusted', 'never'] as const
export type ControlPlaneApprovalPolicyV1 = typeof CONTROL_PLANE_APPROVAL_POLICIES[number]

/** Host-internal execution policy for in-process Control Plane callers (never accepted over external HTTP). */
export interface ControlPlaneHostExecutionPolicyV1 {
  readonly executionTier?: ControlPlaneExecutionTierV1
  readonly approvalPolicy?: ControlPlaneApprovalPolicyV1
}

export interface ControlPlaneTaskCreateRequestV1 {
  readonly operationId: ControlPlaneOperationIdV1
  readonly runtimeId?: ControlPlaneRuntimeIdV1
  readonly providerId?: string
  readonly serviceId?: string
  readonly modelId?: string
  readonly cwd?: string
  readonly sshWorkspaceId?: string
  readonly prompt?: string
  readonly effort?: ControlPlaneReasoningEffortV1
  readonly fastMode?: boolean
  readonly title?: string
  /** Host-internal execution policy enforced at task creation; rejected on external HTTP requests. */
  readonly executionPolicy?: ControlPlaneHostExecutionPolicyV1
  /** Host-internal developer instructions applied at task creation; rejected on external HTTP requests. */
  readonly developerInstructions?: string
}

export interface ControlPlaneTaskCreateResultV1 {
  readonly contract: 'cordisx.control-plane.task-create/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'created' | 'created-initial-turn-failed'
  readonly task: ControlPlaneTaskSummaryV1
  readonly turnId?: string
  readonly initialTurnError?: ControlPlaneErrorDetailV1
}

export interface ControlPlaneTaskSendRequestV1 extends ControlPlaneTaskLookupV1 {
  readonly operationId: ControlPlaneOperationIdV1
  readonly message: string
}

export interface ControlPlaneTaskSendResultV1 {
  readonly contract: 'cordisx.control-plane.task-send/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'accepted'
  readonly taskId: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly providerId: string
  readonly sessionId: string
  readonly turnId: string
}

export interface ControlPlaneTaskSteerRequestV1 extends ControlPlaneTaskLookupV1 {
  readonly operationId: ControlPlaneOperationIdV1
  readonly turnId?: string
  readonly message: string
}

export interface ControlPlaneTaskSteerResultV1 {
  readonly contract: 'cordisx.control-plane.task-steer/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'accepted'
  readonly taskId: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly providerId: string
  readonly sessionId: string
  readonly turnId: string
}

export interface ControlPlaneTaskInterruptRequestV1 extends ControlPlaneTaskLookupV1 {
  readonly operationId?: ControlPlaneOperationIdV1
  readonly turnId?: string
}

export interface ControlPlaneTaskInterruptResultV1 {
  readonly contract: 'cordisx.control-plane.task-interrupt/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId?: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'interrupted'
  readonly taskId: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly providerId: string
  readonly sessionId: string
  readonly turnId: string
}

export interface ControlPlaneTaskResumeRequestV1 extends ControlPlaneTaskLookupV1 {
  readonly operationId?: ControlPlaneOperationIdV1
}

export interface ControlPlaneTaskResumeResultV1 {
  readonly contract: 'cordisx.control-plane.task-resume/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId?: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'resumed'
  readonly task: ControlPlaneTaskSummaryV1
}

export type ControlPlaneTaskEventTypeV1 =
  | 'task.snapshot'
  | 'turn.started'
  | 'turn.updated'
  | 'turn.completed'
  | 'turn.interrupted'
  | 'turn.failed'
  | 'approval.required'
  | 'approval.resolved'
  | 'heartbeat'

export interface ControlPlaneApprovalProjectionV1 {
  readonly approvalId: string
  readonly kind: 'command' | 'file-change' | 'external-action' | 'other'
  readonly state: 'pending' | 'resolved'
  readonly outcome?: 'approved' | 'denied' | 'expired' | 'cancelled'
}

export interface ControlPlaneTaskEventEnvelopeV1 {
  readonly contract: 'cordisx.control-plane.task-event/v1'
  readonly schemaVersion: 1
  readonly eventId: string
  readonly sequence: number
  readonly observedAt: string
  readonly taskId: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly providerId: string
  readonly sessionId: string
  readonly type: ControlPlaneTaskEventTypeV1
  readonly turnId?: string
  readonly task?: ControlPlaneTaskDetailV1
  readonly outputText?: string
  readonly failure?: ControlPlaneErrorDetailV1
  readonly approval?: ControlPlaneApprovalProjectionV1
}

export interface ControlPlaneProviderValidationIssueV1 {
  readonly code:
    | 'self-loop-endpoint'
    | 'missing-environment-variable'
    | 'upstream-unreachable'
    | 'upstream-rejected'
  readonly message: string
  readonly variable?: string
  readonly httpStatus?: number
}

export interface ControlPlaneDeclaredProviderViewV1 {
  readonly id: string
  readonly displayName: string
  readonly baseUrl: string
  readonly apiKeyEnv: string
  readonly protocols: readonly ControlPlaneProtocolIdV1[]
  readonly runtimeProtocols?: {
    readonly agy?: ControlPlaneProtocolIdV1
    readonly dsh?: ControlPlaneProtocolIdV1
  }
  readonly codexModels: readonly string[]
  readonly claudeModels: readonly string[]
  readonly sharedModels: readonly string[]
  readonly agyModels: readonly string[]
  readonly dshModels: readonly string[]
  readonly enabled: boolean
  readonly keyConfigured: boolean
  readonly fixedHttpHeaderNames?: readonly string[]
  readonly envHttpHeaders?: Readonly<Record<string, string>>
  readonly validationIssues?: readonly ControlPlaneProviderValidationIssueV1[]
}

export interface ControlPlaneManagedProviderViewV1 {
  readonly providerId: string
  readonly pluginId: string
  readonly title: string
  readonly models: readonly { readonly id: string; readonly label: string }[]
}

export interface ControlPlaneProvidersListResultV1 {
  readonly contract: 'cordisx.control-plane.providers/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly revision: string
  readonly services: readonly ControlPlaneDeclaredProviderViewV1[]
  readonly managedProviders: readonly ControlPlaneManagedProviderViewV1[]
}

export interface ControlPlaneProviderSaveInputV1 {
  readonly id: string
  readonly displayName: string
  readonly baseUrl: string
  readonly protocols: readonly ControlPlaneProtocolIdV1[]
  readonly runtimeProtocols?: {
    readonly agy?: ControlPlaneProtocolIdV1
    readonly dsh?: ControlPlaneProtocolIdV1
  }
  readonly codexModels: readonly string[]
  readonly claudeModels: readonly string[]
  readonly sharedModels?: readonly string[]
  readonly agyModels?: readonly string[]
  readonly dshModels?: readonly string[]
  readonly enabled: boolean
  readonly apiKey?: string
}

export interface ControlPlaneProvidersSaveRequestV1 {
  readonly operationId?: ControlPlaneOperationIdV1
  readonly expectedRevision: string
  readonly services: readonly ControlPlaneProviderSaveInputV1[]
}

export interface ControlPlaneProvidersSaveResultV1 {
  readonly contract: 'cordisx.control-plane.providers-save/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId?: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'applied'
  readonly applies: 'app-restart'
  readonly revision: string
}

export interface ControlPlaneProvidersVerifyRequestV1 {
  readonly providerId?: string
  readonly probeUpstream?: boolean
}

export interface ControlPlaneProviderVerificationItemV1 {
  readonly providerId: string
  readonly displayName: string
  readonly enabled: boolean
  readonly keyConfigured: boolean
  readonly ready: boolean
  readonly issues: readonly ControlPlaneProviderValidationIssueV1[]
}

export interface ControlPlaneProvidersVerifyResultV1 {
  readonly contract: 'cordisx.control-plane.providers-verify/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly allReady: boolean
  readonly results: readonly ControlPlaneProviderVerificationItemV1[]
}

export interface ControlPlanePluginViewV1 {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly digest: string
  readonly enabled: boolean
  readonly status: 'active' | 'disabled' | 'pending-activation' | 'unavailable-in-service-mode' | 'failed'
  readonly canonicalSource?: string
  readonly dependencies: readonly string[]
  readonly dependents: readonly string[]
}

export interface ControlPlanePluginsListResultV1 {
  readonly contract: 'cordisx.control-plane.plugins/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly profileId: string
  readonly revision: number
  readonly activationRevision: number
  readonly runtime: {
    readonly kind: 'active' | 'inactive'
    readonly runtimeGeneration?: string
    readonly mode?: 'service'
    readonly pendingActivation?: boolean
  }
  readonly plugins: readonly ControlPlanePluginViewV1[]
}

export interface ControlPlanePluginToggleRequestV1 {
  readonly operationId?: ControlPlaneOperationIdV1
  readonly pluginId: string
}

export interface ControlPlanePluginToggleResultV1 {
  readonly contract: 'cordisx.control-plane.plugin-mutation/v1'
  readonly schemaVersion: 1
  readonly ok: true
  readonly operationId?: ControlPlaneOperationIdV1
  readonly repeated?: boolean
  readonly status: 'applied'
  readonly action: 'enable' | 'disable'
  readonly pluginId: string
  readonly pendingActivation: boolean
  readonly revision: number
  readonly activationRevision: number
}

export interface ControlPlaneClientV1 {
  readonly runtimes: {
    list(): Promise<ControlPlaneResultV1<ControlPlaneRuntimesListResultV1>>
  }
  readonly tasks: {
    list(input?: ControlPlaneTaskListRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskListResultV1>>
    get(input: ControlPlaneTaskLookupV1): Promise<ControlPlaneResultV1<ControlPlaneTaskGetResultV1>>
    create(input: ControlPlaneTaskCreateRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskCreateResultV1>>
    send(input: ControlPlaneTaskSendRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskSendResultV1>>
    steer(input: ControlPlaneTaskSteerRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskSteerResultV1>>
    interrupt(
      input: ControlPlaneTaskInterruptRequestV1,
    ): Promise<ControlPlaneResultV1<ControlPlaneTaskInterruptResultV1>>
    resume(input: ControlPlaneTaskResumeRequestV1): Promise<ControlPlaneResultV1<ControlPlaneTaskResumeResultV1>>
    events(
      input: ControlPlaneTaskLookupV1 & { readonly afterSequence?: number },
      onEvent: (event: ControlPlaneTaskEventEnvelopeV1) => void,
    ): { close(): void }
  }
  readonly providers: {
    list(): Promise<ControlPlaneResultV1<ControlPlaneProvidersListResultV1>>
    save(input: ControlPlaneProvidersSaveRequestV1): Promise<ControlPlaneResultV1<ControlPlaneProvidersSaveResultV1>>
    verify(
      input?: ControlPlaneProvidersVerifyRequestV1,
    ): Promise<ControlPlaneResultV1<ControlPlaneProvidersVerifyResultV1>>
  }
  readonly plugins: {
    list(): Promise<ControlPlaneResultV1<ControlPlanePluginsListResultV1>>
    enable(input: ControlPlanePluginToggleRequestV1): Promise<ControlPlaneResultV1<ControlPlanePluginToggleResultV1>>
    disable(input: ControlPlanePluginToggleRequestV1): Promise<ControlPlaneResultV1<ControlPlanePluginToggleResultV1>>
  }
}

export const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u

export function isValidOperationId(value: unknown): value is ControlPlaneOperationIdV1 {
  return typeof value === 'string' && OPERATION_ID_PATTERN.test(value)
}

export function isControlPlaneRuntimeId(value: unknown): value is ControlPlaneRuntimeIdV1 {
  return typeof value === 'string' && (CONTROL_PLANE_RUNTIMES as readonly string[]).includes(value)
}

export function isControlPlaneEffort(value: unknown): value is ControlPlaneReasoningEffortV1 {
  return typeof value === 'string' && (CONTROL_PLANE_EFFORTS as readonly string[]).includes(value)
}

export function runtimeDisplayLabel(runtimeId: ControlPlaneRuntimeIdV1): string {
  switch (runtimeId) {
    case 'codex':
      return 'Codex'
    case 'claude-code':
      return 'Claude Code'
    case 'agy':
      return 'AGY'
    case 'dsh':
      return 'DSH'
    case 'aiden':
      return 'Aiden'
  }
}

export function formatTaskId(providerId: string, sessionId: string): string {
  return `${providerId}::${sessionId}`
}

export function parseTaskId(taskId: string): { readonly providerId: string; readonly sessionId: string } | undefined {
  const separator = taskId.indexOf('::')
  if (separator <= 0 || separator + 2 >= taskId.length) return undefined
  const providerId = taskId.slice(0, separator)
  const sessionId = taskId.slice(separator + 2)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(providerId) || /[\u0000-\u001f\u007f]/u.test(sessionId)) {
    return undefined
  }
  return { providerId, sessionId }
}

export function controlPlaneError(
  code: ControlPlaneErrorCodeV1,
  message: string,
  options: { readonly retryable?: boolean; readonly operationId?: string } = {},
): ControlPlaneErrorEnvelopeV1 {
  return {
    contract: 'cordisx.control-plane.error/v1',
    schemaVersion: 1,
    ok: false,
    error: {
      code,
      message,
      retryable: options.retryable ?? false,
      ...(options.operationId && isValidOperationId(options.operationId) ? { operationId: options.operationId } : {}),
    },
  }
}

export function httpStatusForControlPlaneError(code: ControlPlaneErrorCodeV1): number {
  switch (code) {
    case 'unauthorized':
      return 401
    case 'forbidden-origin':
      return 403
    case 'invalid-request':
    case 'unsupported-operation':
      return 400
    case 'task-not-found':
    case 'plugin-not-found':
      return 404
    case 'operation-conflict':
    case 'turn-not-active':
    case 'turn-changed':
    case 'task-busy':
    case 'revision-conflict':
    case 'reconciliation-required':
    case 'permission-review-required':
      return 409
    case 'runtime-unavailable':
    case 'provider-unavailable':
    case 'model-unavailable':
    case 'workspace-unavailable':
      return 503
    case 'internal-error':
      return 500
  }
}
