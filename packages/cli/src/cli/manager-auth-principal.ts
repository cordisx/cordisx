import { stampWebTaskBindingText } from '../launcher/message-attestation.js'
import { platformObservation } from '../platform-observation.js'
import type { EffectivePermissionsSnapshot, ExtensibleRoleId } from '../rbac-policy.js'
import type { ManagerAccountRecord } from './manager-account-store.js'
import type { ManagerWebStreamAuthorizeRequest } from './manager-web-stream.js'

/** Exact shared contract exposed read-only on `window.__cordisxSessionPrincipalV1`. */
export interface CordisXSessionPrincipalV1 {
  readonly mode: 'owner' | 'member' | 'guest-readonly'
  readonly canManageShares: boolean
  readonly shareId?: string
  readonly scope?: {
    readonly providerId: string
    readonly remoteSessionId: string
    readonly allowLiveStream: boolean
  }
  readonly account?: {
    readonly accountId: string
    readonly role: ExtensibleRoleId
    readonly displayName: string
    readonly avatarUrl?: string
  }
  readonly permissions?: EffectivePermissionsSnapshot
}

export interface ManagerGuestSessionScope {
  readonly kind: 'session'
  readonly providerId: string
  readonly remoteSessionId: string
  readonly allowLiveStream: boolean
}

export type ManagerPrincipal =
  | {
    readonly kind: 'owner'
    readonly accountId: string
    readonly role: 'admin'
    readonly displayName?: string
    readonly avatarUrl?: string
  }
  | {
    readonly kind: 'member'
    readonly accountId: string
    readonly role: ExtensibleRoleId
    readonly displayName: string
    readonly avatarUrl?: string
  }
  | {
    readonly kind: 'guest'
    readonly shareId: string
    readonly role: 'viewer'
    readonly scope: ManagerGuestSessionScope
    readonly expiresAt?: number
  }

export const LOCAL_OWNER_PRINCIPAL: ManagerPrincipal = Object.freeze({
  kind: 'owner',
  accountId: 'local-owner',
  role: 'admin',
  displayName: 'Owner',
})

/** Allowed plugin IDs in guest-readonly sessions (strict fail-closed allowlist). */
export const GUEST_ALLOWED_PLUGIN_IDS: ReadonlySet<string> = new Set(['conversations'])

const GUEST_BLOCKED_API_EXACT = new Set([
  '/api/channel-credentials',
  '/api/managed-services',
  '/api/model-services',
  '/api/model-preferences',
  '/api/quotas',
  '/api/runtime-profiles',
  '/api/usage/overview',
  '/api/plugin-configuration',
  '/api/plugin-skills',
  '/api/catalog',
  '/api/permission-review',
  '/api/management',
  '/api/shares',
  '/api/accounts',
  '/api/auth/me',
  '/api/auth/switch',
  '/api/auth/logout',
  '/api/auth/settings',
  '/api/auth/api-keys',
  '/api/mesh',
  '/api/pane-effects',
  '/api/renderer/shell-cache',
  '/api/renderer/attachments',
  '/api/renderer/workspace/git-meta',
  '/api/renderer/workspace/git-clone',
])

const GUEST_BLOCKED_API_PREFIXES = [
  '/api/shares/',
  '/api/accounts/',
  '/api/auth/settings/',
  '/api/auth/api-keys/',
  '/api/rbac/',
  '/api/config/',
  '/api/model-services/',
  '/api/plugin-skills/',
  '/api/quotas/',
  '/api/runtime-profiles/',
  '/api/usage/',
  '/api/mesh/',
  '/api/pane-effects/',
  '/api/renderer/attachments/',
  '/api/renderer/workspace/git-clone',
] as const

const GUEST_ALLOWED_BINDING_CHANNELS = new Set([
  'platform-tasks',
  'plugin-management',
  'certified-trust',
])

export function isGuestPrincipal(
  principal: ManagerPrincipal,
): principal is Extract<ManagerPrincipal, { kind: 'guest' }> {
  return principal.kind === 'guest'
}

export function isAdminPrincipal(principal: ManagerPrincipal): boolean {
  return principal.kind === 'owner' && principal.role === 'admin'
}

export function isPrincipalExpired(principal: ManagerPrincipal, now = Date.now()): boolean {
  return principal.kind === 'guest' && principal.expiresAt !== undefined && now >= principal.expiresAt
}

export function toSessionPrincipalV1(
  principal: ManagerPrincipal,
  permissions?: EffectivePermissionsSnapshot,
): CordisXSessionPrincipalV1 {
  if (principal.kind === 'guest') {
    return Object.freeze({
      mode: 'guest-readonly' as const,
      canManageShares: false,
      shareId: principal.shareId,
      scope: Object.freeze({
        providerId: principal.scope.providerId,
        remoteSessionId: principal.scope.remoteSessionId,
        allowLiveStream: principal.scope.allowLiveStream,
      }),
      ...(permissions ? { permissions } : {}),
    })
  }
  if (principal.kind === 'member') {
    const canManageShares = permissions
      ? permissions.isAdmin || permissions.capabilities.includes('host.shares.manage')
      : false
    return Object.freeze({
      mode: 'member' as const,
      canManageShares,
      account: Object.freeze({
        accountId: principal.accountId,
        role: principal.role,
        displayName: principal.displayName,
        ...(principal.avatarUrl ? { avatarUrl: principal.avatarUrl } : {}),
      }),
      ...(permissions ? { permissions } : {}),
    })
  }
  const canManageShares = permissions
    ? permissions.isAdmin || permissions.capabilities.includes('host.shares.manage')
    : true
  const includePermissions = permissions !== undefined
    && (principal.accountId !== 'local-owner' || !permissions.isAdmin)
  return Object.freeze({
    mode: 'owner' as const,
    canManageShares,
    ...(principal.accountId !== 'local-owner'
      ? {
        account: Object.freeze({
          accountId: principal.accountId,
          role: 'admin' as const,
          displayName: principal.displayName ?? 'Owner',
          ...(principal.avatarUrl ? { avatarUrl: principal.avatarUrl } : {}),
        }),
      }
      : {}),
    ...(includePermissions ? { permissions } : {}),
  })
}

/** True only for loopback socket addresses (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  return remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1'
}

export function isGuestBlockedApiPath(pathname: string): boolean {
  if (GUEST_BLOCKED_API_EXACT.has(pathname)) return true
  return GUEST_BLOCKED_API_PREFIXES.some(prefix => pathname.startsWith(prefix))
}

export function isGuestAllowedPluginId(pluginId: string): boolean {
  return GUEST_ALLOWED_PLUGIN_IDS.has(pluginId)
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export type GuestBindingDecision =
  | { readonly allowed: true; readonly filterTaskList?: boolean }
  | { readonly allowed: false; readonly reason: string }

/**
 * Fail-closed check for `/api/renderer/binding` calls made by a `guest` principal.
 * Allows ONLY scoped `platform-tasks` (`read` matching scope, `list` filtered to scope),
 * read-only `plugin-management` snapshot reads, and `certified-trust` verification.
 */
export function evaluateGuestRendererBinding(
  principal: ManagerPrincipal,
  channel: string,
  payload: string,
): GuestBindingDecision {
  if (!isGuestPrincipal(principal)) {
    if (principal.role === 'viewer' && channel === 'platform-tasks') {
      try {
        const parsed = asObject(JSON.parse(payload))
        if (!parsed || !platformObservation('platform-tasks', parsed.operation)) {
          return { allowed: false, reason: 'VIEWER_READ_ONLY' }
        }
      } catch {
        return { allowed: false, reason: 'VIEWER_PAYLOAD_INVALID' }
      }
    }
    return { allowed: true }
  }
  if (isPrincipalExpired(principal)) return { allowed: false, reason: 'GUEST_SESSION_EXPIRED' }
  if (!GUEST_ALLOWED_BINDING_CHANNELS.has(channel)) {
    return { allowed: false, reason: 'GUEST_CHANNEL_FORBIDDEN' }
  }
  let parsed: Record<string, unknown> | undefined
  try {
    parsed = asObject(JSON.parse(payload))
  } catch {
    return { allowed: false, reason: 'GUEST_PAYLOAD_INVALID' }
  }
  if (!parsed) return { allowed: false, reason: 'GUEST_PAYLOAD_INVALID' }
  if (channel === 'certified-trust') return { allowed: true }
  if (channel === 'plugin-management') {
    const operation = typeof parsed.operation === 'string'
      ? parsed.operation
      : asObject(parsed.operation)?.kind ?? asObject(parsed.request)?.kind
    if (
      operation === 'query' || operation === 'query-catalog' || operation === 'plugin-info'
      || operation === 'snapshot' || operation === 'read'
    ) {
      return { allowed: true }
    }
    return { allowed: false, reason: 'GUEST_MANAGEMENT_FORBIDDEN' }
  }
  // channel === 'platform-tasks'
  const op = parsed.operation
  if (op === undefined || op === 'list') {
    return { allowed: true, filterTaskList: true }
  }
  if (op === 'read') {
    const input = asObject(parsed.input)
    const session = asObject(input?.session)
    if (
      session
      && session.providerId === principal.scope.providerId
      && session.remoteSessionId === principal.scope.remoteSessionId
    ) {
      return { allowed: true }
    }
    return { allowed: false, reason: 'GUEST_SCOPE_MISMATCH' }
  }
  return { allowed: false, reason: 'GUEST_OPERATION_FORBIDDEN' }
}

/**
 * Filter a `platform-tasks` `list` response envelope so a guest ONLY sees the single
 * session matching `principal.scope`, with pagination cursors stripped.
 */
export function filterGuestTaskListResponse(principal: ManagerPrincipal, envelopeValue: unknown): unknown {
  if (!isGuestPrincipal(principal)) return envelopeValue
  const envelope = asObject(envelopeValue)
  if (!envelope || envelope.ok !== true) return envelopeValue
  const inner = asObject(envelope.value)
  if (!inner || inner.ok !== true) return envelopeValue
  const data = asObject(inner.value)
  if (!data) return envelopeValue
  const matchesScope = (entry: unknown): boolean => {
    const item = asObject(entry)
    if (!item) return false
    const ref = asObject(item.session) ?? item
    return ref.providerId === principal.scope.providerId
      && (ref.remoteSessionId === principal.scope.remoteSessionId || ref.sessionId === principal.scope.remoteSessionId)
  }
  const filtered: Record<string, unknown> = { ...data }
  if (Array.isArray(data.tasks)) {
    filtered.tasks = data.tasks.filter(matchesScope)
  }
  if (Array.isArray(data.items)) {
    filtered.items = data.items.filter(matchesScope)
  }
  delete filtered.nextCursor
  return {
    ...envelope,
    value: {
      ...inner,
      value: filtered,
    },
  }
}

/**
 * Fail-closed check for `/api/renderer/stream` subscriptions for a `guest` principal.
 * Blocks `status` (global `sessions-changed` catalog) and cross-session targets.
 */
export function isGuestStreamSubscriptionAllowed(
  principal: ManagerPrincipal,
  request: ManagerWebStreamAuthorizeRequest,
): boolean {
  if (!isGuestPrincipal(principal)) return true
  if (isPrincipalExpired(principal)) return false
  if (!principal.scope.allowLiveStream) return false
  if (request.kind !== 'session') return false
  return request.target.providerId === principal.scope.providerId
    && request.target.sessionId === principal.scope.remoteSessionId
}

/** Stamp authenticated Web account metadata and HMAC attestation onto `platform-tasks` create/submit/steer payloads. */
export async function stampManagerTaskBindingPayload(input: {
  readonly homeDir: string | undefined
  readonly principalAccountId: string
  readonly account?: ManagerAccountRecord | undefined
  readonly authProvider?: string | undefined
  readonly rawPayload: string
}): Promise<string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(input.rawPayload)
  } catch {
    return input.rawPayload
  }
  const envelope = asObject(parsed)
  if (!envelope) return input.rawPayload
  const taskInput = asObject(envelope.input)
  if (!taskInput) return input.rawPayload
  const account = input.account
  const authProvider = input.authProvider ?? account?.identities[0]?.providerId
  const stampAccount = account
    ? {
      id: account.accountId,
      displayName: account.displayName,
      role: account.role,
      ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
      ...(authProvider ? { authProvider } : {}),
      linkedIdentities: account.identities.map(identity => ({
        provider: identity.providerId,
        subject: identity.subject,
        ...(identity.displayName ? { displayName: identity.displayName } : {}),
      })),
    }
    : undefined
  const stampText = (text: string) =>
    stampWebTaskBindingText({
      text,
      homeDir: input.homeDir,
      principalAccountId: input.principalAccountId,
      ...(stampAccount ? { account: stampAccount } : {}),
    })
  let modified = false
  if (envelope.operation === 'create') {
    const hasAttachments = taskInput.stagedAttachments !== undefined || taskInput.fileReferences !== undefined
    if (typeof taskInput.initialMessage === 'string' && (taskInput.initialMessage.length > 0 || hasAttachments)) {
      const next = await stampText(taskInput.initialMessage)
      if (next !== taskInput.initialMessage) {
        taskInput.initialMessage = next
        modified = true
      }
    } else if (account && taskInput.initialMessage === undefined && hasAttachments) {
      taskInput.initialMessage = await stampText('')
      modified = true
    }
  } else if (envelope.operation === 'submit') {
    if (typeof taskInput.message === 'string') {
      const next = await stampText(taskInput.message)
      if (next !== taskInput.message) {
        taskInput.message = next
        modified = true
      }
    }
  } else if (envelope.operation === 'control-turn' && taskInput.action === 'steer') {
    if (typeof taskInput.message === 'string') {
      const next = await stampText(taskInput.message)
      if (next !== taskInput.message) {
        taskInput.message = next
        modified = true
      }
    }
  }
  return modified ? JSON.stringify(envelope) : input.rawPayload
}

/** Restricted `/api/state` projection for anonymous read-only share guests. */
export function buildGuestStateProjection(
  owner: { readonly appId: string; readonly profileId: string },
  principal: ManagerPrincipal,
) {
  return {
    owner: { appId: owner.appId, profileId: owner.profileId },
    principal: toSessionPrincipalV1(principal),
    management: { status: 'restricted' as const },
    services: { status: 'restricted' as const },
    rendererPlugins: { status: 'restricted' as const, allowedPluginIds: ['conversations'] },
  }
}
