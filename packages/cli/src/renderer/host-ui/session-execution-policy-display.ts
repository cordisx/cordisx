import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'
import type { SessionExecutionChoice } from '../../session-execution-review.js'
import type { RuntimeDefaultExecutionPolicy, SessionExecutionPresetId } from '../../ui.js'

const VALID_SCOPES = new Set<string>(['read-only', 'workspace-write', 'full-access', 'custom'])
const VALID_APPROVALS = new Set<string>(['untrusted', 'on-request', 'on-failure', 'never', 'custom'])
const VALID_REVIEWERS = new Set<string>(['user', 'auto-review', 'guardian'])
const VALID_PROFILE_KINDS = new Set<string>(['built-in', 'custom'])
const VALID_PRESET_IDS = new Set<string>(['read-only', 'ask', 'approve-for-me', 'full-access'])
const UUID_NONCE_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u

export const EXECUTION_POLICY_LAST_PRESET_STORAGE_KEY = 'cordisx.execution-policy.last-preset.v1'

export const PLATFORM_DEFAULT_EXECUTION_POLICY: RuntimeDefaultExecutionPolicy = Object.freeze({
  scope: 'workspace-write',
  approval: 'on-request',
  reviewer: 'user',
})

export interface UnifiedCodexExecutionPreset {
  readonly id: SessionExecutionPresetId
  readonly labelKind: Exclude<SessionExecutionChoice['labelKind'], 'custom'>
  readonly scope: RuntimeDefaultExecutionPolicy['scope']
  readonly approval: RuntimeDefaultExecutionPolicy['approval']
  readonly reviewer: NonNullable<RuntimeDefaultExecutionPolicy['reviewer']>
}

export const UNIFIED_CODEX_EXECUTION_PRESETS: readonly UnifiedCodexExecutionPreset[] = Object.freeze([
  {
    id: 'read-only',
    labelKind: 'read-only',
    scope: 'read-only',
    approval: 'on-request',
    reviewer: 'user',
  },
  {
    id: 'ask',
    labelKind: 'ask-user',
    scope: 'workspace-write',
    approval: 'on-request',
    reviewer: 'user',
  },
  {
    id: 'approve-for-me',
    labelKind: 'ask-reviewer',
    scope: 'workspace-write',
    approval: 'on-request',
    reviewer: 'auto-review',
  },
  {
    id: 'full-access',
    labelKind: 'full-access',
    scope: 'full-access',
    approval: 'never',
    reviewer: 'user',
  },
])

export type ExecutionPolicyCategory = 'ask' | 'approve-for-me' | 'full-access' | 'read-only' | 'custom' | 'unobserved'
export type ExecutionPolicySource = 'observed' | 'last-used' | 'runtime-default' | 'platform-default'

type PolicyAxes = Pick<PlatformExecutionPolicyV1, 'scope' | 'approval' | 'reviewer' | 'networkAccess'> & {
  readonly namedProfile?: boolean | undefined
  readonly profileKind?: PlatformExecutionPolicyV1['profileKind'] | undefined
}

export interface ExecutionTriggerSummary {
  readonly category: ExecutionPolicyCategory
  readonly label: string
  readonly iconToken: string
  readonly fullAccess: boolean
}

export interface ExecutionChoiceDisplay {
  readonly title: string
  readonly description: string
  readonly detail: string
  readonly iconToken: string
  readonly elevated: boolean
}

export function isValidUuidNonce(value: unknown): value is string {
  return typeof value === 'string' && UUID_NONCE_RE.test(value)
}

export function isValidExecutionPresetId(value: unknown): value is SessionExecutionPresetId {
  return typeof value === 'string' && VALID_PRESET_IDS.has(value)
}

export function isValidRuntimeDefaultPolicy(value: unknown): value is RuntimeDefaultExecutionPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.scope !== 'string' || !VALID_SCOPES.has(record.scope)) return false
  if (typeof record.approval !== 'string' || !VALID_APPROVALS.has(record.approval)) return false
  if (record.reviewer !== undefined && (typeof record.reviewer !== 'string' || !VALID_REVIEWERS.has(record.reviewer))) {
    return false
  }
  if (record.networkAccess !== undefined && typeof record.networkAccess !== 'boolean') return false
  return true
}

export function normalizeExecutionRuntimeId(runtimeOrProviderId: string | undefined): string | undefined {
  const normalized = (runtimeOrProviderId ?? '').trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'codex' || normalized === 'codex-ssh' || normalized === 'openai') return 'codex'
  if (normalized === 'claude' || normalized === 'claude-code' || normalized.startsWith('claude-code')) {
    return 'claude-code'
  }
  if (normalized === 'agy' || normalized === 'antigravity' || normalized.startsWith('agy-')) return 'agy'
  if (normalized === 'aiden' || normalized === 'acp-aiden') return 'aiden'
  if (normalized === 'dsh' || normalized.startsWith('acp-dsh')) return 'dsh'
  return normalized
}

export function presetToExecutionPolicy(presetId: SessionExecutionPresetId): RuntimeDefaultExecutionPolicy {
  const found = UNIFIED_CODEX_EXECUTION_PRESETS.find(item => item.id === presetId)
  return found
    ? { scope: found.scope, approval: found.approval, reviewer: found.reviewer }
    : PLATFORM_DEFAULT_EXECUTION_POLICY
}

export function policyToPresetId(policy: PolicyAxes | undefined): SessionExecutionPresetId | undefined {
  if (!policy) return undefined
  const category = classifyExecutionPolicySummary(policy)
  if (
    category === 'read-only'
    || category === 'ask'
    || category === 'approve-for-me'
    || category === 'full-access'
  ) {
    return category
  }
  return undefined
}

interface StoredPresetState {
  readonly global?: SessionExecutionPresetId
  readonly byRuntime?: Readonly<Record<string, SessionExecutionPresetId>>
}

function defaultStorage(): Storage | undefined {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined
  } catch {
    return undefined
  }
}

function readStoredPresetState(storage?: Storage): StoredPresetState {
  const target = storage ?? defaultStorage()
  if (!target) return {}
  try {
    const raw = target.getItem(EXECUTION_POLICY_LAST_PRESET_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const global = isValidExecutionPresetId(record.global) ? record.global : undefined
    const byRuntime: Record<string, SessionExecutionPresetId> = {}
    if (record.byRuntime && typeof record.byRuntime === 'object' && !Array.isArray(record.byRuntime)) {
      for (const [key, value] of Object.entries(record.byRuntime as Record<string, unknown>)) {
        if (isValidExecutionPresetId(value)) byRuntime[key] = value
      }
    }
    return { ...(global ? { global } : {}), byRuntime }
  } catch {
    return {}
  }
}

export function readLastUsedExecutionPreset(
  runtimeOrProviderId?: string,
  storage?: Storage,
): SessionExecutionPresetId | undefined {
  const state = readStoredPresetState(storage)
  const runtimeKey = normalizeExecutionRuntimeId(runtimeOrProviderId)
  if (runtimeKey && state.byRuntime && isValidExecutionPresetId(state.byRuntime[runtimeKey])) {
    return state.byRuntime[runtimeKey]
  }
  return state.global
}

export function writeLastUsedExecutionPreset(
  preset: SessionExecutionPresetId,
  runtimeOrProviderId?: string,
  storage?: Storage,
): void {
  const target = storage ?? defaultStorage()
  if (!target || !isValidExecutionPresetId(preset)) return
  try {
    const previous = readStoredPresetState(target)
    const runtimeKey = normalizeExecutionRuntimeId(runtimeOrProviderId)
    const nextByRuntime = {
      ...(previous.byRuntime ?? {}),
      ...(runtimeKey ? { [runtimeKey]: preset } : {}),
    }
    target.setItem(
      EXECUTION_POLICY_LAST_PRESET_STORAGE_KEY,
      JSON.stringify({ global: preset, byRuntime: nextByRuntime }),
    )
  } catch {
    // Ignore restricted storage environments.
  }
}

export function resolveEffectiveExecutionPolicy(input: {
  readonly observedPolicy?: unknown
  readonly selectedPreset?: SessionExecutionPresetId | undefined
  readonly runtimeId?: string | undefined
  readonly defaultPolicy?: RuntimeDefaultExecutionPolicy | undefined
  readonly storage?: Storage | undefined
}): {
  readonly policy: PolicyAxes
  readonly observedPolicy: PlatformExecutionPolicyV1 | undefined
  readonly source: ExecutionPolicySource
  readonly presetId: SessionExecutionPresetId | undefined
} {
  if (isValidObservedExecutionPolicy(input.observedPolicy)) {
    return {
      policy: input.observedPolicy,
      observedPolicy: input.observedPolicy,
      source: 'observed',
      presetId: policyToPresetId(input.observedPolicy),
    }
  }
  if (isValidExecutionPresetId(input.selectedPreset)) {
    return {
      policy: presetToExecutionPolicy(input.selectedPreset),
      observedPolicy: undefined,
      source: 'last-used',
      presetId: input.selectedPreset,
    }
  }
  const lastUsed = readLastUsedExecutionPreset(input.runtimeId, input.storage)
  if (lastUsed !== undefined) {
    return {
      policy: presetToExecutionPolicy(lastUsed),
      observedPolicy: undefined,
      source: 'last-used',
      presetId: lastUsed,
    }
  }
  if (isValidRuntimeDefaultPolicy(input.defaultPolicy)) {
    return {
      policy: input.defaultPolicy,
      observedPolicy: undefined,
      source: 'runtime-default',
      presetId: policyToPresetId(input.defaultPolicy),
    }
  }
  return {
    policy: PLATFORM_DEFAULT_EXECUTION_POLICY,
    observedPolicy: undefined,
    source: 'platform-default',
    presetId: 'ask',
  }
}

/** Validate a Host-projected PlatformExecutionPolicyV1 without fabricating missing fields. */
export function isValidObservedExecutionPolicy(value: unknown): value is PlatformExecutionPolicyV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (
    record.contract !== 'cordisx.platform-execution-policy/v1'
    || record.schemaVersion !== 1
    || record.access !== 'observed'
  ) return false
  if (typeof record.scope !== 'string' || !VALID_SCOPES.has(record.scope)) return false
  if (typeof record.approval !== 'string' || !VALID_APPROVALS.has(record.approval)) return false
  if (record.reviewer !== undefined && (typeof record.reviewer !== 'string' || !VALID_REVIEWERS.has(record.reviewer))) {
    return false
  }
  if (record.networkAccess !== undefined && typeof record.networkAccess !== 'boolean') return false
  if (record.namedProfile !== undefined && record.namedProfile !== true) return false
  if (
    record.profileKind !== undefined
    && (typeof record.profileKind !== 'string' || !VALID_PROFILE_KINDS.has(record.profileKind))
  ) {
    return false
  }
  if (record.review !== undefined) {
    if (!record.review || typeof record.review !== 'object' || Array.isArray(record.review)) return false
    const review = record.review as Record<string, unknown>
    if (!isValidUuidNonce(review.observationId)) return false
  }
  return true
}

/** True ONLY when execution scope is genuinely `full-access` (never inferred from `approval: 'never'`). */
export function isObservedFullAccess(policy: PolicyAxes | undefined): boolean {
  return policy?.scope === 'full-access'
}

/** True when a policy represents a real user-defined named profile rather than a built-in preset. */
export function isCustomNamedProfile(policy: PolicyAxes | undefined): boolean {
  if (!policy) return false
  if (policy.profileKind === 'custom') return true
  if (policy.profileKind === 'built-in') return false
  return policy.namedProfile === true
}

/**
 * Check structural compatibility between Host's current observed policy and a Host-marked choice.
 * - Built-in choices never match a real custom named profile.
 * - Missing `current.reviewer` is NEVER guessed as `'user'`.
 * - A choice omitting `networkAccess` remains valid when `current.networkAccess` is observed separately.
 */
export function isExactExecutionChoiceMatch(
  current: PlatformExecutionPolicyV1,
  choice: SessionExecutionChoice,
): boolean {
  if (isCustomNamedProfile(current) && choice.labelKind !== 'custom') return false
  if (choice.scope !== current.scope || choice.approval !== current.approval) return false
  if (current.reviewer === undefined || choice.reviewer !== current.reviewer) return false
  if (choice.networkAccess !== undefined && current.networkAccess !== choice.networkAccess) return false
  return true
}

/**
 * Prefer and ONLY accept a single unique Host-provided `selected: true` choice that agrees with
 * observed `current` fields; remain unmatched (`undefined`) when exact Host readback is absent.
 */
export function findCurrentExecutionChoiceId(
  current: PlatformExecutionPolicyV1,
  choices: readonly SessionExecutionChoice[],
): string | undefined {
  const flagged = choices.filter(choice => choice.selected === true)
  if (flagged.length !== 1) return undefined
  const candidate = flagged[0]
  if (candidate === undefined) return undefined
  return isExactExecutionChoiceMatch(current, candidate) ? candidate.id : undefined
}

/** Classify execution policy for compact display without ever conflating approval with full access. */
export function classifyExecutionPolicySummary(
  policy: PolicyAxes | undefined,
): ExecutionPolicyCategory {
  if (!policy) return 'unobserved'
  if (isCustomNamedProfile(policy) || policy.scope === 'custom' || policy.approval === 'custom') return 'custom'
  if (policy.scope === 'full-access') {
    if (policy.approval === 'never' && policy.reviewer !== 'auto-review' && policy.reviewer !== 'guardian') {
      return 'full-access'
    }
    return 'custom'
  }
  if (policy.scope === 'read-only') {
    return policy.approval === 'never' ? 'custom' : 'read-only'
  }
  if (policy.scope === 'workspace-write') {
    if (policy.approval === 'never') return 'custom'
    if (policy.reviewer === 'auto-review' || policy.reviewer === 'guardian') return 'approve-for-me'
    if (policy.approval === 'on-request' || policy.approval === 'untrusted' || policy.approval === 'on-failure') {
      return 'ask'
    }
    return 'custom'
  }
  return 'custom'
}

export function executionScopeLabel(scope: PlatformExecutionPolicyV1['scope'], zh: boolean): string {
  switch (scope) {
    case 'read-only':
      return zh ? '只读' : 'Read only'
    case 'workspace-write':
      return zh ? '工作区可写' : 'Workspace write'
    case 'full-access':
      return zh ? '完整访问' : 'Full access'
    case 'custom':
      return zh ? '自定义' : 'Custom'
  }
}

export function executionApprovalLabel(approval: PlatformExecutionPolicyV1['approval'], zh: boolean): string {
  switch (approval) {
    case 'untrusted':
      return zh ? '不可信命令时询问' : 'Ask on untrusted commands'
    case 'on-request':
      return zh ? '需要时询问' : 'Ask when needed'
    case 'on-failure':
      return zh ? '失败时询问' : 'Ask on failure'
    case 'never':
      return zh ? '不询问' : 'Never ask'
    case 'custom':
      return zh ? '自定义' : 'Custom'
  }
}

export function executionReviewerLabel(
  reviewer: NonNullable<PlatformExecutionPolicyV1['reviewer']>,
  zh: boolean,
): string {
  switch (reviewer) {
    case 'user':
      return zh ? '由你审批' : 'User approval'
    case 'auto-review':
      return zh ? '自动审查' : 'Auto-review'
    case 'guardian':
      return zh ? 'Guardian 审批' : 'Guardian'
  }
}

export function executionNetworkLabel(networkAccess: boolean | undefined, zh: boolean): string {
  if (networkAccess === true) return zh ? '允许' : 'Allowed'
  if (networkAccess === false) return zh ? '禁止' : 'Denied'
  return zh ? '未观测' : 'Unobserved'
}

export function executionProfileLabel(policy: PlatformExecutionPolicyV1, zh: boolean): string | undefined {
  if (policy.profileKind === 'custom') return zh ? '自定义命名配置 (config.toml)' : 'Custom profile (config.toml)'
  if (policy.profileKind === 'built-in') return zh ? '内置配置' : 'Built-in profile'
  if (policy.namedProfile === true) return zh ? '命名配置' : 'Named profile'
  return undefined
}

export function executionTriggerSummary(
  policy: PolicyAxes | undefined,
  zh: boolean,
): ExecutionTriggerSummary {
  const effectivePolicy = policy ?? PLATFORM_DEFAULT_EXECUTION_POLICY
  const category = classifyExecutionPolicySummary(effectivePolicy)
  const fullAccess = isObservedFullAccess(effectivePolicy)
  if (category === 'full-access') {
    return {
      category,
      label: zh ? '完全访问权限' : 'Full access',
      iconToken: 'status.warning',
      fullAccess: true,
    }
  }
  if (category === 'approve-for-me') {
    return {
      category,
      label: zh ? '帮我批准' : 'Approve for me',
      iconToken: 'control.check',
      fullAccess: false,
    }
  }
  if (category === 'ask' || category === 'unobserved') {
    return {
      category: 'ask',
      label: zh ? '请求批准' : 'Ask for approval',
      iconToken: 'agent.turn-control',
      fullAccess: false,
    }
  }
  if (category === 'read-only') {
    return {
      category,
      label: zh ? '只读' : 'Read only',
      iconToken: 'content.files',
      fullAccess: false,
    }
  }
  return {
    category: 'custom',
    label: fullAccess
      ? (zh ? '自定义 · 完整访问' : 'Custom · Full access')
      : (zh ? '自定义' : 'Custom'),
    iconToken: fullAccess ? 'status.warning' : 'settings',
    fullAccess,
  }
}

export function executionChoiceDisplay(choice: SessionExecutionChoice, zh: boolean): ExecutionChoiceDisplay {
  const elevated = choice.scope === 'full-access'
  const detailParts = [
    `${zh ? '范围' : 'Scope'}: ${executionScopeLabel(choice.scope, zh)}`,
    `${zh ? '审批' : 'Approval'}: ${executionApprovalLabel(choice.approval, zh)}`,
    `${zh ? '审查' : 'Reviewer'}: ${executionReviewerLabel(choice.reviewer, zh)}`,
    ...(choice.networkAccess === undefined
      ? []
      : [`${zh ? '网络' : 'Network'}: ${choice.networkAccess ? (zh ? '允许' : 'Allowed') : (zh ? '禁止' : 'Denied')}`]),
  ]
  const detail = detailParts.join(' · ')
  switch (choice.labelKind) {
    case 'ask-user':
      return {
        title: zh ? '请求批准' : 'Ask for approval',
        description: zh
          ? '编辑外部文件和使用互联网时始终询问'
          : 'Always ask before editing external files or accessing the internet',
        detail,
        iconToken: 'agent.turn-control',
        elevated,
      }
    case 'ask-reviewer':
      return {
        title: zh ? '帮我批准' : 'Approve for me',
        description: zh
          ? '仅对检测到的风险操作请求批准'
          : 'Only request approval for detected risky actions',
        detail,
        iconToken: 'control.check',
        elevated,
      }
    case 'full-access':
      return {
        title: zh ? '完全访问权限' : 'Full access',
        description: zh
          ? '可不受限制地访问互联网和你电脑上的任何文件'
          : 'Unrestricted access to the internet and any file on your computer',
        detail,
        iconToken: 'status.warning',
        elevated: true,
      }
    case 'read-only':
      return {
        title: zh ? '只读' : 'Read only',
        description: zh
          ? '仅允许读取文件，不允许直接写入或修改'
          : 'Read files only without direct file modification',
        detail,
        iconToken: 'content.files',
        elevated,
      }
    case 'custom':
      return {
        title: zh ? '自定义 (config.toml)' : 'Custom (config.toml)',
        description: zh
          ? '使用配置文件中定义的执行与审批权限'
          : 'Use permissions defined in your configuration file',
        detail,
        iconToken: elevated ? 'status.warning' : 'settings',
        elevated,
      }
  }
}
