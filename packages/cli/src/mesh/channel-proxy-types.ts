import { createHash } from 'node:crypto'
import type { ChannelAdapterKind, ChannelTenantRef } from '@cordisx/channel-runtime'
import type { RasterImageSnapshotV1 } from '@cordisx/protocol/raster-image/v1'
import {
  type MeshChannelBindingsResponse,
  type MeshChannelConversationKind,
  type MeshChannelConversationsResponse,
  type MeshChannelMessageReactionRequest,
  type MeshChannelMessageReactionResponse,
  type MeshChannelMessageSourceMode,
  type MeshChannelMessagesResponse,
  type MeshChannelSendMessageRequest,
  type MeshChannelSendMessageResponse,
  sanitizeMeshChannelAvatar,
} from './channel-chat-types.js'
import type {
  MeshChannelConversationSettingsPatchRequest,
  MeshChannelConversationSettingsResponse,
} from './channel-settings-types.js'

export type MeshChannelPlatform = 'feishu' | 'lark' | 'simulator'
export type MeshChannelReceiveSelector = 'direct' | 'group' | 'mentions' | 'replies'
export type MeshChannelActionOperation = 'connection.enable' | 'connection.disable' | 'connection.reconnect'
export type MeshChannelConnectionState = 'disabled' | 'starting' | 'ready' | 'retrying' | 'unavailable' | 'stopped'
export type MeshChannelConfigurationState = 'ready' | 'incomplete' | 'unavailable'
export type MeshChannelImplementationStatus = 'implemented' | 'verified' | 'experimental' | 'unavailable' | 'planned'
export type MeshChannelMutationStatus = 'applied' | 'rejected' | 'conflict' | 'unavailable'

export interface MeshChannelQueueCounts {
  readonly pending: number
  readonly retrying: number
  readonly deadLetter: number
}

export interface MeshChannelAccountSummary {
  readonly connectionToken: string
  readonly adapterKind: ChannelAdapterKind
  readonly displayName?: string
  readonly accountName?: string
  readonly accountAvatar?: RasterImageSnapshotV1
  readonly enabled?: boolean
  readonly connectionState: MeshChannelConnectionState
  readonly configurationState: MeshChannelConfigurationState
  readonly implementationStatus: MeshChannelImplementationStatus
  readonly generation: number
  readonly lastGoodRevision: number
  readonly cursorUpdatedAt?: string
  readonly lastErrorCode?: string
  readonly inbound: MeshChannelQueueCounts
  readonly outbound: MeshChannelQueueCounts
  readonly availableOperations: readonly string[]
  readonly selectors?: readonly MeshChannelReceiveSelector[]
  readonly appId?: string
  readonly tenantId?: string
}

export interface MeshChannelNodeSnapshotData {
  readonly revision: number
  readonly availableOperations: readonly string[]
  readonly accounts: readonly MeshChannelAccountSummary[]
}

export interface MeshChannelPeerSnapshotResponse extends MeshChannelNodeSnapshotData {
  readonly ok: true
  readonly nodeId: string
  readonly displayName: string
}

export interface MeshChannelOverviewNode {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly online: boolean
  readonly revision?: number
  readonly availableOperations?: readonly string[]
  readonly accounts: readonly MeshChannelAccountSummary[]
  readonly error?: string
}

export interface MeshChannelOverviewPeerSummary {
  readonly nodeId: string
  readonly displayName: string
  readonly online: boolean
}

export interface MeshChannelOverviewResponse {
  readonly ok: true
  readonly selfNodeId: string
  readonly partial?: boolean
  readonly nodes: readonly MeshChannelOverviewNode[]
  readonly peers?: readonly MeshChannelOverviewPeerSummary[]
}

export interface MeshChannelCreateConnectionRequest {
  readonly platform: MeshChannelPlatform
  readonly displayName: string
  readonly selectors?: readonly MeshChannelReceiveSelector[]
  readonly appId?: string
  readonly appSecret?: string
  readonly tenantId?: string
}

export interface MeshChannelPatchConnectionRequest {
  readonly displayName?: string
  readonly selectors?: readonly MeshChannelReceiveSelector[]
  readonly appId?: string
  readonly appSecret?: string
  readonly tenantId?: string
}

export interface MeshChannelMutationResponse {
  readonly ok: boolean
  readonly status: MeshChannelMutationStatus
  readonly connectionToken?: string
  readonly revision?: number
  readonly code?: string
  readonly error?: string
}

export interface MeshChannelLogEntry {
  readonly entryId: string
  readonly event:
    | 'connection.started'
    | 'connection.ready'
    | 'connection.retrying'
    | 'connection.stopped'
    | 'connection.rejected'
    | 'binding.created'
    | 'binding.archived'
    | 'binding.restored'
    | 'binding.unbound'
    | 'export.created'
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly occurredAt: string
  readonly code?: string
  readonly connectionToken?: string
}

export interface MeshChannelLogsResponse {
  readonly ok: boolean
  readonly entries: readonly MeshChannelLogEntry[]
  readonly nextCursor?: string
  readonly code?: string
  readonly error?: string
}

export interface MeshLocalChannelBridge {
  getSnapshot(): Promise<MeshChannelNodeSnapshotData>
  createConnection(input: MeshChannelCreateConnectionRequest): Promise<MeshChannelMutationResponse>
  updateConnection(
    connectionToken: string,
    patch: MeshChannelPatchConnectionRequest,
  ): Promise<MeshChannelMutationResponse>
  runConnectionAction(
    connectionToken: string,
    operation: MeshChannelActionOperation,
  ): Promise<MeshChannelMutationResponse>
  getConnectionLogs(
    connectionToken: string,
    query: { readonly limit?: number; readonly cursor?: string },
  ): Promise<MeshChannelLogsResponse>
  listConversations?(
    connectionToken: string,
    query: { readonly limit?: number; readonly cursor?: string },
  ): Promise<MeshChannelConversationsResponse>
  listMessages?(
    connectionToken: string,
    conversationId: string,
    query: {
      readonly kind: MeshChannelConversationKind
      readonly limit?: number
      readonly cursor?: string
      readonly source?: MeshChannelMessageSourceMode
    },
  ): Promise<MeshChannelMessagesResponse>
  listBindings?(
    connectionToken: string,
    conversationId: string,
    query: { readonly kind: MeshChannelConversationKind },
  ): Promise<MeshChannelBindingsResponse>
  sendMessage?(
    connectionToken: string,
    conversationId: string,
    input: MeshChannelSendMessageRequest,
  ): Promise<MeshChannelSendMessageResponse>
  reactToMessage?(
    connectionToken: string,
    conversationId: string,
    messageId: string,
    input: MeshChannelMessageReactionRequest,
  ): Promise<MeshChannelMessageReactionResponse>
  getConversationSettings?(
    connectionToken: string,
    conversationId: string,
    query?: { readonly kind?: MeshChannelConversationKind },
  ): Promise<MeshChannelConversationSettingsResponse>
  patchConversationSettings?(
    connectionToken: string,
    conversationId: string,
    patch: MeshChannelConversationSettingsPatchRequest,
  ): Promise<MeshChannelConversationSettingsResponse>
}

const VALID_ADAPTER_KINDS = new Set<ChannelAdapterKind>([
  'simulator',
  'feishu',
  'lark',
  'wecom-intelligent-bot',
  'wecom-enterprise-app',
  'wecom-message-push',
  'wechat-service',
])
const VALID_PLATFORMS = new Set<MeshChannelPlatform>(['feishu', 'lark', 'simulator'])
const VALID_SELECTORS = new Set<MeshChannelReceiveSelector>(['direct', 'group', 'mentions', 'replies'])
const VALID_ACTIONS = new Set<MeshChannelActionOperation>([
  'connection.enable',
  'connection.disable',
  'connection.reconnect',
])
const VALID_CONNECTION_STATES = new Set<MeshChannelConnectionState>([
  'disabled',
  'starting',
  'ready',
  'retrying',
  'unavailable',
  'stopped',
])
const VALID_CONFIG_STATES = new Set<MeshChannelConfigurationState>(['ready', 'incomplete', 'unavailable'])
const VALID_IMPL_STATUSES = new Set<MeshChannelImplementationStatus>([
  'implemented',
  'verified',
  'experimental',
  'unavailable',
  'planned',
])

const APP_ID_RE = /^cli_[A-Za-z0-9_]{1,256}$/u
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const SECRET_FORBIDDEN_RE = /[\r\n\u0000]/u
const SAFE_TOKEN_RE = /^[A-Za-z0-9._:-]{1,160}$/u

/** Deterministic, URL-safe, non-secret opaque token identifying a channel connection on a node. */
export function meshChannelConnectionToken(
  ref: Pick<ChannelTenantRef, 'adapterId' | 'accountId' | 'tenantId'>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([ref.adapterId, ref.accountId, ref.tenantId]))
    .digest('base64url')
  return `chm_${digest.slice(0, 32)}`
}

export function isValidMeshChannelToken(value: string): boolean {
  return SAFE_TOKEN_RE.test(value)
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function nonEmptyBoundedText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return undefined
  return trimmed
}

function parseSelectors(raw: unknown): readonly MeshChannelReceiveSelector[] | null | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return null
  const out: MeshChannelReceiveSelector[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_SELECTORS.has(item as MeshChannelReceiveSelector) || seen.has(item)) {
      return null
    }
    seen.add(item)
    out.push(item as MeshChannelReceiveSelector)
  }
  return out
}

function sanitizeQueue(raw: unknown): MeshChannelQueueCounts {
  const rec = asObject(raw)
  const count = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0
  return {
    pending: count(rec?.pending),
    retrying: count(rec?.retrying),
    deadLetter: count(rec?.deadLetter),
  }
}

/**
 * Strict allowlist sanitizer for channel account snapshots crossing Mesh boundaries.
 * Guarantees credentials (`appSecret`, `secret`, `secretRef`, etc.) can never leak.
 */
export function sanitizeMeshChannelAccount(raw: unknown): MeshChannelAccountSummary | null {
  const rec = asObject(raw)
  if (!rec) return null
  const connectionToken = nonEmptyBoundedText(rec.connectionToken, 160)
  const adapterKind =
    typeof rec.adapterKind === 'string' && VALID_ADAPTER_KINDS.has(rec.adapterKind as ChannelAdapterKind)
      ? (rec.adapterKind as ChannelAdapterKind)
      : undefined
  if (!connectionToken || !adapterKind) return null

  const connectionState = typeof rec.connectionState === 'string'
      && VALID_CONNECTION_STATES.has(rec.connectionState as MeshChannelConnectionState)
    ? (rec.connectionState as MeshChannelConnectionState)
    : 'unavailable'
  const configurationState = typeof rec.configurationState === 'string'
      && VALID_CONFIG_STATES.has(rec.configurationState as MeshChannelConfigurationState)
    ? (rec.configurationState as MeshChannelConfigurationState)
    : 'unavailable'
  const implementationStatus = typeof rec.implementationStatus === 'string'
      && VALID_IMPL_STATUSES.has(rec.implementationStatus as MeshChannelImplementationStatus)
    ? (rec.implementationStatus as MeshChannelImplementationStatus)
    : 'implemented'
  const generation = typeof rec.generation === 'number' && Number.isFinite(rec.generation) && rec.generation >= 0
    ? Math.trunc(rec.generation)
    : 1
  const lastGoodRevision = typeof rec.lastGoodRevision === 'number'
      && Number.isFinite(rec.lastGoodRevision) && rec.lastGoodRevision >= 0
    ? Math.trunc(rec.lastGoodRevision)
    : 0
  const availableOperations = Array.isArray(rec.availableOperations)
    ? rec.availableOperations.filter((op): op is string => typeof op === 'string' && op.length > 0 && op.length <= 128)
    : []
  const displayName = nonEmptyBoundedText(rec.displayName, 240)
  const accountName = nonEmptyBoundedText(rec.accountName, 256)
  const accountAvatar = sanitizeMeshChannelAvatar(rec.accountAvatar)
  const cursorUpdatedAt = nonEmptyBoundedText(rec.cursorUpdatedAt, 128)
  const lastErrorCode = nonEmptyBoundedText(rec.lastErrorCode, 128)
  const appId = nonEmptyBoundedText(rec.appId, 512)
  const tenantId = typeof rec.tenantId === 'string' && rec.tenantId.length <= 512 && !CONTROL_CHAR_RE.test(rec.tenantId)
    ? rec.tenantId
    : undefined
  const selectors = Array.isArray(rec.selectors)
    ? rec.selectors.filter(
      (item): item is MeshChannelReceiveSelector =>
        typeof item === 'string' && VALID_SELECTORS.has(item as MeshChannelReceiveSelector),
    )
    : undefined

  return {
    connectionToken,
    adapterKind,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(accountName !== undefined ? { accountName } : {}),
    ...(accountAvatar !== undefined ? { accountAvatar } : {}),
    ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {}),
    connectionState,
    configurationState,
    implementationStatus,
    generation,
    lastGoodRevision,
    ...(cursorUpdatedAt !== undefined ? { cursorUpdatedAt } : {}),
    ...(lastErrorCode !== undefined ? { lastErrorCode } : {}),
    inbound: sanitizeQueue(rec.inbound),
    outbound: sanitizeQueue(rec.outbound),
    availableOperations,
    ...(selectors !== undefined && selectors.length > 0 ? { selectors } : {}),
    ...(appId !== undefined ? { appId } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
  }
}

export function parseCreateConnectionBody(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly data: MeshChannelCreateConnectionRequest }
  | { readonly ok: false; readonly code: string; readonly message: string }
{
  const rawPlatform = typeof body.platform === 'string'
    ? body.platform.trim()
    : typeof body.adapterKind === 'string'
    ? body.adapterKind.trim()
    : ''
  if (!VALID_PLATFORMS.has(rawPlatform as MeshChannelPlatform)) {
    return { ok: false, code: 'ADAPTER_UNAVAILABLE', message: 'platform must be feishu, lark, or simulator' }
  }
  const platform = rawPlatform as MeshChannelPlatform
  const displayName = nonEmptyBoundedText(body.displayName, 240)
  if (!displayName) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'displayName is required' }
  }
  const selectors = parseSelectors(body.selectors)
  if (selectors === null) {
    return { ok: false, code: 'UNSUPPORTED_SELECTOR', message: 'selectors must be a unique non-empty list' }
  }

  const rawTenantId = body.tenantId
  let tenantId: string | undefined
  if (rawTenantId !== undefined && rawTenantId !== null && rawTenantId !== '') {
    const parsedTenant = nonEmptyBoundedText(rawTenantId, 512)
    if (!parsedTenant) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'tenantId is invalid' }
    }
    tenantId = parsedTenant
  }

  if (platform === 'simulator') {
    const rawAppId = body.appId
    let appId: string | undefined
    if (rawAppId !== undefined && rawAppId !== null && rawAppId !== '') {
      const parsedAppId = nonEmptyBoundedText(rawAppId, 512)
      if (!parsedAppId) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'appId is invalid' }
      }
      appId = parsedAppId
    }
    return {
      ok: true,
      data: {
        platform,
        displayName,
        ...(selectors !== undefined ? { selectors } : {}),
        ...(appId !== undefined ? { appId } : {}),
        ...(tenantId !== undefined ? { tenantId } : {}),
      },
    }
  }

  const appId = typeof body.appId === 'string' ? body.appId.trim() : ''
  if (!APP_ID_RE.test(appId)) {
    return { ok: false, code: 'INVALID_APP_ID', message: 'Valid Feishu/Lark appId (cli_...) is required' }
  }
  const appSecret = typeof body.appSecret === 'string' ? body.appSecret : ''
  if (!appSecret.trim() || appSecret.length > 16 * 1024 || SECRET_FORBIDDEN_RE.test(appSecret)) {
    return { ok: false, code: 'INVALID_SECRET', message: 'Valid appSecret is required' }
  }

  return {
    ok: true,
    data: {
      platform,
      displayName,
      ...(selectors !== undefined ? { selectors } : {}),
      appId,
      appSecret,
      ...(tenantId !== undefined ? { tenantId } : {}),
    },
  }
}

export function parsePatchConnectionBody(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly data: MeshChannelPatchConnectionRequest }
  | { readonly ok: false; readonly code: string; readonly message: string }
{
  let displayName: string | undefined
  if (body.displayName !== undefined) {
    const parsed = nonEmptyBoundedText(body.displayName, 240)
    if (!parsed) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'displayName must be a non-empty string' }
    }
    displayName = parsed
  }

  const selectors = parseSelectors(body.selectors)
  if (selectors === null) {
    return { ok: false, code: 'UNSUPPORTED_SELECTOR', message: 'selectors must be a unique non-empty list' }
  }

  let appId: string | undefined
  if (body.appId !== undefined && body.appId !== null && body.appId !== '') {
    const parsed = nonEmptyBoundedText(body.appId, 512)
    if (!parsed) {
      return { ok: false, code: 'INVALID_APP_ID', message: 'appId is invalid' }
    }
    appId = parsed
  }

  // CRITICAL: blank / whitespace-only / omitted appSecret MUST preserve the existing stored secret!
  let appSecret: string | undefined
  if (typeof body.appSecret === 'string' && body.appSecret.trim() !== '') {
    if (body.appSecret.length > 16 * 1024 || SECRET_FORBIDDEN_RE.test(body.appSecret)) {
      return { ok: false, code: 'INVALID_SECRET', message: 'appSecret is invalid' }
    }
    appSecret = body.appSecret
  } else if (body.appSecret !== undefined && body.appSecret !== null && typeof body.appSecret !== 'string') {
    return { ok: false, code: 'INVALID_SECRET', message: 'appSecret must be a string' }
  }

  let tenantId: string | undefined
  if (body.tenantId !== undefined && body.tenantId !== null && body.tenantId !== '') {
    const parsed = nonEmptyBoundedText(body.tenantId, 512)
    if (!parsed) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'tenantId is invalid' }
    }
    tenantId = parsed
  }

  if (
    displayName === undefined
    && selectors === undefined
    && appId === undefined
    && appSecret === undefined
    && tenantId === undefined
  ) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'At least one editable field is required' }
  }

  return {
    ok: true,
    data: {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(selectors !== undefined ? { selectors } : {}),
      ...(appId !== undefined ? { appId } : {}),
      ...(appSecret !== undefined ? { appSecret } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
    },
  }
}

export function parseActionBody(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly operation: MeshChannelActionOperation }
  | { readonly ok: false; readonly code: string; readonly message: string }
{
  const operation = typeof body.operation === 'string' ? body.operation.trim() : ''
  if (!VALID_ACTIONS.has(operation as MeshChannelActionOperation)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_OPERATION',
      message: 'operation must be connection.enable, connection.disable, or connection.reconnect',
    }
  }
  return { ok: true, operation: operation as MeshChannelActionOperation }
}

export function mapChannelMutationHttpStatus(result: MeshChannelMutationResponse): number {
  if (result.ok && result.status === 'applied') return 200
  if (result.status === 'conflict') return 409
  if (result.status === 'unavailable') return 503
  if (result.code === 'TARGET_UNAVAILABLE' || result.code === 'NOT_FOUND') return 404
  if (result.code === 'PERMISSION_DENIED') return 403
  return 400
}

export function mapHttpStatusToChannelMutationStatus(status: number): MeshChannelMutationStatus {
  if (status >= 200 && status < 300) return 'applied'
  if (status === 409) return 'conflict'
  if (status === 0 || status === 501 || status === 503 || status === 504) return 'unavailable'
  return 'rejected'
}
