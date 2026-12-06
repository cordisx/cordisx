import { type ChatExecutionSettings, observedExecutionSettings } from '../chat-execution-settings.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** A complete native resume can safely narrow an otherwise unverified legacy full-access policy. */
export function legacyNarrowNativeResume(settings: ChatExecutionSettings, params: Record<string, unknown>): boolean {
  if (params.permissions != null || params.sandbox !== 'read-only' || params.approvalPolicy !== 'on-request') {
    return false
  }
  return Object.entries(settings).every(([key, value]) => {
    if (value === undefined || value === 'inherit') return true
    if (key === 'execution') return value === 'full-access'
    if (key === 'networkAccess') return value === true
    if (key === 'approval') return value === 'never'
    return false
  })
}

/** Remove only applied overrides explicitly replaced by the native request. */
export function nativeExplicitExecution(
  settings: ChatExecutionSettings,
  params: Record<string, unknown>,
  observed: ReadonlySet<keyof ChatExecutionSettings> | undefined,
  effective: Record<string, unknown> | undefined,
  observedNamedProfile: boolean,
) {
  const remaining: Record<string, unknown> = { ...settings }
  const selected: Record<string, unknown> = {}
  const clear = new Set<keyof ChatExecutionSettings>(observed)
  const explicit = new Set<keyof ChatExecutionSettings>()
  if (observed?.has('execution') && !observedNamedProfile) selected.sandbox = effective?.sandbox
  if (observed?.has('approval')) selected.approvalPolicy = effective?.approvalPolicy
  if (observed?.has('effort')) selected.reasoningEffort = effective?.reasoningEffort
  if (observed?.has('workMode')) selected.workMode = effective?.workMode
  if (params.sandboxPolicy != null || params.permissions != null) {
    clear.add('execution')
    clear.add('networkAccess')
    explicit.add('execution')
    explicit.add('networkAccess')
    if (params.sandboxPolicy != null) selected.sandbox = params.sandboxPolicy
    else delete selected.sandbox
  }
  if (params.sandbox != null) {
    clear.add('execution')
    clear.add('networkAccess')
    explicit.add('execution')
    explicit.add('networkAccess')
    const modes: Record<string, string> = {
      'read-only': 'readOnly',
      'workspace-write': 'workspaceWrite',
      'danger-full-access': 'dangerFullAccess',
    }
    const type = modes[String(params.sandbox)]
    const networkAccess = object(params.config)['sandbox_workspace_write.network_access']
    if (type === undefined) delete selected.sandbox
    else selected.sandbox = { type, ...(typeof networkAccess === 'boolean' ? { networkAccess } : {}) }
  }
  if (params.approvalPolicy != null) {
    clear.add('approval')
    explicit.add('approval')
    selected.approvalPolicy = params.approvalPolicy
  }
  const collaboration = object(params.collaborationMode)
  const reasoning = object(collaboration.settings).reasoning_effort ?? params.effort
  if (reasoning != null) {
    clear.add('effort')
    explicit.add('effort')
    selected.reasoningEffort = reasoning
  }
  if (collaboration.mode != null) {
    clear.add('workMode')
    explicit.add('workMode')
    selected.workMode = collaboration.mode
  }
  for (const field of explicit) delete remaining[field]
  const values: Record<string, unknown> = {
    ...observedExecutionSettings(selected),
    ...(object(selected.sandbox).type === 'dangerFullAccess' ? { networkAccess: true } : {}),
  }
  for (const field of clear) if (remaining[field] !== undefined && !explicit.has(field)) delete values[field]
  return { remaining: remaining as ChatExecutionSettings, clear: [...clear], values: values as ChatExecutionSettings }
}
