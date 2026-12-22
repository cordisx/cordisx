import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { createDefaultHomeConfig, type HomeConfig, loadHomeConfig } from '../config/home-config.js'
import { ChannelAcpSessions } from '../launcher/channel-acp-sessions.js'
import { agyNativeEnvironment } from '../launcher/channel-agy-native.js'
import { ChannelConversationStore } from '../launcher/channel-conversation-store.js'
import { acquireKernelOperationLock } from '../launcher/kernel-operation-lock.js'
import { startPlatformContinuationAcpMcp } from '../launcher/platform-continuation-mcp.js'
import type { ChannelExternalRuntime } from '../launcher/channel-external-records.js'
import { AGY_NATIVE_PROVIDER } from '../launcher/channel-agy-native.js'
import type { ChannelMemoryModelConnection } from '../launcher/channel-user-memory-model.js'

export interface AcpOwnerOptions {
  readonly runtime?: ChannelExternalRuntime
  readonly providerId?: string
  readonly configPath?: string
}

/** A model-service selection does not grant ambient access to configured MCP servers. */
export function platformAcpConfiguration(config: HomeConfig): HomeConfig {
  const { mcp: _mcp, ...withoutAmbientMcp } = config
  return withoutAmbientMcp
}

export interface AcpContinuationHistoryBridge {
  confirmWorkerRoute?(
    sessionId: string,
    operationId: string | undefined,
    effective: { serviceId: string; modelId: string; baseUrl: string; key: string },
  ): Promise<boolean>
  isContinuationSession(sessionId: string, creationOperationId?: string): Promise<boolean>
  readHistory(input: {
    readonly sessionId: string
    readonly turnId: string
    readonly limit?: number
    readonly cursor?: string
    readonly verifyActiveTurn: () => boolean
  }): Promise<unknown>
}

/** Host-owned, provider-scoped authority for managed model services. */
export interface AcpManagedServiceBridge {
  owns(providerId: string): boolean
  models(providerId: string): Promise<
    readonly { readonly id: string; readonly label: string; readonly reasoningCapabilities?: unknown }[]
  >
  connect: ChannelMemoryModelConnection
}

export type AcpRealtimeEvent =
  | { readonly kind: 'dispatch'; readonly sessionId: string; readonly turnId: string }
  | { readonly kind: 'update'; readonly sessionId: string; readonly turnId: string; readonly update: unknown }
  | {
    readonly kind: 'complete'
    readonly sessionId: string
    readonly turnId: string
    readonly state: 'completed' | 'failed' | 'unknown'
  }

async function openOwner(directory: string, env: NodeJS.ProcessEnv, options: AcpOwnerOptions) {
  const unlock = await acquireKernelOperationLock(path.join(directory, 'provider.mutex'))
  try {
    const store = await ChannelConversationStore.open(path.join(directory, 'sessions.json'), true)
    let continuationBridge: AcpContinuationHistoryBridge | undefined
    let approvalBridge: ((event: Record<string, unknown>) => void) | undefined
    let managedBridge: AcpManagedServiceBridge | undefined
    const realtimeListeners = new Set<(event: AcpRealtimeEvent) => void>()
    const emitRealtime = (event: AcpRealtimeEvent) => {
      for (const listener of [...realtimeListeners]) {
        try {
          listener(event)
        } catch { /* isolate observer failures */ }
      }
    }
    const runtime = new ChannelAcpSessions({
      store,
      env,
      config: async () =>
        platformAcpConfiguration(
          options.configPath ? await loadHomeConfig(options.configPath) : createDefaultHomeConfig(),
        ),
      onDispatch: (_operationId, sessionId, turnId) => emitRealtime({ kind: 'dispatch', sessionId, turnId }),
      onUpdate: (sessionId, turnId, update) => emitRealtime({ kind: 'update', sessionId, turnId, update }),
      onComplete: (sessionId, turnId, state) => emitRealtime({ kind: 'complete', sessionId, turnId, state }),
      platformToolPolicy: 'owner-approvals',
      platformApprovalReady: () => approvalBridge !== undefined,
      platformTarget: { runtime: options.runtime ?? 'agy', providerId: options.providerId ?? AGY_NATIVE_PROVIDER },
      managed: id => managedBridge?.owns(id) === true,
      connect: async (id, model, signal) => {
        const bridge = managedBridge
        if (!bridge || !bridge.owns(id)) throw new Error('MODEL_SERVICE_UNAVAILABLE')
        return await bridge.connect(id, model, signal)
      },
      continuationRoute: async (id, session, route) => {
        const bridge = continuationBridge
        return !!bridge && await bridge.confirmWorkerRoute?.(id, session.creationOperationId, route) === true
          && continuationBridge === bridge
      },
      continuationCurrent: async (sessionId, session) => {
        const owner = continuationBridge
        return !!owner && await owner.isContinuationSession(sessionId, session.creationOperationId)
          && continuationBridge === owner
      },
      scopedMcp: async (sessionId, activeTurn, session) => {
        const bridge = continuationBridge
        if (
          !bridge || !await bridge.isContinuationSession(sessionId, session.creationOperationId)
          || continuationBridge !== bridge
        ) {
          return undefined
        }
        return await startPlatformContinuationAcpMcp({
          sessionId,
          activeTurn,
          readHistory: async (readInput) => {
            const active = continuationBridge
            if (!active || active !== bridge) return { status: 'unavailable' }
            return await active.readHistory(readInput)
          },
        })
      },
    })
    const unsubscribeApprovals = runtime.approvals.subscribe(event => approvalBridge?.(event))
    return {
      store,
      runtime,
      managedModels: async (id: string) => {
        const bridge = managedBridge
        return bridge?.owns(id) ? await bridge.models(id) : undefined
      },
      setManagedBridge: (bridge: AcpManagedServiceBridge) => {
        if (managedBridge) throw new Error('PLATFORM_MANAGED_OWNER_ALREADY_ATTACHED')
        managedBridge = bridge
        return () => {
          if (managedBridge === bridge) managedBridge = undefined
        }
      },
      setContinuationBridge: (bridge: AcpContinuationHistoryBridge) => {
        if (continuationBridge) throw new Error('PLATFORM_CONTINUATION_OWNER_ALREADY_ATTACHED')
        continuationBridge = bridge
        return () => {
          if (continuationBridge === bridge) continuationBridge = undefined
        }
      },
      setApprovalBridge: (bridge: (event: Record<string, unknown>) => void) => {
        if (approvalBridge) throw new Error('PLATFORM_APPROVAL_OWNER_ALREADY_ATTACHED')
        approvalBridge = bridge
        return () => {
          if (approvalBridge !== bridge) return
          runtime.approvals.cancelOutstanding()
          approvalBridge = undefined
        }
      },
      subscribeRealtime: (listener: (event: AcpRealtimeEvent) => void) => {
        realtimeListeners.add(listener)
        return () => {
          realtimeListeners.delete(listener)
        }
      },
      close: async () => {
        continuationBridge = undefined
        managedBridge = undefined
        realtimeListeners.clear()
        try {
          await runtime.close()
        } finally {
          approvalBridge = undefined
          unsubscribeApprovals()
          try {
            await store.close()
          } finally {
            await unlock()
          }
        }
      },
    }
  } catch (error) {
    await unlock()
    throw error
  }
}
type Lease = { fingerprint: string; references: number; owner: ReturnType<typeof openOwner>; closing?: Promise<void> }
const owners = new Map<string, Lease>()
/** Staging another Fleet generation must not lock out its predecessor or create a second writer. */
export async function acquireAcpOwner(root: string, env: NodeJS.ProcessEnv, options: AcpOwnerOptions = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = await realpath(root)
  const fingerprint = createHash('sha256').update(
    JSON.stringify([
      options,
      Object.entries(options.runtime && options.runtime !== 'agy' ? env : agyNativeEnvironment(env))
        .sort(([a], [b]) => a.localeCompare(b)),
    ]),
  ).digest('hex')
  let entry = owners.get(directory)
  if (entry?.closing) {
    await entry.closing
    return await acquireAcpOwner(directory, env, options)
  }
  if (entry && entry.fingerprint !== fingerprint) {
    throw Error('Runtime identity changed while the previous owner is active')
  }
  if (!entry) {
    entry = { fingerprint, references: 0, owner: openOwner(directory, env, options) }
    owners.set(directory, entry)
  }
  const lease = entry
  lease.references++
  let released = false
  const release = async () => {
    if (released) return
    released = true
    if (--lease.references) return
    lease.closing = lease.owner.then(o => o.close(), () => {}).finally(() => {
      if (owners.get(directory) === lease) owners.delete(directory)
    })
    await lease.closing
  }
  try {
    const owner = await lease.owner
    return {
      store: owner.store,
      runtime: owner.runtime,
      managedModels: owner.managedModels,
      setManagedBridge: owner.setManagedBridge,
      setContinuationBridge: owner.setContinuationBridge,
      setApprovalBridge: owner.setApprovalBridge,
      subscribeRealtime: owner.subscribeRealtime,
      release,
    }
  } catch (error) {
    await release()
    throw error
  }
}
