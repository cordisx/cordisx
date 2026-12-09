export interface RuntimeDefaultExecutionPolicy {
  readonly scope: 'read-only' | 'workspace-write' | 'full-access' | 'custom'
  readonly approval: 'untrusted' | 'on-request' | 'on-failure' | 'never' | 'custom'
  readonly reviewer?: 'user' | 'auto-review' | 'guardian'
  readonly networkAccess?: boolean
}

export const PLATFORM_DEFAULT_EXECUTION_POLICY: RuntimeDefaultExecutionPolicy = Object.freeze({
  scope: 'workspace-write',
  approval: 'on-request',
  reviewer: 'user',
})

const VALID_SCOPES = new Set<string>(['read-only', 'workspace-write', 'full-access', 'custom'])
const VALID_APPROVALS = new Set<string>(['untrusted', 'on-request', 'on-failure', 'never', 'custom'])
const VALID_REVIEWERS = new Set<string>(['user', 'auto-review', 'guardian'])

export function isValidRuntimeDefaultExecutionPolicy(value: unknown): value is RuntimeDefaultExecutionPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!Object.keys(record).every(key => ['scope', 'approval', 'reviewer', 'networkAccess'].includes(key))) {
    return false
  }
  if (typeof record.scope !== 'string' || !VALID_SCOPES.has(record.scope)) return false
  if (typeof record.approval !== 'string' || !VALID_APPROVALS.has(record.approval)) return false
  if (record.reviewer !== undefined && (typeof record.reviewer !== 'string' || !VALID_REVIEWERS.has(record.reviewer))) {
    return false
  }
  if (record.networkAccess !== undefined && typeof record.networkAccess !== 'boolean') return false
  return true
}
