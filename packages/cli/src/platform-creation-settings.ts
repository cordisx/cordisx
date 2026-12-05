import type { PlatformCreationSettingsV1 as CordisXCreationSettingsV1 } from '@cordisx/protocol/platform-creation-settings/v1'
import type { PlatformModelChangeV1 as ConfigureIdleModelV1 } from '@cordisx/protocol/platform-model-change/v1'
import type { PlatformCreationSettingsV2, PlatformFastModeChangeV1 } from '@cordisx/protocol/platform-fast-mode/v1'
export type { ConfigureIdleModelV1, CordisXCreationSettingsV1, PlatformCreationSettingsV2, PlatformFastModeChangeV1 }
export type CordisXCreationSettings = CordisXCreationSettingsV1 | PlatformCreationSettingsV2
export interface HostMcpReviewEntry {
  readonly name: string
  readonly transport: 'stdio' | 'http' | 'unknown'
  readonly disabled: boolean
  readonly connected: boolean
  readonly catalogComplete: boolean
  readonly tools: readonly string[]
}
const serverName = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(s)
const toolName = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/u.test(s)
export function validCreationSettings(value: unknown): value is CordisXCreationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  const fast = v.contract === 'cordisx.platform-creation-settings/v2' && v.schemaVersion === 2
    && typeof v.fastMode === 'boolean'
  if (
    !Object.keys(v).every(k =>
      ['contract', 'schemaVersion', 'reasoningEffort', 'disableMcp', 'reviewMcp', 'disableTools'].includes(k)
      || (fast && k === 'fastMode')
    )
    || (!fast && (v.contract !== 'cordisx.platform-creation-settings/v1' || v.schemaVersion !== 1))
    || (!fast && v.reasoningEffort === undefined && v.disableMcp === undefined && v.reviewMcp === undefined
      && v.disableTools === undefined)
  ) return false
  if (
    v.reasoningEffort !== undefined
    && (typeof v.reasoningEffort !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(v.reasoningEffort))
  ) return false
  if (
    v.reviewMcp !== undefined && (v.reviewMcp !== true || v.disableTools !== undefined || v.disableMcp !== undefined)
  ) return false
  if (v.disableTools !== undefined) {
    if (
      !Array.isArray(v.disableTools) || !v.disableTools.length || v.disableTools.length > 64
      || v.disableMcp === 'configured'
    ) return false
    const ids = new Set<string>()
    for (const value of v.disableTools) {
      if (
        !value || typeof value !== 'object' || !Object.keys(value).every(k => k === 'server' || k === 'tools')
        || !serverName(value.server) || ids.has(value.server) || !Array.isArray(value.tools) || !value.tools.length
        || value.tools.length > 128 || !value.tools.every(toolName) || new Set(value.tools).size !== value.tools.length
        || Array.isArray(v.disableMcp) && v.disableMcp.includes(value.server)
      ) return false
      ids.add(value.server)
    }
  }
  const disabled = v.disableMcp
  return disabled === undefined || disabled === 'configured'
    || (Array.isArray(disabled) && disabled.length > 0 && disabled.length <= 64
      && disabled.every(s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(s))
      && new Set(disabled).size === disabled.length)
}

export function supportsCreationSettings(features: readonly string[] | undefined, settings: CordisXCreationSettings) {
  return features?.includes('creation-settings/v1') === true
    && (settings.schemaVersion !== 2 || features.includes('fast-mode/v1'))
    && (!settings.reasoningEffort || features.includes('reasoning-effort/' + settings.reasoningEffort))
    && (!settings.reviewMcp || features.includes('review-mcp/v1'))
    && (!settings.disableTools || features.includes('restrict-mcp-tools/v1'))
    && (!settings.disableMcp || features.includes('restrict-configured-mcp/v1'))
}

/** The intermediate status travels only with a creation response, never with a catalog summary. */
export function completedCreation<T extends object>(value: T, requested?: CordisXCreationSettings) {
  const { creationSettingsStatus, ...session } = value as T & { creationSettingsStatus?: unknown }
  return {
    status: 'created' as const,
    session: session as T,
    ...(requested
      ? { settingsStatus: creationSettingsStatus === 'applied' ? 'applied' as const : 'unconfirmed' as const }
      : {}),
  }
}

export function isConfigureIdleModel(v: unknown): v is ConfigureIdleModelV1 {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const row = v as Record<string, unknown>, session = row.session as Record<string, unknown> | undefined
  const id = (s: unknown) => typeof s === 'string' && s.trim().length > 0 && s.length <= 512 && !/[\p{Cc}]/u.test(s)
  return Object.keys(row).every(k => ['action', 'session', 'expectedModelId', 'modelId', 'effort'].includes(k))
    && row.action === 'configure-model-v1' && !!session
    && Object.keys(session).every(k => k === 'providerId' || k === 'remoteSessionId')
    && id(session.providerId) && id(session.remoteSessionId) && id(row.expectedModelId) && id(row.modelId)
    && (row.effort === undefined || typeof row.effort === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(row.effort))
}

export function isFastModeChange(value: unknown): value is PlatformFastModeChangeV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return row.action === 'configure-fast-mode-v1' && typeof row.fastMode === 'boolean'
    && Object.keys(row).every(key => ['action', 'session', 'expectedModelId', 'fastMode'].includes(key))
    && isConfigureIdleModel({
      action: 'configure-model-v1',
      session: row.session,
      modelId: row.expectedModelId,
      expectedModelId: row.expectedModelId,
    })
}
