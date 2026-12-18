import { randomBytes } from 'node:crypto'
import { type ChannelAdapterKind, type ChannelTenantRef, parseChannelServiceConfig } from '@cordisx/channel-runtime'
import type { JsonValue } from '../config/home-config.js'
import { configuredChannelManager } from '../launcher/channel-connection-configuration.js'
import type { ChannelConversationConsumer } from '../launcher/channel-conversation-consumer.js'
import { discoverChannelTenant, validateChannelCredentials } from '../launcher/channel-credential-validation.js'
import type { LocalChannelService } from '../launcher/channel-service.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { ManagedServicePluginLifecycleRuntime } from '../launcher/managed-service-plugin-lifecycle.js'
import { PackagePluginServiceConfigStore } from '../launcher/package-plugin-service-config.js'
import { LauncherSecretStore } from '../launcher/secret-store.js'
import type { HostServiceConfigNarrowApi, HostServiceConfigPersistence } from '../launcher/service-config.js'
import {
  type MeshChannelAccountSummary,
  type MeshChannelActionOperation,
  meshChannelConnectionToken,
  type MeshChannelCreateConnectionRequest,
  type MeshChannelLogEntry,
  type MeshChannelLogsResponse,
  type MeshChannelMutationResponse,
  type MeshChannelNodeSnapshotData,
  type MeshChannelPatchConnectionRequest,
  type MeshChannelReceiveSelector,
  type MeshLocalChannelBridge,
} from '../mesh/channel-proxy-types.js'
import type { MeshLocalTaskBridge } from '../mesh/http-routes.js'
import type { createConfiguredChannelOwner } from './configured-channel-owner.js'
import { createLocalMeshChannelChatMethods } from './local-mesh-channel-chat.js'
import { channelConfigurationApi } from './renderer-channel-composition.js'

const VALIDATE_TIMEOUT_MS = 15_000
const TENANT_LOOKUP_TIMEOUT_MS = 5_000
const APP_ID_RE = /^cli_[A-Za-z0-9_]{1,256}$/u
const MAX_CONNECTIONS = 64

export interface LocalMeshChannelBridgeOwner {
  readonly plugin: CordisXConfigPlugin
  readonly service: LocalChannelService
}

export interface CreateLocalMeshChannelBridgeInput {
  readonly homeDir: string
  readonly configPath: string
  readonly profileId: string
  readonly generation: string
  readonly getOwner: () => LocalMeshChannelBridgeOwner | undefined
  readonly getConsumer?: (() => ChannelConversationConsumer | undefined) | undefined
  readonly getNodeId?: (() => string | undefined) | undefined
  readonly getTaskBridge?: (() => MeshLocalTaskBridge | undefined) | undefined
  readonly configuredOwner?: ReturnType<typeof createConfiguredChannelOwner> | undefined
  readonly lifecycle?: ManagedServicePluginLifecycleRuntime | undefined
  readonly persistence?: HostServiceConfigPersistence | undefined
  readonly secretStore?: LauncherSecretStore | undefined
  readonly validateCredentials?: typeof validateChannelCredentials | undefined
  readonly discoverTenant?: typeof discoverChannelTenant | undefined
}

function tenantKey(ref: ChannelTenantRef): string {
  return JSON.stringify([ref.adapterId, ref.accountId, ref.tenantId])
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorCode: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(errorCode)), timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function safeLogCode(value: string): string {
  const normalized = value.toUpperCase().replace(/[^A-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 128)
  return normalized || 'UNKNOWN'
}

function safeEntryId(value: string, index: number): string {
  const normalized = value.replace(/[^A-Za-z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 110)
  return normalized === '' ? `log-${index}` : normalized
}

function mapLogEvent(value: string): MeshChannelLogEntry['event'] {
  if (/retry/iu.test(value)) return 'connection.retrying'
  if (/stop|disable/iu.test(value)) return 'connection.stopped'
  if (/reject|fail|error/iu.test(value)) return 'connection.rejected'
  if (/archive/iu.test(value)) return 'binding.archived'
  if (/restore/iu.test(value)) return 'binding.restored'
  if (/unbind/iu.test(value)) return 'binding.unbound'
  if (/bind/iu.test(value)) return 'binding.created'
  if (/start|enable|connect/iu.test(value)) return 'connection.started'
  return 'connection.ready'
}

function mapLogLevel(value: string): MeshChannelLogEntry['level'] {
  if (/reject|fail|error|dead|unavailable/iu.test(value)) return 'error'
  if (/retry|warn/iu.test(value)) return 'warn'
  return 'info'
}

function encodeLogCursor(offset: number): string {
  return `chmc1_${Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')}`
}

function decodeLogCursor(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return 0
  if (!raw.startsWith('chmc1_') || raw.length > 256) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice('chmc1_'.length), 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const offset = (parsed as Record<string, unknown>).offset
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) return null
    return offset
  } catch {
    return null
  }
}

function buildStoredConfigDocument(
  connections: readonly Record<string, unknown>[],
  pendingConnections: readonly Record<string, unknown>[],
  previousSchemaVersion: number,
): JsonValue {
  if (previousSchemaVersion === 3 || pendingConnections.length > 0) {
    return {
      contract: 'cordisx.channel-service-config/v3',
      schemaVersion: 3,
      connections,
      pendingConnections,
    } as unknown as JsonValue
  }
  return {
    contract: 'cordisx.channel-service-config/v2',
    schemaVersion: 2,
    connections,
  } as unknown as JsonValue
}

interface ProjectedChannelConnection {
  readonly ref: ChannelTenantRef
  readonly adapterKind: ChannelAdapterKind
  readonly enabled: boolean
  readonly displayName?: string
  readonly selectors?: readonly MeshChannelReceiveSelector[]
}

interface ProjectedPendingConnection {
  readonly account: { readonly adapterId: string; readonly accountId: string }
  readonly adapterKind: ChannelAdapterKind
  readonly displayName: string
  readonly selectors?: readonly MeshChannelReceiveSelector[]
}

/** Read redacted connections from `HostServiceConfigDescriptor.configuration` (no secretRef required). */
function readProjectedChannelConfig(configuration: unknown): {
  readonly connections: readonly ProjectedChannelConnection[]
  readonly pendingConnections: readonly ProjectedPendingConnection[]
} {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
    return { connections: [], pendingConnections: [] }
  }
  const rec = configuration as Record<string, unknown>
  const connections = Array.isArray(rec.connections)
    ? (rec.connections as readonly ProjectedChannelConnection[])
    : []
  const pendingConnections = Array.isArray(rec.pendingConnections)
    ? (rec.pendingConnections as readonly ProjectedPendingConnection[])
    : []
  return { connections, pendingConnections }
}

function failMutation(
  status: MeshChannelMutationResponse['status'],
  code: string,
  error: string,
): MeshChannelMutationResponse {
  return { ok: false, status, code, error }
}

/**
 * Local Channel bridge for Mesh Channel Proxy routes.
 * Reuses the exact Host `HostServiceConfigNarrowApi`, `LauncherSecretStore`,
 * `configuredChannelManager`, and `LocalChannelService` runtime without duplicating storage logic.
 */
export function createLocalMeshChannelBridge(input: CreateLocalMeshChannelBridgeInput): MeshLocalChannelBridge {
  const ownerToken = randomBytes(32).toString('hex')
  const secretStore = input.secretStore ?? new LauncherSecretStore({ homeDir: input.homeDir })
  const validateCreds = input.validateCredentials ?? validateChannelCredentials
  const discoverTenant = input.discoverTenant ?? discoverChannelTenant
  const packageStore = new PackagePluginServiceConfigStore(input.homeDir, input.profileId, input.generation)
  let mutationTail: Promise<void> = Promise.resolve()

  const serial = async <T>(operation: () => Promise<T>): Promise<T> => {
    const next = mutationTail.then(operation, operation)
    mutationTail = next.then(() => undefined, () => undefined)
    return await next
  }

  const resolvePersistence = (plugin: CordisXConfigPlugin): HostServiceConfigPersistence | undefined => {
    if (input.persistence) return input.persistence
    if (plugin.package !== undefined) return packageStore.persistence
    return input.configuredOwner?.persistence
  }

  const openConfigApi = (
    owner: LocalMeshChannelBridgeOwner,
    expectedServiceGeneration?: string,
  ): HostServiceConfigNarrowApi => {
    const persistence = resolvePersistence(owner.plugin)
    return channelConfigurationApi({
      token: ownerToken,
      profileId: input.profileId,
      generation: input.generation,
      configPath: input.configPath,
      plugin: owner.plugin,
      service: owner.service,
      ...(persistence ? { persistence } : {}),
      ...(expectedServiceGeneration ? { expectedServiceGeneration } : {}),
    })
  }

  const withOwnerLock = async <T>(
    owner: LocalMeshChannelBridgeOwner,
    action: () => Promise<T>,
  ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> => {
    if (owner.plugin.package === undefined && input.configuredOwner) {
      const value = await input.configuredOwner.withOwner(action)
      return value === undefined ? { ok: false } : { ok: true, value }
    }
    if (owner.plugin.package !== undefined && input.lifecycle) {
      const pkg = owner.plugin.package
      const value = await input.lifecycle.withActivePlugin({
        id: owner.plugin.id,
        moduleGeneration: pkg.moduleGeneration,
        digest: pkg.digest,
        version: pkg.version,
        ...(pkg.canonicalSource !== undefined ? { canonicalSource: pkg.canonicalSource } : {}),
      }, action)
      return value === undefined ? { ok: false } : { ok: true, value }
    }
    return { ok: true, value: await action() }
  }

  const readSnapshotWithOwner = async (owner: LocalMeshChannelBridgeOwner): Promise<MeshChannelNodeSnapshotData> => {
    const api = openConfigApi(owner)
    try {
      const descriptor = await api.descriptor()
      const parsed = readProjectedChannelConfig(descriptor.configuration)
      const runtimeSnapshot = owner.service.snapshot()
      const runtimeByKey = new Map(
        (runtimeSnapshot?.accounts ?? []).map(acc => [tenantKey(acc.ref), acc]),
      )

      const accounts: MeshChannelAccountSummary[] = []
      for (const conn of parsed.connections) {
        const runtime = runtimeByKey.get(tenantKey(conn.ref))
        const identity = owner.service.identity(conn.ref)
        const connectionToken = meshChannelConnectionToken(conn.ref)
        const displayName = typeof conn.displayName === 'string' ? conn.displayName : undefined
        const selectors = Array.isArray(conn.selectors) ? conn.selectors : undefined
        const secretState = runtime?.secretState ?? (conn.adapterKind === 'simulator' ? 'unavailable' : 'ready')
        const connectionState = runtime?.connectionState ?? (conn.enabled ? 'starting' : 'disabled')
        const configurationState = secretState === 'missing' ? 'incomplete' : 'ready'
        const availableOperations: string[] = []
        if (descriptor.writable) {
          if (conn.enabled && connectionState !== 'disabled') {
            availableOperations.push('connection.disable', 'connection.reconnect')
          } else {
            availableOperations.push('connection.enable')
          }
          availableOperations.push('connection.update')
        }
        availableOperations.push('logs.query')

        accounts.push({
          connectionToken,
          adapterKind: conn.adapterKind,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(identity?.accountName !== undefined ? { accountName: identity.accountName } : {}),
          ...(identity?.accountAvatar !== undefined ? { accountAvatar: identity.accountAvatar } : {}),
          enabled: conn.enabled,
          connectionState,
          configurationState,
          implementationStatus: runtime?.implementationStatus
            ?? (conn.adapterKind === 'simulator' ? 'verified' : 'implemented'),
          generation: Math.max(1, runtime?.generation ?? 1),
          lastGoodRevision: runtime?.lastGoodRevision ?? descriptor.lastGoodRevision,
          ...(runtime?.cursorUpdatedAt !== undefined ? { cursorUpdatedAt: runtime.cursorUpdatedAt } : {}),
          ...(runtime?.lastErrorCode !== undefined ? { lastErrorCode: runtime.lastErrorCode } : {}),
          inbound: runtime?.inbound ?? { pending: 0, retrying: 0, deadLetter: 0 },
          outbound: runtime?.outbound ?? { pending: 0, retrying: 0, deadLetter: 0 },
          availableOperations,
          ...(selectors !== undefined && selectors.length > 0 ? { selectors } : {}),
          ...(conn.adapterKind === 'feishu' || conn.adapterKind === 'lark'
            ? { appId: conn.ref.accountId }
            : {}),
          ...(conn.ref.tenantId ? { tenantId: conn.ref.tenantId } : {}),
        })
      }

      for (const pending of parsed.pendingConnections) {
        const ref: ChannelTenantRef = {
          adapterId: pending.account.adapterId,
          accountId: pending.account.accountId,
          tenantId: '',
        }
        accounts.push({
          connectionToken: meshChannelConnectionToken(ref),
          adapterKind: pending.adapterKind,
          displayName: pending.displayName,
          enabled: false,
          connectionState: 'unavailable',
          configurationState: 'incomplete',
          implementationStatus: 'implemented',
          generation: 1,
          lastGoodRevision: descriptor.lastGoodRevision,
          lastErrorCode: 'TENANT_IDENTIFICATION_PENDING',
          inbound: { pending: 0, retrying: 0, deadLetter: 0 },
          outbound: { pending: 0, retrying: 0, deadLetter: 0 },
          availableOperations: descriptor.writable ? ['connection.update'] : [],
          ...(pending.selectors !== undefined && pending.selectors.length > 0 ? { selectors: pending.selectors } : {}),
          appId: pending.account.accountId,
          tenantId: '',
        })
      }

      return {
        revision: descriptor.revision,
        availableOperations: descriptor.writable
          ? ['target.credential.capture.create', 'credential.capture', 'target.connection.create', 'connection.create']
          : [],
        accounts,
      }
    } finally {
      api.dispose()
    }
  }

  const captureSecret = async (secret: string): Promise<
    | { readonly ok: true; readonly captureId: string; readonly secretRef: string }
    | { readonly ok: false }
  > => {
    const capture = secretStore.beginCapture({
      profileId: input.profileId,
      connectionId: `mesh-${randomBytes(16).toString('hex')}`,
    })
    const secretRef = secretStore.referenceFor(capture.captureId)
    if (!secretRef) {
      secretStore.forget(capture.captureId)
      return { ok: false }
    }
    const stored = await secretStore.capture({ captureId: capture.captureId, secret })
    if (stored.state !== 'set') {
      await secretStore.remove(capture.captureId).catch(() => undefined)
      secretStore.forget(capture.captureId)
      return { ok: false }
    }
    return { ok: true, captureId: capture.captureId, secretRef }
  }

  const findConnectionRefByToken = (
    parsed: {
      readonly connections: readonly { readonly ref: ChannelTenantRef }[]
      readonly pendingConnections?: readonly {
        readonly account: { readonly adapterId: string; readonly accountId: string }
      }[]
    },
    connectionToken: string,
  ):
    | { readonly kind: 'active'; readonly index: number; readonly ref: ChannelTenantRef }
    | { readonly kind: 'pending'; readonly index: number; readonly ref: ChannelTenantRef }
    | undefined =>
  {
    for (let i = 0; i < parsed.connections.length; i += 1) {
      const conn = parsed.connections[i]!
      if (meshChannelConnectionToken(conn.ref) === connectionToken) {
        return { kind: 'active', index: i, ref: conn.ref }
      }
    }
    const pendingList = parsed.pendingConnections ?? []
    for (let i = 0; i < pendingList.length; i += 1) {
      const pending = pendingList[i]!
      const ref: ChannelTenantRef = {
        adapterId: pending.account.adapterId,
        accountId: pending.account.accountId,
        tenantId: '',
      }
      if (meshChannelConnectionToken(ref) === connectionToken) {
        return { kind: 'pending', index: i, ref }
      }
    }
    return undefined
  }

  const resolveActiveConnectionRef = async (
    owner: LocalMeshChannelBridgeOwner,
    connectionToken: string,
  ): Promise<ChannelTenantRef | undefined> => {
    let targetRef: ChannelTenantRef | undefined
    const api = openConfigApi(owner)
    try {
      const descriptor = await api.descriptor()
      const parsed = readProjectedChannelConfig(descriptor.configuration)
      const match = findConnectionRefByToken(parsed, connectionToken)
      if (match?.kind === 'active') {
        targetRef = match.ref
      }
    } finally {
      api.dispose()
    }
    if (!targetRef) {
      const runtimeAccount = owner.service.snapshot()?.accounts.find(
        acc => meshChannelConnectionToken(acc.ref) === connectionToken,
      )
      targetRef = runtimeAccount?.ref
    }
    return targetRef
  }

  return {
    async getSnapshot(): Promise<MeshChannelNodeSnapshotData> {
      const owner = input.getOwner()
      if (!owner || !owner.plugin.enabled) {
        return { revision: 0, availableOperations: [], accounts: [] }
      }
      return await readSnapshotWithOwner(owner)
    },

    async createConnection(req: MeshChannelCreateConnectionRequest): Promise<MeshChannelMutationResponse> {
      return await serial(async () => {
        const owner = input.getOwner()
        if (!owner || !owner.plugin.enabled) {
          return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel service is not running on this node')
        }

        let resolvedTenantId = req.tenantId ?? ''
        let captured: { readonly captureId: string; readonly secretRef: string } | undefined

        if (req.platform === 'feishu' || req.platform === 'lark') {
          if (!req.appId || !APP_ID_RE.test(req.appId)) {
            return failMutation('rejected', 'INVALID_APP_ID', 'Valid Feishu/Lark appId is required')
          }
          if (!req.appSecret || !req.appSecret.trim()) {
            return failMutation('rejected', 'INVALID_SECRET', 'appSecret is required')
          }
          try {
            await withTimeout(
              validateCreds({ adapterId: req.platform, accountId: req.appId, secret: req.appSecret }),
              VALIDATE_TIMEOUT_MS,
              'CREDENTIAL_VALIDATION_TIMEOUT',
            )
          } catch (error) {
            const code = error instanceof Error && /^[A-Z_]{3,80}$/u.test(error.message)
              ? error.message
              : 'CREDENTIAL_VALIDATION_FAILED'
            return failMutation('rejected', code, 'Channel credential validation failed')
          }

          let discovered: string | undefined
          try {
            const tenant = await withTimeout(
              discoverTenant({ adapterId: req.platform, accountId: req.appId, secret: req.appSecret }),
              TENANT_LOOKUP_TIMEOUT_MS,
              'TENANT_DISCOVERY_FAILED',
            )
            if (typeof tenant === 'string' && tenant.trim()) discovered = tenant.trim()
          } catch {
            // Optional tenant discovery; fall back to manual tenantId or pending connection.
          }
          if (discovered !== undefined) {
            if (resolvedTenantId && resolvedTenantId !== discovered) {
              return failMutation('rejected', 'TENANT_MISMATCH', 'Provided tenantId does not match app credentials')
            }
            resolvedTenantId = discovered
          }
        }

        const cleanupCaptured = async () => {
          if (!captured) return
          await secretStore.remove(captured.captureId).catch(() => undefined)
          secretStore.forget(captured.captureId)
          captured = undefined
        }

        try {
          const locked = await withOwnerLock(owner, async () => {
            const serviceGeneration = owner.service.generation()
            const api = openConfigApi(owner, serviceGeneration)
            try {
              const descriptor = await api.descriptor()
              if (!descriptor.writable) {
                return failMutation('rejected', 'PERMISSION_DENIED', 'Channel configuration is not writable')
              }
              const stored = await api.privateConfiguration()
              if (stored.revision !== descriptor.revision) {
                return failMutation('conflict', 'REVISION_CONFLICT', 'Channel configuration changed concurrently')
              }
              const current = parseChannelServiceConfig(stored.configuration)
              const connections = current.connections.map(item => ({ ...item } as Record<string, unknown>))
              const pendingConnections = current.schemaVersion === 3
                ? current.pendingConnections.map(item => ({ ...item } as Record<string, unknown>))
                : []
              if (connections.length + pendingConnections.length >= MAX_CONNECTIONS) {
                return failMutation('rejected', 'CONNECTION_LIMIT', 'Maximum number of channel connections reached')
              }

              let createdRef: ChannelTenantRef
              if (req.platform === 'simulator') {
                const accountId = req.appId?.trim() || `sim-${randomBytes(6).toString('hex')}`
                const tenantId = resolvedTenantId || 'local'
                createdRef = { adapterId: 'simulator', accountId, tenantId }
                if (connections.some(item => tenantKey(item.ref as ChannelTenantRef) === tenantKey(createdRef))) {
                  return failMutation('conflict', 'DUPLICATE_CONNECTION', 'Simulator connection already exists')
                }
                connections.push({
                  ref: createdRef,
                  adapterKind: 'simulator',
                  enabled: true,
                  transport: { mode: 'simulator' },
                  displayName: req.displayName,
                  ...(req.selectors ? { selectors: [...req.selectors] } : {}),
                })
              } else {
                const accountId = req.appId!
                const duplicate = connections.some(item => {
                  const ref = item.ref as ChannelTenantRef
                  return ref.adapterId === req.platform && ref.accountId === accountId
                }) || pendingConnections.some(item => {
                  const acc = item.account as { adapterId: string; accountId: string }
                  return acc.adapterId === req.platform && acc.accountId === accountId
                })
                if (duplicate) {
                  return failMutation('conflict', 'DUPLICATE_CONNECTION', 'A connection for this App ID already exists')
                }
                const cap = await captureSecret(req.appSecret!)
                if (!cap.ok) {
                  return failMutation('unavailable', 'CREDENTIAL_UNAVAILABLE', 'Failed to persist channel secret')
                }
                captured = { captureId: cap.captureId, secretRef: cap.secretRef }
                createdRef = { adapterId: req.platform, accountId, tenantId: resolvedTenantId }
                if (!resolvedTenantId) {
                  pendingConnections.push({
                    account: { adapterId: req.platform, accountId },
                    adapterKind: req.platform,
                    secretRef: cap.secretRef,
                    displayName: req.displayName,
                    ...(req.selectors ? { selectors: [...req.selectors] } : {}),
                  })
                } else {
                  connections.push({
                    ref: createdRef,
                    adapterKind: req.platform,
                    enabled: true,
                    transport: { mode: 'websocket' },
                    secretRef: cap.secretRef,
                    displayName: req.displayName,
                    ...(req.selectors ? { selectors: [...req.selectors] } : {}),
                  })
                }
              }

              const mutation = await api.mutate({
                contract: 'cordisx.service-config-mutation/v1',
                schemaVersion: 1,
                identity: descriptor.identity,
                scope: descriptor.scope,
                expectedRevision: descriptor.revision,
                configuration: buildStoredConfigDocument(connections, pendingConnections, current.schemaVersion),
              })
              if (mutation.status !== 'applied') {
                await cleanupCaptured()
                const status = mutation.status === 'conflict' ? 'conflict' : 'rejected'
                const code = mutation.status === 'staged'
                  ? 'OPERATION_UNAVAILABLE'
                  : mutation.error.code.toUpperCase().replaceAll('-', '_')
                return failMutation(
                  status,
                  code,
                  mutation.status === 'staged' ? 'Channel update requires restart' : mutation.error.message,
                )
              }
              if (captured) {
                secretStore.forget(captured.captureId)
                captured = undefined
              }
              return {
                ok: true,
                status: 'applied' as const,
                connectionToken: meshChannelConnectionToken(createdRef),
                revision: mutation.revision,
                code: 'APPLIED',
              }
            } finally {
              api.dispose()
            }
          })
          if (!locked.ok) {
            await cleanupCaptured()
            return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel owner is unavailable')
          }
          return locked.value
        } catch (error) {
          await cleanupCaptured()
          return failMutation(
            'unavailable',
            'CHANNEL_MUTATION_FAILED',
            error instanceof Error ? error.message : 'Failed to create channel connection',
          )
        }
      })
    },

    async updateConnection(
      connectionToken: string,
      patch: MeshChannelPatchConnectionRequest,
    ): Promise<MeshChannelMutationResponse> {
      return await serial(async () => {
        const owner = input.getOwner()
        if (!owner || !owner.plugin.enabled) {
          return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel service is not running on this node')
        }

        let captured: { readonly captureId: string; readonly secretRef: string } | undefined
        const cleanupCaptured = async () => {
          if (!captured) return
          await secretStore.remove(captured.captureId).catch(() => undefined)
          secretStore.forget(captured.captureId)
          captured = undefined
        }

        try {
          const locked = await withOwnerLock(owner, async () => {
            const serviceGeneration = owner.service.generation()
            const api = openConfigApi(owner, serviceGeneration)
            try {
              const descriptor = await api.descriptor()
              if (!descriptor.writable) {
                return failMutation('rejected', 'PERMISSION_DENIED', 'Channel configuration is not writable')
              }
              const stored = await api.privateConfiguration()
              if (stored.revision !== descriptor.revision) {
                return failMutation('conflict', 'REVISION_CONFLICT', 'Channel configuration changed concurrently')
              }
              const current = parseChannelServiceConfig(stored.configuration)
              const match = findConnectionRefByToken(current, connectionToken)
              if (!match) {
                return failMutation('rejected', 'TARGET_UNAVAILABLE', 'Channel connection not found')
              }

              const connections = current.connections.map(item => ({ ...item } as Record<string, unknown>))
              const pendingConnections = current.schemaVersion === 3
                ? current.pendingConnections.map(item => ({ ...item } as Record<string, unknown>))
                : []

              const existing = match.kind === 'active'
                ? connections[match.index]!
                : pendingConnections[match.index]!
              const adapterKind = String(existing.adapterKind)
              const isCredentialed = adapterKind === 'feishu' || adapterKind === 'lark'

              if (!isCredentialed && patch.appSecret !== undefined) {
                return failMutation('rejected', 'INVALID_REQUEST', 'Simulator connections do not accept appSecret')
              }

              const nextAccountId = patch.appId ?? match.ref.accountId
              if (isCredentialed && !APP_ID_RE.test(nextAccountId)) {
                return failMutation('rejected', 'INVALID_APP_ID', 'Valid Feishu/Lark appId (cli_...) is required')
              }
              const nextTenantId = patch.tenantId ?? match.ref.tenantId
              const updatedRef: ChannelTenantRef = {
                adapterId: match.ref.adapterId,
                accountId: nextAccountId,
                tenantId: nextTenantId,
              }

              // Check for duplicate identity against OTHER connections.
              const conflictsOther = connections.some((item, idx) => {
                if (match.kind === 'active' && idx === match.index) return false
                const ref = item.ref as ChannelTenantRef
                if (isCredentialed) return ref.adapterId === updatedRef.adapterId && ref.accountId === nextAccountId
                return tenantKey(ref) === tenantKey(updatedRef)
              }) || pendingConnections.some((item, idx) => {
                if (match.kind === 'pending' && idx === match.index) return false
                const acc = item.account as { adapterId: string; accountId: string }
                return acc.adapterId === updatedRef.adapterId && acc.accountId === nextAccountId
              })
              if (conflictsOther) {
                return failMutation('conflict', 'DUPLICATE_CONNECTION', 'Another connection already uses this identity')
              }

              // CRITICAL: Preserve existing secretRef when appSecret is omitted or blank!
              let nextSecretRef = typeof existing.secretRef === 'string' ? existing.secretRef : undefined
              if (isCredentialed && patch.appSecret !== undefined && patch.appSecret.trim() !== '') {
                try {
                  await withTimeout(
                    validateCreds({
                      adapterId: updatedRef.adapterId,
                      accountId: nextAccountId,
                      secret: patch.appSecret,
                    }),
                    VALIDATE_TIMEOUT_MS,
                    'CREDENTIAL_VALIDATION_TIMEOUT',
                  )
                } catch (error) {
                  const code = error instanceof Error && /^[A-Z_]{3,80}$/u.test(error.message)
                    ? error.message
                    : 'CREDENTIAL_VALIDATION_FAILED'
                  return failMutation('rejected', code, 'Channel credential validation failed')
                }
                const cap = await captureSecret(patch.appSecret)
                if (!cap.ok) {
                  return failMutation('unavailable', 'CREDENTIAL_UNAVAILABLE', 'Failed to persist channel secret')
                }
                captured = { captureId: cap.captureId, secretRef: cap.secretRef }
                nextSecretRef = cap.secretRef
              }

              if (match.kind === 'active') {
                const updated: Record<string, unknown> = {
                  ...existing,
                  ref: updatedRef,
                  ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
                  ...(patch.selectors !== undefined ? { selectors: [...patch.selectors] } : {}),
                  ...(nextSecretRef !== undefined ? { secretRef: nextSecretRef } : {}),
                }
                connections[match.index] = updated
              } else if (nextTenantId !== '') {
                // Promote pending connection to active connection once tenantId is provided.
                pendingConnections.splice(match.index, 1)
                connections.push({
                  ref: updatedRef,
                  adapterKind: existing.adapterKind,
                  enabled: true,
                  transport: { mode: 'websocket' },
                  secretRef: nextSecretRef,
                  displayName: patch.displayName ?? existing.displayName,
                  ...(patch.selectors !== undefined
                    ? { selectors: [...patch.selectors] }
                    : existing.selectors !== undefined
                    ? { selectors: existing.selectors }
                    : {}),
                })
              } else {
                pendingConnections[match.index] = {
                  ...existing,
                  account: { adapterId: updatedRef.adapterId, accountId: nextAccountId },
                  ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
                  ...(patch.selectors !== undefined ? { selectors: [...patch.selectors] } : {}),
                  ...(nextSecretRef !== undefined ? { secretRef: nextSecretRef } : {}),
                }
              }

              const mutation = await api.mutate({
                contract: 'cordisx.service-config-mutation/v1',
                schemaVersion: 1,
                identity: descriptor.identity,
                scope: descriptor.scope,
                expectedRevision: descriptor.revision,
                configuration: buildStoredConfigDocument(connections, pendingConnections, current.schemaVersion),
              })
              if (mutation.status !== 'applied') {
                await cleanupCaptured()
                const status = mutation.status === 'conflict' ? 'conflict' : 'rejected'
                const code = mutation.status === 'staged'
                  ? 'OPERATION_UNAVAILABLE'
                  : mutation.error.code.toUpperCase().replaceAll('-', '_')
                return failMutation(
                  status,
                  code,
                  mutation.status === 'staged' ? 'Channel update requires restart' : mutation.error.message,
                )
              }
              if (captured) {
                secretStore.forget(captured.captureId)
                captured = undefined
              }
              return {
                ok: true,
                status: 'applied' as const,
                connectionToken: meshChannelConnectionToken(updatedRef),
                revision: mutation.revision,
                code: 'APPLIED',
              }
            } finally {
              api.dispose()
            }
          })
          if (!locked.ok) {
            await cleanupCaptured()
            return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel owner is unavailable')
          }
          return locked.value
        } catch (error) {
          await cleanupCaptured()
          return failMutation(
            'unavailable',
            'CHANNEL_MUTATION_FAILED',
            error instanceof Error ? error.message : 'Failed to update channel connection',
          )
        }
      })
    },

    async runConnectionAction(
      connectionToken: string,
      operation: MeshChannelActionOperation,
    ): Promise<MeshChannelMutationResponse> {
      return await serial(async () => {
        const owner = input.getOwner()
        if (!owner || !owner.plugin.enabled) {
          return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel service is not running on this node')
        }
        const locked = await withOwnerLock(owner, async () => {
          const generation = owner.service.generation()
          if (!generation) {
            return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel runtime is not active')
          }
          const api = openConfigApi(owner, generation)
          let targetRef: ChannelTenantRef | undefined
          let revisionBefore = 0
          try {
            const descriptor = await api.descriptor()
            revisionBefore = descriptor.revision
            const parsed = readProjectedChannelConfig(descriptor.configuration)
            const match = findConnectionRefByToken(parsed, connectionToken)
            if (!match || match.kind !== 'active' || !match.ref.tenantId) {
              return failMutation('rejected', 'TARGET_UNAVAILABLE', 'Channel connection not found')
            }
            targetRef = match.ref
          } finally {
            api.dispose()
          }

          const manager = configuredChannelManager({
            service: owner.service,
            configuration: expectedGen => openConfigApi(owner, expectedGen),
          })
          const actionResult = operation === 'connection.enable'
            ? await manager.connections.enable({ ref: targetRef, generation })
            : operation === 'connection.disable'
            ? await manager.connections.disable({ ref: targetRef, generation })
            : await manager.connections.reconnect({ ref: targetRef, generation })

          if (actionResult.status !== 'applied') {
            const status = actionResult.status === 'not-found'
              ? 'rejected'
              : actionResult.code === 'REVISION_CONFLICT'
              ? 'conflict'
              : actionResult.status
            const code = actionResult.code
              ?? (actionResult.status === 'not-found' ? 'TARGET_UNAVAILABLE' : 'ACTION_FAILED')
            return failMutation(status, code, `Channel action ${operation} failed (${code})`)
          }

          let revisionAfter = revisionBefore
          const afterApi = openConfigApi(owner)
          try {
            revisionAfter = (await afterApi.descriptor()).revision
          } catch {
            // Keep revisionBefore if descriptor read fails after successful action.
          } finally {
            afterApi.dispose()
          }
          return {
            ok: true,
            status: 'applied' as const,
            connectionToken,
            revision: revisionAfter,
            code: 'APPLIED',
          }
        })
        if (!locked.ok) {
          return failMutation('unavailable', 'CHANNEL_UNAVAILABLE', 'Channel owner is unavailable')
        }
        return locked.value
      })
    },

    async getConnectionLogs(
      connectionToken: string,
      query: { readonly limit?: number; readonly cursor?: string },
    ): Promise<MeshChannelLogsResponse> {
      const owner = input.getOwner()
      if (!owner || !owner.plugin.enabled) {
        return { ok: false, entries: [], code: 'CHANNEL_UNAVAILABLE', error: 'Channel service is not running' }
      }
      const offset = decodeLogCursor(query.cursor)
      if (offset === null) {
        return { ok: false, entries: [], code: 'STALE_CURSOR', error: 'Invalid log cursor' }
      }
      const limit = query.limit !== undefined && Number.isInteger(query.limit)
        ? Math.max(1, Math.min(100, query.limit))
        : 25

      const targetRef = await resolveActiveConnectionRef(owner, connectionToken)
      if (!targetRef) {
        return { ok: false, entries: [], code: 'TARGET_UNAVAILABLE', error: 'Channel connection not found' }
      }

      const page = owner.service.manager.logs({ account: targetRef, offset, limit })
      const entries: MeshChannelLogEntry[] = page.records.map((record, index) => ({
        entryId: safeEntryId(record.id, offset + index),
        occurredAt: record.recordedAt,
        level: mapLogLevel(record.outcome),
        event: mapLogEvent(record.action),
        code: safeLogCode(record.outcome),
        connectionToken,
      }))
      const nextCursor = page.hasMore ? encodeLogCursor(offset + entries.length) : undefined
      return {
        ok: true,
        entries,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      }
    },

    ...createLocalMeshChannelChatMethods({
      getOwner: input.getOwner,
      resolveConnectionRef: (owner, token) => resolveActiveConnectionRef(owner as LocalMeshChannelBridgeOwner, token),
      getConsumer: input.getConsumer,
      getNodeId: input.getNodeId,
      getTaskBridge: input.getTaskBridge,
    }),
  }
}
