import type {
  BrowserMeshAccessLevel,
  BrowserProfileMode,
  MeshCapabilityDescriptor,
  MeshCapabilityEndpointRef,
  MeshCapabilityHandler,
  MeshCapabilityInvokeContext,
  MeshCapabilityInvokeResult,
  MeshDeviceEndpointRegistration,
  MeshRegistryAdapter,
} from './types.js'

export const BROWSER_CDP_MESH_CAPABILITY_ID = 'browser-cdp'

const MESH_ZONE_ID_RE = /^zone:[a-z0-9][a-z0-9._-]{0,63}$/u

const ACCESS_RANK: Readonly<Record<BrowserMeshAccessLevel, number>> = {
  disabled: 0,
  'view-only': 1,
  'comment-inspect': 2,
  interact: 3,
  'full-control': 4,
}

const ACTION_MIN_ACCESS: Readonly<Record<string, Exclude<BrowserMeshAccessLevel, 'disabled'>>> = Object.freeze({
  'list-sessions': 'view-only',
  'list-targets': 'view-only',
  'inspect-point': 'comment-inspect',
  screenshot: 'comment-inspect',
  navigate: 'interact',
  'go-back': 'interact',
  'go-forward': 'interact',
  reload: 'interact',
  'activate-target': 'interact',
  'create-target': 'interact',
  'close-target': 'interact',
  click: 'interact',
  hover: 'interact',
  scroll: 'interact',
  'press-key': 'interact',
  'insert-text': 'interact',
  'launch-session': 'full-control',
  'stop-session': 'full-control',
})

export const BROWSER_CDP_MESH_ACTION_LEVELS: Readonly<
  Record<string, Exclude<BrowserMeshAccessLevel, 'disabled'>>
> = ACTION_MIN_ACCESS

export const BROWSER_CDP_MESH_ACTIONS: readonly string[] = Object.freeze(Object.keys(ACTION_MIN_ACCESS))

/** Resolve the minimum Mesh access level required for a `browser-cdp` action (fail-closed to `full-control`). */
export function getRequiredMeshAccessLevel(action: string): Exclude<BrowserMeshAccessLevel, 'disabled'> {
  return Object.hasOwn(ACTION_MIN_ACCESS, action) ? ACTION_MIN_ACCESS[action]! : 'full-control'
}

/** Check whether an effective Mesh `accessLevel` authorizes a `browser-cdp` action. */
export function isMeshActionPermitted(action: string, accessLevel: BrowserMeshAccessLevel): boolean {
  if (!Object.hasOwn(ACTION_MIN_ACCESS, action)) return false
  const required = ACTION_MIN_ACCESS[action]!
  return ACCESS_RANK[accessLevel] >= ACCESS_RANK[required]
}

export interface BrowserMeshEndpointDescriptor {
  readonly sessionId: string
  readonly profileId?: string | undefined
  readonly displayName: string
  readonly mode: BrowserProfileMode
  readonly zoneIds?: readonly string[] | undefined
  readonly accessLevel: BrowserMeshAccessLevel
  readonly browserVersion?: string | undefined
  readonly activeUrl?: string | undefined
  readonly health: 'healthy' | 'degraded' | 'offline'
}

export type BrowserMeshCapabilityExecutor = (
  action: string,
  params: Readonly<Record<string, unknown>>,
  context: MeshCapabilityInvokeContext,
) => Promise<unknown>

function filterValidZoneIds(zoneIds?: readonly string[]): readonly `zone:${string}`[] | undefined {
  if (!zoneIds || zoneIds.length === 0) return undefined
  const valid = zoneIds.filter((z): z is `zone:${string}` => typeof z === 'string' && MESH_ZONE_ID_RE.test(z))
  return valid.length > 0 ? valid : undefined
}

/**
 * Projects connected/launched CDP browsers as first-class abstract Mesh devices
 * (`kind: 'browser'`, `deviceClass: 'abstract'`, `carrier: 'cdp'`, `parentNodeId: localNodeId`)
 * and registers the `browser-cdp` Mesh capability handler (`MeshCapabilityHandler`) when a
 * Mesh registry is attached. Gracefully degrades to standalone tracking when Mesh is disabled.
 */
export class BrowserCdpMeshBridge {
  private readonly adapter?: MeshRegistryAdapter | undefined
  private readonly registeredEndpoints = new Map<string, MeshDeviceEndpointRegistration>()
  private readonly endpointDisposers = new Map<string, () => void>()
  private capabilityHandler?: MeshCapabilityHandler | undefined
  private capabilityDisposer?: (() => void) | undefined
  private capabilityRegistered = false

  constructor(adapter?: MeshRegistryAdapter) {
    this.adapter = adapter
  }

  get localNodeId(): string | undefined {
    return this.adapter?.localNodeId
  }

  get isMeshAttached(): boolean {
    return this.adapter !== undefined
  }

  getCapabilityHandler(): MeshCapabilityHandler | undefined {
    return this.capabilityHandler
  }

  listRegisteredEndpoints(): readonly MeshDeviceEndpointRegistration[] {
    return [...this.registeredEndpoints.values()]
  }

  /**
   * Project a browser session into the host's Mesh registry as an abstract `browser` device node.
   * Emits `@cordisx/protocol/mesh/v1`-compliant `health: 'healthy' | 'degraded' | 'offline'` and
   * NEVER leaks raw `ws://` CDP URLs or debugging ports in metadata!
   */
  registerBrowserEndpoint(descriptor: BrowserMeshEndpointDescriptor): MeshDeviceEndpointRegistration {
    const id = `browser:${descriptor.sessionId}`
    const parentNodeId = this.adapter?.localNodeId
    const zoneIds = filterValidZoneIds(descriptor.zoneIds)
    const registration: MeshDeviceEndpointRegistration = {
      id,
      displayName: descriptor.displayName,
      kind: 'browser',
      deviceClass: 'abstract',
      carrier: 'cdp',
      ...(parentNodeId ? { parentNodeId, hostNodeId: parentNodeId } : {}),
      ...(zoneIds ? { zoneIds } : {}),
      capabilityId: BROWSER_CDP_MESH_CAPABILITY_ID,
      health: descriptor.health,
      metadata: {
        sessionId: descriptor.sessionId,
        ...(descriptor.profileId ? { profileId: descriptor.profileId } : {}),
        mode: descriptor.mode,
        accessLevel: descriptor.accessLevel,
        ...(descriptor.browserVersion ? { browserVersion: descriptor.browserVersion } : {}),
        ...(descriptor.activeUrl ? { activeUrl: descriptor.activeUrl } : {}),
      },
    }
    this.registeredEndpoints.set(id, registration)
    const disposer = this.adapter?.registerMeshDeviceEndpoint(registration)
    if (typeof disposer === 'function') {
      this.endpointDisposers.set(id, disposer)
    } else {
      this.endpointDisposers.delete(id)
    }
    return registration
  }

  unregisterBrowserEndpoint(sessionId: string): void {
    const id = `browser:${sessionId}`
    if (!this.registeredEndpoints.has(id)) return
    this.registeredEndpoints.delete(id)
    const disposer = this.endpointDisposers.get(id)
    this.endpointDisposers.delete(id)
    if (disposer) {
      disposer()
    } else {
      this.adapter?.unregisterMeshDeviceEndpoint(id)
    }
  }

  private buildCapabilityDescriptor(): MeshCapabilityDescriptor {
    const endpoints: MeshCapabilityEndpointRef[] = [...this.registeredEndpoints.values()].map(ep => ({
      id: ep.id,
      label: ep.displayName,
      kind: ep.kind,
      deviceClass: ep.deviceClass,
      carrier: ep.carrier,
      ...(ep.metadata ? { metadata: ep.metadata } : {}),
    }))
    return {
      id: BROWSER_CDP_MESH_CAPABILITY_ID,
      kind: 'browser',
      deviceClass: 'abstract',
      carrier: 'cdp',
      label: 'CDP Browser Control & Review',
      description:
        'Local & remote Chrome DevTools Protocol browser control, DOM review inspection, and viewport streaming.',
      version: '1.0.0',
      available: true,
      transport: 'mesh-tunnel',
      actions: BROWSER_CDP_MESH_ACTIONS,
      actionLevels: BROWSER_CDP_MESH_ACTION_LEVELS,
      defaultAccessLevel: 'disabled',
      ...(endpoints.length > 0 ? { endpoints } : {}),
    }
  }

  /** Register the `#860`-aligned `browser-cdp` capability handler onto the host Mesh capability registry. */
  registerCapabilityHandler(executor: BrowserMeshCapabilityExecutor): MeshCapabilityHandler {
    const handler: MeshCapabilityHandler = {
      id: BROWSER_CDP_MESH_CAPABILITY_ID,
      describe: () => this.buildCapabilityDescriptor(),
      requiredAccessLevel: (action, _params) => getRequiredMeshAccessLevel(action),
      invoke: async (context): Promise<MeshCapabilityInvokeResult> => {
        const startedAt = Date.now()
        if (!Object.hasOwn(ACTION_MIN_ACCESS, context.action)) {
          return {
            ok: false,
            errorCode: 'INVALID_ACTION',
            errorMessage: `Unsupported browser-cdp Mesh action "${context.action}"`,
            durationMs: Math.max(0, Date.now() - startedAt),
          }
        }
        if (!isMeshActionPermitted(context.action, context.accessLevel)) {
          return {
            ok: false,
            errorCode: 'MESH_CAPABILITY_FORBIDDEN',
            errorMessage: `Mesh capability action "${context.action}" denied for accessLevel "${context.accessLevel}"`,
            durationMs: Math.max(0, Date.now() - startedAt),
          }
        }
        try {
          const data = await executor(context.action, context.params, context)
          return {
            ok: true,
            data,
            durationMs: Math.max(0, Date.now() - startedAt),
          }
        } catch (error) {
          const typed = error as { code?: string; message?: string }
          return {
            ok: false,
            errorCode: typeof typed?.code === 'string' ? typed.code : 'BROWSER_CDP_EXECUTION_FAILED',
            errorMessage: error instanceof Error ? error.message : String(error),
            durationMs: Math.max(0, Date.now() - startedAt),
          }
        }
      },
    }
    this.capabilityHandler = handler
    const disposer = this.adapter?.registerMeshCapabilityHandler?.(handler)
    this.capabilityDisposer = typeof disposer === 'function' ? disposer : undefined
    this.capabilityRegistered = true
    return handler
  }

  /** Forward an action to a remote Mesh node's `browser-cdp` capability. */
  async invokeRemoteBrowser(input: {
    readonly nodeId: string
    readonly action: string
    readonly params: Readonly<Record<string, unknown>>
  }): Promise<unknown> {
    if (!this.adapter?.invokeRemoteNodeCapability) {
      const error = new Error(
        `Remote Mesh node "${input.nodeId}" forwarding is unavailable because Mesh is not attached.`,
      ) as Error & { code: string }
      error.code = 'MESH_REMOTE_UNAVAILABLE'
      throw error
    }
    return await this.adapter.invokeRemoteNodeCapability({
      nodeId: input.nodeId,
      capabilityId: BROWSER_CDP_MESH_CAPABILITY_ID,
      action: input.action,
      params: input.params,
    })
  }

  dispose(): void {
    for (const id of [...this.registeredEndpoints.keys()]) {
      this.registeredEndpoints.delete(id)
      const disposer = this.endpointDisposers.get(id)
      this.endpointDisposers.delete(id)
      if (disposer) {
        disposer()
      } else {
        this.adapter?.unregisterMeshDeviceEndpoint(id)
      }
    }
    if (this.capabilityRegistered) {
      this.capabilityRegistered = false
      const disposer = this.capabilityDisposer
      this.capabilityDisposer = undefined
      this.capabilityHandler = undefined
      if (disposer) {
        disposer()
      } else {
        this.adapter?.unregisterMeshCapabilityHandler?.(BROWSER_CDP_MESH_CAPABILITY_ID)
      }
    }
  }
}
