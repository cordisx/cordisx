import { parseChatExecutionSettings } from '../chat-execution-settings.js'
import { CHANNEL_REPLY_MODES, type ChannelAutoReplyMode } from '../launcher/channel-reply-routing.js'
import type { MeshChannelConversationKind } from './channel-chat-types.js'

export type MeshChannelTaskRuntime = 'codex' | 'claude-code' | 'agy' | 'dsh'
export type MeshChannelDispatchMode = 'direct' | 'coordinator'
export type MeshChannelGroupReception = 'all' | 'mentions'

export interface MeshChannelConversationSettingsBinding {
  readonly bound: boolean
  readonly bindingId?: string
  readonly sessionId?: string
  readonly mode?: 'listen' | 'deliver'
  readonly autoReply?: boolean
  readonly replyMode?: string
  readonly replyFallbackMode?: string
  readonly role?: MeshChannelDispatchMode
}

export interface MeshChannelConversationTaskValues {
  readonly runtime?: string
  readonly providerId?: string
  readonly model?: string
  readonly effort?: string
  readonly fast?: boolean
  readonly projectId?: string
}

export interface MeshChannelConversationContinuationEffective {
  readonly enabled: boolean
  readonly thresholdRatio: number
  readonly reserveTokens?: number
}

export interface MeshChannelConversationContinuationOverride {
  readonly enabled?: boolean
  readonly thresholdRatio?: number
  readonly reserveTokens?: number
}

export interface MeshChannelConversationContinuationDefaults {
  readonly enabled: boolean
  readonly thresholdRatio: number
}

export interface MeshChannelConversationPolicyEffective {
  readonly autoReply?: boolean
  readonly replyMode?: string
  readonly dispatchMode?: MeshChannelDispatchMode
  readonly wakePrefixes?: readonly string[]
  readonly groupReception?: MeshChannelGroupReception
}

export interface MeshChannelConversationPolicyOverride {
  readonly autoReply?: boolean
  readonly replyMode?: string
  readonly dispatchMode?: MeshChannelDispatchMode
  readonly wakePrefixes?: readonly string[]
}

export interface MeshChannelConversationCatalogRuntime {
  readonly id: string
  readonly label: string
  readonly available: boolean
}

export interface MeshChannelConversationCatalogProvider {
  readonly providerId: string
  readonly displayName: string
  readonly runtimeId?: string
  readonly serviceId?: string
  readonly serviceLabel?: string
}

export interface MeshChannelConversationCatalogModel {
  readonly id: string
  readonly providerId: string
  readonly displayName?: string
  readonly runtimeId?: string
  readonly effortLevels?: readonly string[]
  readonly supportsFast?: boolean
}

export interface MeshChannelConversationSettingsCatalog {
  readonly runtimes: readonly MeshChannelConversationCatalogRuntime[]
  readonly providers: readonly MeshChannelConversationCatalogProvider[]
  readonly models: readonly MeshChannelConversationCatalogModel[]
}

export interface MeshChannelConversationSettingsData {
  readonly nodeId: string
  readonly connectionToken: string
  readonly conversationId: string
  readonly binding: MeshChannelConversationSettingsBinding
  readonly task: {
    readonly effective: MeshChannelConversationTaskValues
    readonly override: MeshChannelConversationTaskValues
    readonly defaults: MeshChannelConversationTaskValues
  }
  readonly continuation: {
    readonly effective: MeshChannelConversationContinuationEffective
    readonly override: MeshChannelConversationContinuationOverride
    readonly defaults: MeshChannelConversationContinuationDefaults
  }
  readonly policy: {
    readonly effective: MeshChannelConversationPolicyEffective
    readonly override: MeshChannelConversationPolicyOverride
  }
  readonly catalog: MeshChannelConversationSettingsCatalog
}

export type MeshChannelConversationSettingsResponse =
  | ({ readonly ok: true } & MeshChannelConversationSettingsData)
  | {
    readonly ok: false
    readonly code?: string
    readonly error?: string
    readonly message?: string
  }

export interface MeshChannelConversationSettingsTaskPatch {
  readonly runtime?: MeshChannelTaskRuntime | null
  readonly providerId?: string | null
  readonly model?: string | null
  readonly effort?: string | null
  readonly fast?: boolean | null
  readonly projectId?: string | null
}

export interface MeshChannelConversationSettingsContinuationPatch {
  readonly enabled?: boolean | null
  readonly thresholdRatio?: number | null
  readonly reserveTokens?: number | null
}

export interface MeshChannelConversationSettingsPolicyPatch {
  readonly autoReply?: boolean | null
  readonly replyMode?: ChannelAutoReplyMode | null
  readonly dispatchMode?: MeshChannelDispatchMode | null
  readonly wakePrefixes?: readonly string[] | null
}

export interface MeshChannelConversationSettingsPatchRequest {
  readonly kind?: MeshChannelConversationKind
  readonly task?: MeshChannelConversationSettingsTaskPatch
  readonly continuation?: MeshChannelConversationSettingsContinuationPatch
  readonly policy?: MeshChannelConversationSettingsPolicyPatch
}

const VALID_KINDS = new Set<MeshChannelConversationKind>(['group', 'direct', 'broadcast'])
const VALID_RUNTIMES = new Set<MeshChannelTaskRuntime>(['codex', 'claude-code', 'agy', 'dsh'])
const VALID_REPLY_MODES = new Set<string>([...CHANNEL_REPLY_MODES, 'agent'])
const VALID_DISPATCH_MODES = new Set<MeshChannelDispatchMode>(['direct', 'coordinator'])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const MESH_ENVELOPE_KEYS = new Set(['zoneId', 'viaNodeId', 'targetNodeId', 'delegatedRoute', 'assertion'])
const PATCH_TOP_KEYS = new Set(['kind', 'task', 'continuation', 'policy'])
const TASK_PATCH_KEYS = new Set(['runtime', 'providerId', 'model', 'effort', 'fast', 'projectId'])
const CONTINUATION_PATCH_KEYS = new Set(['enabled', 'thresholdRatio', 'reserveTokens'])
const POLICY_PATCH_KEYS = new Set(['autoReply', 'replyMode', 'dispatchMode', 'wakePrefixes'])

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function boundedLine(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return undefined
  return trimmed
}

export function parseMeshChannelSettingsQuery(searchParams: URLSearchParams | undefined): {
  readonly ok: true
  readonly kind?: MeshChannelConversationKind
} | { readonly ok: false; readonly message: string } {
  const rawKind = searchParams?.get('kind')?.trim()
  if (!rawKind) return { ok: true }
  if (!VALID_KINDS.has(rawKind as MeshChannelConversationKind)) {
    return { ok: false, message: 'kind must be group, direct, or broadcast' }
  }
  return { ok: true, kind: rawKind as MeshChannelConversationKind }
}

export function parseMeshChannelSettingsPatchBody(body: Record<string, unknown>): {
  readonly ok: true
  readonly data: MeshChannelConversationSettingsPatchRequest
} | { readonly ok: false; readonly code: string; readonly message: string } {
  for (const key of Object.keys(body)) {
    if (!PATCH_TOP_KEYS.has(key) && !MESH_ENVELOPE_KEYS.has(key)) {
      return { ok: false, code: 'INVALID_REQUEST', message: `Unknown field "${key}"` }
    }
  }

  let kind: MeshChannelConversationKind | undefined
  if (body.kind !== undefined) {
    if (typeof body.kind !== 'string' || !VALID_KINDS.has(body.kind.trim() as MeshChannelConversationKind)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'kind must be group, direct, or broadcast' }
    }
    kind = body.kind.trim() as MeshChannelConversationKind
  }

  let task: MeshChannelConversationSettingsTaskPatch | undefined
  if (body.task !== undefined) {
    const rec = asObject(body.task)
    if (!rec) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'task must be an object' }
    }
    for (const key of Object.keys(rec)) {
      if (!TASK_PATCH_KEYS.has(key)) {
        return { ok: false, code: 'INVALID_REQUEST', message: `Unknown task field "${key}"` }
      }
    }
    const parsedTask: Record<string, string | boolean | null> = {}
    if (rec.runtime !== undefined) {
      if (rec.runtime === null) {
        parsedTask.runtime = null
      } else if (typeof rec.runtime === 'string' && VALID_RUNTIMES.has(rec.runtime as MeshChannelTaskRuntime)) {
        parsedTask.runtime = rec.runtime
      } else {
        return { ok: false, code: 'INVALID_REQUEST', message: 'task.runtime must be codex, claude-code, agy, or dsh' }
      }
    }
    for (const [field, maxLen] of [['providerId', 128], ['model', 512], ['projectId', 512]] as const) {
      const value = rec[field]
      if (value === undefined) continue
      if (value === null) {
        parsedTask[field] = null
      } else {
        const text = boundedLine(value, maxLen)
        if (!text) {
          return { ok: false, code: 'INVALID_REQUEST', message: `task.${field} must be a non-empty string or null` }
        }
        parsedTask[field] = text
      }
    }
    if (rec.effort !== undefined) {
      if (rec.effort === null) {
        parsedTask.effort = null
      } else {
        const effort = boundedLine(rec.effort, 64)
        if (!effort) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'task.effort must be a valid effort or null' }
        }
        try {
          parseChatExecutionSettings({ effort })
        } catch {
          return { ok: false, code: 'INVALID_REQUEST', message: `Invalid task.effort "${effort}"` }
        }
        parsedTask.effort = effort
      }
    }
    if (rec.fast !== undefined) {
      if (rec.fast === null) {
        parsedTask.fast = null
      } else if (typeof rec.fast === 'boolean') {
        parsedTask.fast = rec.fast
      } else {
        return { ok: false, code: 'INVALID_REQUEST', message: 'task.fast must be a boolean or null' }
      }
    }
    task = parsedTask as MeshChannelConversationSettingsTaskPatch
  }

  let continuation: MeshChannelConversationSettingsContinuationPatch | undefined
  if (body.continuation !== undefined) {
    const rec = asObject(body.continuation)
    if (!rec) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'continuation must be an object' }
    }
    for (const key of Object.keys(rec)) {
      if (!CONTINUATION_PATCH_KEYS.has(key)) {
        return { ok: false, code: 'INVALID_REQUEST', message: `Unknown continuation field "${key}"` }
      }
    }
    const parsedCont: Record<string, boolean | number | null> = {}
    if (rec.enabled !== undefined) {
      if (rec.enabled === null) {
        parsedCont.enabled = null
      } else if (typeof rec.enabled === 'boolean') {
        parsedCont.enabled = rec.enabled
      } else {
        return { ok: false, code: 'INVALID_REQUEST', message: 'continuation.enabled must be a boolean or null' }
      }
    }
    if (rec.thresholdRatio !== undefined) {
      if (rec.thresholdRatio === null) {
        parsedCont.thresholdRatio = null
      } else if (
        typeof rec.thresholdRatio === 'number'
        && Number.isFinite(rec.thresholdRatio)
        && rec.thresholdRatio > 0
        && rec.thresholdRatio <= 0.95
      ) {
        parsedCont.thresholdRatio = rec.thresholdRatio
      } else {
        return {
          ok: false,
          code: 'INVALID_REQUEST',
          message: 'continuation.thresholdRatio must be a number in (0, 0.95] or null',
        }
      }
    }
    if (rec.reserveTokens !== undefined) {
      if (rec.reserveTokens === null) {
        parsedCont.reserveTokens = null
      } else if (
        typeof rec.reserveTokens === 'number'
        && Number.isSafeInteger(rec.reserveTokens)
        && rec.reserveTokens >= 0
      ) {
        parsedCont.reserveTokens = rec.reserveTokens
      } else {
        return {
          ok: false,
          code: 'INVALID_REQUEST',
          message: 'continuation.reserveTokens must be an integer >= 0 or null',
        }
      }
    }
    continuation = parsedCont as MeshChannelConversationSettingsContinuationPatch
  }

  let policy: MeshChannelConversationSettingsPolicyPatch | undefined
  if (body.policy !== undefined) {
    const rec = asObject(body.policy)
    if (!rec) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'policy must be an object' }
    }
    for (const key of Object.keys(rec)) {
      if (!POLICY_PATCH_KEYS.has(key)) {
        return { ok: false, code: 'INVALID_REQUEST', message: `Unknown policy field "${key}"` }
      }
    }
    const parsedPolicy: Record<string, boolean | string | readonly string[] | null> = {}
    if (rec.autoReply !== undefined) {
      if (rec.autoReply === null) {
        parsedPolicy.autoReply = null
      } else if (typeof rec.autoReply === 'boolean') {
        parsedPolicy.autoReply = rec.autoReply
      } else {
        return { ok: false, code: 'INVALID_REQUEST', message: 'policy.autoReply must be a boolean or null' }
      }
    }
    if (rec.replyMode !== undefined) {
      if (rec.replyMode === null) {
        parsedPolicy.replyMode = null
      } else if (typeof rec.replyMode === 'string' && VALID_REPLY_MODES.has(rec.replyMode)) {
        parsedPolicy.replyMode = rec.replyMode
      } else {
        return {
          ok: false,
          code: 'INVALID_REQUEST',
          message: 'policy.replyMode must be agent, conversation, reply, thread, none, or null',
        }
      }
    }
    if (rec.dispatchMode !== undefined) {
      if (rec.dispatchMode === null) {
        parsedPolicy.dispatchMode = null
      } else if (
        typeof rec.dispatchMode === 'string' && VALID_DISPATCH_MODES.has(rec.dispatchMode as MeshChannelDispatchMode)
      ) {
        parsedPolicy.dispatchMode = rec.dispatchMode
      } else {
        return {
          ok: false,
          code: 'INVALID_REQUEST',
          message: 'policy.dispatchMode must be direct, coordinator, or null',
        }
      }
    }
    if (rec.wakePrefixes !== undefined) {
      if (rec.wakePrefixes === null) {
        parsedPolicy.wakePrefixes = null
      } else if (Array.isArray(rec.wakePrefixes)) {
        if (rec.wakePrefixes.length > 32) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'policy.wakePrefixes may contain at most 32 entries' }
        }
        const prefixes: string[] = []
        const seen = new Set<string>()
        for (const item of rec.wakePrefixes) {
          const text = boundedLine(item, 128)
          if (!text || seen.has(text)) {
            return {
              ok: false,
              code: 'INVALID_REQUEST',
              message: 'policy.wakePrefixes must contain unique non-empty strings',
            }
          }
          seen.add(text)
          prefixes.push(text)
        }
        parsedPolicy.wakePrefixes = prefixes
      } else {
        return { ok: false, code: 'INVALID_REQUEST', message: 'policy.wakePrefixes must be a string array or null' }
      }
    }
    policy = parsedPolicy as MeshChannelConversationSettingsPolicyPatch
  }

  if (task === undefined && continuation === undefined && policy === undefined) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: 'At least one of task, continuation, or policy is required',
    }
  }

  return {
    ok: true,
    data: {
      ...(kind !== undefined ? { kind } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(continuation !== undefined ? { continuation } : {}),
      ...(policy !== undefined ? { policy } : {}),
    },
  }
}

function sanitizeTaskValues(raw: unknown): MeshChannelConversationTaskValues {
  const rec = asObject(raw)
  if (!rec) return {}
  const runtime = boundedLine(rec.runtime, 64)
  const providerId = boundedLine(rec.providerId, 128)
  const model = boundedLine(rec.model, 512)
  const effort = boundedLine(rec.effort, 64)
  const projectId = boundedLine(rec.projectId, 512)
  return {
    ...(runtime !== undefined ? { runtime } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(typeof rec.fast === 'boolean' ? { fast: rec.fast } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  }
}

function sanitizeRatio(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 0.95 ? raw : fallback
}

function sanitizeReserveTokens(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
}

function sanitizeStringArray(raw: unknown, maxLen: number): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    const text = boundedLine(item, maxLen)
    if (text) out.push(text)
  }
  return out
}

export function sanitizeMeshChannelConversationSettingsResponse(
  raw: unknown,
  fallback: {
    readonly nodeId: string
    readonly connectionToken: string
    readonly conversationId: string
  },
): ({ readonly ok: true } & MeshChannelConversationSettingsData) | null {
  const rec = asObject(raw)
  if (!rec || rec.ok !== true) return null

  const bindingRec = asObject(rec.binding)
  const bound = bindingRec?.bound === true
  const bindingId = bound ? boundedLine(bindingRec?.bindingId, 256) : undefined
  const sessionId = bound ? boundedLine(bindingRec?.sessionId, 512) : undefined
  const mode = bound && (bindingRec?.mode === 'listen' || bindingRec?.mode === 'deliver')
    ? bindingRec.mode
    : undefined
  const autoReply = bound && typeof bindingRec?.autoReply === 'boolean' ? bindingRec.autoReply : undefined
  const replyMode = bound ? boundedLine(bindingRec?.replyMode, 64) : undefined
  const replyFallbackMode = bound ? boundedLine(bindingRec?.replyFallbackMode, 64) : undefined
  const role = bound && (bindingRec?.role === 'direct' || bindingRec?.role === 'coordinator')
    ? bindingRec.role
    : undefined

  const taskRec = asObject(rec.task)
  const contRec = asObject(rec.continuation)
  const contDefaultsRec = asObject(contRec?.defaults)
  const contOverrideRec = asObject(contRec?.override)
  const contEffectiveRec = asObject(contRec?.effective)
  const defaultEnabled = typeof contDefaultsRec?.enabled === 'boolean' ? contDefaultsRec.enabled : false
  const defaultRatio = sanitizeRatio(contDefaultsRec?.thresholdRatio, 0.9)

  const overrideEnabled = typeof contOverrideRec?.enabled === 'boolean' ? contOverrideRec.enabled : undefined
  const overrideRatio = typeof contOverrideRec?.thresholdRatio === 'number'
      && Number.isFinite(contOverrideRec.thresholdRatio) && contOverrideRec.thresholdRatio > 0
      && contOverrideRec.thresholdRatio <= 0.95
    ? contOverrideRec.thresholdRatio
    : undefined
  const overrideReserve = sanitizeReserveTokens(contOverrideRec?.reserveTokens)

  const effEnabled = typeof contEffectiveRec?.enabled === 'boolean' ? contEffectiveRec.enabled : defaultEnabled
  const effRatio = sanitizeRatio(contEffectiveRec?.thresholdRatio, defaultRatio)
  const effReserve = sanitizeReserveTokens(contEffectiveRec?.reserveTokens)

  const policyRec = asObject(rec.policy)
  const policyEffRec = asObject(policyRec?.effective)
  const policyOvrRec = asObject(policyRec?.override)
  const effReplyMode = boundedLine(policyEffRec?.replyMode, 64)
  const effDispatchMode = policyEffRec?.dispatchMode === 'direct' || policyEffRec?.dispatchMode === 'coordinator'
    ? policyEffRec.dispatchMode
    : undefined
  const effWakePrefixes = sanitizeStringArray(policyEffRec?.wakePrefixes, 128)
  const effGroupReception = policyEffRec?.groupReception === 'all' || policyEffRec?.groupReception === 'mentions'
    ? policyEffRec.groupReception
    : undefined

  const ovrReplyMode = boundedLine(policyOvrRec?.replyMode, 64)
  const ovrDispatchMode = policyOvrRec?.dispatchMode === 'direct' || policyOvrRec?.dispatchMode === 'coordinator'
    ? policyOvrRec.dispatchMode
    : undefined
  const ovrWakePrefixes = sanitizeStringArray(policyOvrRec?.wakePrefixes, 128)

  const catalogRec = asObject(rec.catalog)
  const runtimes: MeshChannelConversationCatalogRuntime[] = Array.isArray(catalogRec?.runtimes)
    ? catalogRec.runtimes
      .map(item => {
        const entry = asObject(item)
        const id = boundedLine(entry?.id, 64)
        const label = boundedLine(entry?.label, 128) ?? id
        if (!id || !label) return null
        return { id, label, available: entry?.available === true }
      })
      .filter((item): item is MeshChannelConversationCatalogRuntime => item !== null)
    : []

  const providers: MeshChannelConversationCatalogProvider[] = Array.isArray(catalogRec?.providers)
    ? catalogRec.providers
      .map(item => {
        const entry = asObject(item)
        const providerId = boundedLine(entry?.providerId, 128)
        const displayName = boundedLine(entry?.displayName, 240) ?? providerId
        if (!providerId || !displayName) return null
        const runtimeId = boundedLine(entry?.runtimeId, 64)
        const serviceId = boundedLine(entry?.serviceId, 128)
        const serviceLabel = boundedLine(entry?.serviceLabel, 240)
        return {
          providerId,
          displayName,
          ...(runtimeId !== undefined ? { runtimeId } : {}),
          ...(serviceId !== undefined ? { serviceId } : {}),
          ...(serviceLabel !== undefined ? { serviceLabel } : {}),
        }
      })
      .filter((item): item is MeshChannelConversationCatalogProvider => item !== null)
    : []

  const models: MeshChannelConversationCatalogModel[] = Array.isArray(catalogRec?.models)
    ? catalogRec.models
      .map(item => {
        const entry = asObject(item)
        const id = boundedLine(entry?.id, 512)
        const providerId = boundedLine(entry?.providerId, 128)
        if (!id || !providerId) return null
        const displayName = boundedLine(entry?.displayName, 240)
        const runtimeId = boundedLine(entry?.runtimeId, 64)
        const effortLevels = sanitizeStringArray(entry?.effortLevels, 64)
        return {
          id,
          providerId,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(runtimeId !== undefined ? { runtimeId } : {}),
          ...(effortLevels !== undefined && effortLevels.length > 0 ? { effortLevels } : {}),
          ...(typeof entry?.supportsFast === 'boolean' ? { supportsFast: entry.supportsFast } : {}),
        }
      })
      .filter((item): item is MeshChannelConversationCatalogModel => item !== null)
    : []

  return {
    ok: true,
    nodeId: boundedLine(rec.nodeId, 128) ?? fallback.nodeId,
    connectionToken: boundedLine(rec.connectionToken, 160) ?? fallback.connectionToken,
    conversationId: boundedLine(rec.conversationId, 256) ?? fallback.conversationId,
    binding: {
      bound,
      ...(bindingId !== undefined ? { bindingId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(autoReply !== undefined ? { autoReply } : {}),
      ...(replyMode !== undefined ? { replyMode } : {}),
      ...(replyFallbackMode !== undefined ? { replyFallbackMode } : {}),
      ...(role !== undefined ? { role } : {}),
    },
    task: {
      effective: sanitizeTaskValues(taskRec?.effective),
      override: sanitizeTaskValues(taskRec?.override),
      defaults: sanitizeTaskValues(taskRec?.defaults),
    },
    continuation: {
      effective: {
        enabled: effEnabled,
        thresholdRatio: effRatio,
        ...(effReserve !== undefined ? { reserveTokens: effReserve } : {}),
      },
      override: {
        ...(overrideEnabled !== undefined ? { enabled: overrideEnabled } : {}),
        ...(overrideRatio !== undefined ? { thresholdRatio: overrideRatio } : {}),
        ...(overrideReserve !== undefined ? { reserveTokens: overrideReserve } : {}),
      },
      defaults: {
        enabled: defaultEnabled,
        thresholdRatio: defaultRatio,
      },
    },
    policy: {
      effective: {
        ...(typeof policyEffRec?.autoReply === 'boolean' ? { autoReply: policyEffRec.autoReply } : {}),
        ...(effReplyMode !== undefined ? { replyMode: effReplyMode } : {}),
        ...(effDispatchMode !== undefined ? { dispatchMode: effDispatchMode } : {}),
        ...(effWakePrefixes !== undefined ? { wakePrefixes: effWakePrefixes } : {}),
        ...(effGroupReception !== undefined ? { groupReception: effGroupReception } : {}),
      },
      override: {
        ...(typeof policyOvrRec?.autoReply === 'boolean' ? { autoReply: policyOvrRec.autoReply } : {}),
        ...(ovrReplyMode !== undefined ? { replyMode: ovrReplyMode } : {}),
        ...(ovrDispatchMode !== undefined ? { dispatchMode: ovrDispatchMode } : {}),
        ...(ovrWakePrefixes !== undefined ? { wakePrefixes: ovrWakePrefixes } : {}),
      },
    },
    catalog: {
      runtimes,
      providers,
      models,
    },
  }
}
