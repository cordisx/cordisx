import type {
  BrowserMeshAccessLevel,
  BrowserProfileMode,
  MeshCapabilityHandler,
  MeshCapabilityInvokeContext,
  MeshDeviceEndpointRegistration,
  MeshRegistryAdapter,
} from './types.js'

export const BROWSER_CDP_MESH_CAPABILITY_ID = 'browser-cdp'

const ACCESS_RANK: Readonly<Record<BrowserMeshAccessLevel, number>> = {
  disabled: 0,
  'view-only': 1,
  'comment-inspect': 2,
  interact: 3,
  'full-control': 4,
}

const ACTION_MIN_ACCESS: Readonly<Record<string, BrowserMeshAccessLevel>> = {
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
}

export const BROWSER_CDP_MESH_ACTIONS: readonly string[] = Object.freeze(Object.keys(ACTION_MIN_ACCESS))

/** Check whether an effective Mesh `accessLevel` authorizes a `browser-cdp` action. */
export function isMeshActionPermitted(action: string, accessLevel: BrowserMeshAccessLevel): boolean {
  const required = ACTION_MIN_ACCESS[action]
  if (!required) return false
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
  readonly health: 'online' | 'degraded' | 'offline'
}

export type BrowserMeshCapabilityExecutor = (
  action: string,
  params: Readonly<Record<string, unknown>>,
  context: MeshCapabilityInvokeContext,
) => Promise<unknown>

/**
 * Projects connected/launched CDP browsers as first-class abstract Mesh devices
 * (`kind: 'browser'`, `deviceClass: 'abstract'`, `carrier: 'cdp'`, `parentNodeId: localNodeId`)
 * and registers the `browser-cdp` Mesh capability handler when a Mesh registry is attached.
 * Gracefully degrades to standalone tracking when Mesh is disabled.
 */
export class BrowserCdpMeshBridge {
  private readonly adapter?: MeshRegistryAdapter | undefined
  private readonly registeredEndpoints = new Map<string, MeshDeviceEndpointRegistration>()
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

  listRegisteredEndpoints(): readonly MeshDeviceEndpointRegistration[] {
    return [...this.registeredEndpoints.values()]
  }

  /**
   * Project a browser session into the host's Mesh registry as an abstract `browser` device node.
   * Never leaks raw `ws://` CDP URLs or debugging ports in metadata!
   */
  registerBrowserEndpoint(descriptor: BrowserMeshEndpointDescriptor): MeshDeviceEndpointRegistration {
    const id = `browser:${descriptor.sessionId}`
    const registration: MeshDeviceEndpointRegistration = {
      id,
      displayName: descriptor.displayName,
      kind: 'browser',
      deviceClass: 'abstract',
      carrier: 'cdp',
      parentNodeId: this.adapter?.localNodeId,
      zoneIds: descriptor.zoneIds,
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
    this.adapter?.registerMeshDeviceEndpoint(registration)
    return registration
  }

  unregisterBrowserEndpoint(sessionId: string): void {
    const id = `browser:${sessionId}`
    if (!this.registeredEndpoints.has(id)) return
    this.registeredEndpoints.delete(id)
    this.adapter?.unregisterMeshDeviceEndpoint(id)
  }

  /** Register the `browser-cdp` capability handler onto the host Mesh capability registry. */
  registerCapabilityHandler(executor: BrowserMeshCapabilityExecutor): MeshCapabilityHandler {
    const handler: MeshCapabilityHandler = {
      capabilityId: BROWSER_CDP_MESH_CAPABILITY_ID,
      kind: 'browser',
      label: 'CDP Browser Control & Review',
      version: '1.0.0',
      actions: BROWSER_CDP_MESH_ACTIONS,
      invoke: async (action, params, context) => {
        if (!isMeshActionPermitted(action, context.accessLevel)) {
          const error = new Error(
            `Mesh capability action "${action}" denied for accessLevel "${context.accessLevel}"`,
          ) as Error & { code: string }
          error.code = 'MESH_CAPABILITY_FORBIDDEN'
          throw error
        }
        return await executor(action, params, context)
      },
    }
    this.adapter?.registerMeshCapabilityHandler?.(handler)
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
      this.adapter?.unregisterMeshDeviceEndpoint(id)
    }
    if (this.capabilityRegistered) {
      this.capabilityRegistered = false
      this.adapter?.unregisterMeshCapabilityHandler?.(BROWSER_CDP_MESH_CAPABILITY_ID)
    }
  }
}
