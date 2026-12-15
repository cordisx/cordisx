export const PANE_CONTROL_SCHEMA_VERSION = 'cordisx.pane-control/v1' as const
export const PANE_CONTROL_API_PREFIX = '/api/pane-control' as const
export const PANE_CONTROL_STREAM_PATH = '/api/pane-control/stream' as const
export const PANE_CONTROL_COMMANDS_PATH = '/api/pane-control/commands' as const
export const PANE_CONTROL_STATE_PATH = '/api/pane-control/state' as const

export const PANE_CONTROL_ACTIONS = ['open', 'focus', 'close', 'update'] as const
export type PaneControlAction = typeof PANE_CONTROL_ACTIONS[number]

export const PANE_CONTROL_SCOPES = ['conversation', 'global'] as const
export type PaneControlScope = typeof PANE_CONTROL_SCOPES[number]

export interface PaneControlIssuer {
  readonly accountId: string
  readonly displayName?: string
}

export interface PaneControlCommand {
  readonly schemaVersion: typeof PANE_CONTROL_SCHEMA_VERSION
  readonly commandId: string
  readonly ts: string
  readonly action: PaneControlAction
  readonly conversationId?: string
  readonly paneId?: string
  readonly type?: string
  readonly title?: string
  readonly targetNodeId?: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly scope?: PaneControlScope
  readonly pin?: boolean
  readonly issuedBy?: PaneControlIssuer
}

export interface PaneControlCommandInput {
  readonly action: PaneControlAction
  readonly conversationId?: string
  readonly paneId?: string
  readonly type?: string
  readonly title?: string
  readonly targetNodeId?: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly scope?: PaneControlScope
  readonly pin?: boolean
  readonly targetAccountId?: string
}

export interface PaneStateItem {
  readonly paneId: string
  readonly type: string
  readonly title?: string
  readonly conversationId?: string
  readonly targetNodeId?: string
  readonly scope?: PaneControlScope
  readonly active?: boolean
  readonly pinned?: boolean
  readonly params?: Readonly<Record<string, unknown>>
  readonly updatedAt?: string
}

export interface PaneStateSyncInput {
  readonly clientId?: string
  readonly conversationId?: string
  readonly activePaneId?: string
  readonly dockOpen?: boolean
  readonly panes: readonly PaneStateItem[]
}

export interface PaneStateSnapshot {
  readonly clientId: string
  readonly accountId: string
  readonly conversationId?: string
  readonly activePaneId?: string
  readonly dockOpen?: boolean
  readonly panes: readonly PaneStateItem[]
  readonly updatedAt: string
}

export interface PaneStateQueryResponse {
  readonly schemaVersion: typeof PANE_CONTROL_SCHEMA_VERSION
  readonly ok: true
  readonly conversationId?: string
  readonly connectedClients: number
  readonly panes: readonly PaneStateItem[]
  readonly snapshots: readonly PaneStateSnapshot[]
}

export interface PaneCommandDispatchResponse {
  readonly schemaVersion: typeof PANE_CONTROL_SCHEMA_VERSION
  readonly ok: true
  readonly commandId: string
  readonly deliveredClients: number
  readonly command: PaneControlCommand
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string; readonly message: string }

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const SAFE_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_ID_LENGTH = 256
const MAX_TITLE_LENGTH = 256
const MAX_PANES_PER_SNAPSHOT = 64
const MAX_PARAMS_BYTES = 32_768
const MAX_PARAMS_DEPTH = 6
const MAX_PARAMS_KEYS = 64

export function isValidPaneControlAction(value: unknown): value is PaneControlAction {
  return typeof value === 'string' && (PANE_CONTROL_ACTIONS as readonly string[]).includes(value)
}

export function isValidPaneControlScope(value: unknown): value is PaneControlScope {
  return value === 'conversation' || value === 'global'
}

function readOptionalSafeString(
  raw: unknown,
  field: string,
  maxLength: number,
): ValidationResult<string | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'INVALID_REQUEST', message: `${field} must be a string` }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  if (trimmed.length > maxLength || CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      error: 'INVALID_REQUEST',
      message: `${field} contains invalid characters or exceeds ${maxLength} chars`,
    }
  }
  return { ok: true, value: trimmed }
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > MAX_PARAMS_DEPTH) {
    throw new Error('params nesting depth exceeds limit')
  }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('params contains non-finite number')
    return value
  }
  if (typeof value === 'string') {
    if (value.length > 8192) throw new Error('params string exceeds max length')
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_PARAMS_KEYS) throw new Error('params array exceeds max length')
    return value.map(item => sanitizeJsonValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > MAX_PARAMS_KEYS) throw new Error('params object exceeds max keys')
    const out: Record<string, unknown> = {}
    for (const [key, val] of entries) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`forbidden params key: ${key}`)
      if (val === undefined) continue
      out[key] = sanitizeJsonValue(val, depth + 1)
    }
    return out
  }
  throw new Error('params contains unsupported value type')
}

export function sanitizePaneParams(
  raw: unknown,
): ValidationResult<Readonly<Record<string, unknown>> | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'INVALID_REQUEST', message: 'params must be a JSON object' }
  }
  try {
    const cleaned = sanitizeJsonValue(raw, 0) as Record<string, unknown>
    if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') > MAX_PARAMS_BYTES) {
      return {
        ok: false,
        error: 'INVALID_REQUEST',
        message: `params exceeds ${MAX_PARAMS_BYTES} bytes`,
      }
    }
    return { ok: true, value: cleaned }
  } catch (error) {
    return {
      ok: false,
      error: 'INVALID_REQUEST',
      message: error instanceof Error ? error.message : 'Invalid params object',
    }
  }
}

export function parsePaneControlCommandInput(raw: unknown): ValidationResult<PaneControlCommandInput> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'INVALID_REQUEST', message: 'Request body must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  if (!isValidPaneControlAction(obj.action)) {
    return {
      ok: false,
      error: 'INVALID_REQUEST',
      message: `action must be one of: ${PANE_CONTROL_ACTIONS.join(', ')}`,
    }
  }

  const conversationId = readOptionalSafeString(obj.conversationId, 'conversationId', MAX_ID_LENGTH)
  if (!conversationId.ok) return conversationId
  const paneId = readOptionalSafeString(obj.paneId, 'paneId', MAX_ID_LENGTH)
  if (!paneId.ok) return paneId
  const type = readOptionalSafeString(obj.type, 'type', 128)
  if (!type.ok) return type
  if (type.value !== undefined && !SAFE_TYPE_RE.test(type.value)) {
    return { ok: false, error: 'INVALID_REQUEST', message: `Invalid pane type "${type.value}"` }
  }
  const title = readOptionalSafeString(obj.title, 'title', MAX_TITLE_LENGTH)
  if (!title.ok) return title
  const targetNodeId = readOptionalSafeString(obj.targetNodeId, 'targetNodeId', MAX_ID_LENGTH)
  if (!targetNodeId.ok) return targetNodeId
  const targetAccountId = readOptionalSafeString(obj.targetAccountId, 'targetAccountId', MAX_ID_LENGTH)
  if (!targetAccountId.ok) return targetAccountId

  let scope: PaneControlScope | undefined
  if (obj.scope !== undefined && obj.scope !== null && obj.scope !== '') {
    if (!isValidPaneControlScope(obj.scope)) {
      return { ok: false, error: 'INVALID_REQUEST', message: 'scope must be "conversation" or "global"' }
    }
    scope = obj.scope
  }

  let pin: boolean | undefined
  if (obj.pin !== undefined) {
    if (typeof obj.pin !== 'boolean') {
      return { ok: false, error: 'INVALID_REQUEST', message: 'pin must be a boolean' }
    }
    pin = obj.pin
    if (pin && scope === undefined) {
      scope = 'global'
    }
  }

  const params = sanitizePaneParams(obj.params)
  if (!params.ok) return params

  if (obj.action === 'open' && !type.value) {
    return { ok: false, error: 'INVALID_REQUEST', message: 'type is required when action is "open"' }
  }
  if ((obj.action === 'focus' || obj.action === 'close' || obj.action === 'update') && !paneId.value) {
    return { ok: false, error: 'INVALID_REQUEST', message: `paneId is required when action is "${obj.action}"` }
  }

  return {
    ok: true,
    value: {
      action: obj.action,
      ...(conversationId.value !== undefined ? { conversationId: conversationId.value } : {}),
      ...(paneId.value !== undefined ? { paneId: paneId.value } : {}),
      ...(type.value !== undefined ? { type: type.value } : {}),
      ...(title.value !== undefined ? { title: title.value } : {}),
      ...(targetNodeId.value !== undefined ? { targetNodeId: targetNodeId.value } : {}),
      ...(params.value !== undefined ? { params: params.value } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(pin !== undefined ? { pin } : {}),
      ...(targetAccountId.value !== undefined ? { targetAccountId: targetAccountId.value } : {}),
    },
  }
}

export function parsePaneStateSyncInput(raw: unknown): ValidationResult<PaneStateSyncInput> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'INVALID_REQUEST', message: 'Request body must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  const clientId = readOptionalSafeString(obj.clientId, 'clientId', MAX_ID_LENGTH)
  if (!clientId.ok) return clientId
  const conversationId = readOptionalSafeString(obj.conversationId, 'conversationId', MAX_ID_LENGTH)
  if (!conversationId.ok) return conversationId
  const activePaneId = readOptionalSafeString(obj.activePaneId, 'activePaneId', MAX_ID_LENGTH)
  if (!activePaneId.ok) return activePaneId
  const rawDockOpen = obj.dockOpen !== undefined ? obj.dockOpen : obj.open
  if (rawDockOpen !== undefined && typeof rawDockOpen !== 'boolean') {
    return { ok: false, error: 'INVALID_REQUEST', message: 'dockOpen must be a boolean' }
  }
  if (!Array.isArray(obj.panes)) {
    return { ok: false, error: 'INVALID_REQUEST', message: 'panes must be an array' }
  }
  if (obj.panes.length > MAX_PANES_PER_SNAPSHOT) {
    return {
      ok: false,
      error: 'INVALID_REQUEST',
      message: `panes cannot exceed ${MAX_PANES_PER_SNAPSHOT} entries`,
    }
  }

  const panes: PaneStateItem[] = []
  for (let i = 0; i < obj.panes.length; i += 1) {
    const entry = obj.panes[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'INVALID_REQUEST', message: `panes[${i}] must be an object` }
    }
    const rec = entry as Record<string, unknown>
    const paneId = readOptionalSafeString(rec.paneId ?? rec.id, `panes[${i}].paneId`, MAX_ID_LENGTH)
    if (!paneId.ok) return paneId
    if (!paneId.value) {
      return { ok: false, error: 'INVALID_REQUEST', message: `panes[${i}].paneId is required` }
    }
    const type = readOptionalSafeString(rec.type, `panes[${i}].type`, 128)
    if (!type.ok) return type
    if (!type.value || !SAFE_TYPE_RE.test(type.value)) {
      return { ok: false, error: 'INVALID_REQUEST', message: `panes[${i}].type is invalid` }
    }
    const title = readOptionalSafeString(rec.title, `panes[${i}].title`, MAX_TITLE_LENGTH)
    if (!title.ok) return title
    const itemConvId = readOptionalSafeString(rec.conversationId, `panes[${i}].conversationId`, MAX_ID_LENGTH)
    if (!itemConvId.ok) return itemConvId
    const targetNodeId = readOptionalSafeString(rec.targetNodeId, `panes[${i}].targetNodeId`, MAX_ID_LENGTH)
    if (!targetNodeId.ok) return targetNodeId
    const updatedAt = readOptionalSafeString(rec.updatedAt, `panes[${i}].updatedAt`, 64)
    if (!updatedAt.ok) return updatedAt
    let scope: PaneControlScope | undefined
    if (rec.scope !== undefined && rec.scope !== null && rec.scope !== '') {
      if (!isValidPaneControlScope(rec.scope)) {
        return { ok: false, error: 'INVALID_REQUEST', message: `panes[${i}].scope must be "conversation" or "global"` }
      }
      scope = rec.scope
    }
    const params = sanitizePaneParams(rec.params)
    if (!params.ok) return params

    panes.push({
      paneId: paneId.value,
      type: type.value,
      ...(title.value !== undefined ? { title: title.value } : {}),
      ...(itemConvId.value !== undefined ? { conversationId: itemConvId.value } : {}),
      ...(targetNodeId.value !== undefined ? { targetNodeId: targetNodeId.value } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(typeof rec.active === 'boolean' ? { active: rec.active } : {}),
      ...(typeof rec.pinned === 'boolean' ? { pinned: rec.pinned } : {}),
      ...(params.value !== undefined ? { params: params.value } : {}),
      ...(updatedAt.value !== undefined ? { updatedAt: updatedAt.value } : {}),
    })
  }

  return {
    ok: true,
    value: {
      ...(clientId.value !== undefined ? { clientId: clientId.value } : {}),
      ...(conversationId.value !== undefined ? { conversationId: conversationId.value } : {}),
      ...(activePaneId.value !== undefined ? { activePaneId: activePaneId.value } : {}),
      ...(typeof rawDockOpen === 'boolean' ? { dockOpen: rawDockOpen } : {}),
      panes,
    },
  }
}
