import type { Server } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  BrowserCdpObservabilityHooks,
  BrowserVisualEffectEmitter,
  DiscoveredChromeEndpoint,
  MeshRegistryAdapter,
} from './types.js'
import type { CdpClient, CdpClientOptions } from './cdp-client.js'
import type { DiscoverChromeOptions } from './discovery.js'
import {
  attachBrowserCdpWebSocket,
  type BrowserCdpWebSocketController,
  type BrowserCdpWsUpgradeAuthResult,
  handleBrowserCdpHttpRequest,
} from './http-routes.js'
import { ManagedBrowserProcessManager, type ManagedBrowserProcessManagerOptions } from './process-manager.js'
import { BrowserProfileStore } from './profile-store.js'
import type { BrowserPolicyLike, BrowserPrincipalLike } from './rbac.js'
import { BrowserCdpSessionService } from './session-service.js'

export * from './types.js'
export * from './rbac.js'
export * from './launch-sanitizer.js'
export * from './profile-store.js'
export * from './discovery.js'
export * from './chrome-profile-avatar.js'
export * from './process-manager.js'
export * from './cdp-client.js'
export * from './cdp-connection-pool.js'
export * from './cursor-utils.js'
export * from './focus-rect-probe.js'
export * from './screencast-frame-codec.js'
export * from './adaptive-quality-controller.js'
export * from './h264-stream-encoder.js'
export * from './webrtc-companion.js'
export * from './target-order.js'
export * from './favicon-fetcher.js'
export * from './review-inspector.js'
export * from './mesh-bridge.js'
export * from './session-service.js'
export * from './ws-stream-flow-control.js'
export * from './http-routes.js'

export interface CreateBrowserCdpPluginHostOptions {
  readonly profileStorePath?: string | undefined
  readonly processManagerOptions?: ManagedBrowserProcessManagerOptions | undefined
  readonly meshAdapter?: MeshRegistryAdapter | undefined
  readonly observabilityHooks?: BrowserCdpObservabilityHooks | undefined
  readonly cdpClientFactory?: ((wsUrl: string, options?: CdpClientOptions) => CdpClient) | undefined
  readonly discoverFn?: ((options?: DiscoverChromeOptions) => Promise<readonly DiscoveredChromeEndpoint[]>) | undefined
  readonly fetchFn?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined
  readonly onVisualEffect?: BrowserVisualEffectEmitter | undefined
}

export interface BrowserCdpPluginHost {
  readonly service: BrowserCdpSessionService
  handleHttp(input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly url: URL
    readonly principal: BrowserPrincipalLike
    readonly policy: BrowserPolicyLike
  }): Promise<boolean>
  attachWebSocket(
    server: Server,
    authenticateUpgrade: (
      request: IncomingMessage,
      url: URL,
    ) => Promise<BrowserCdpWsUpgradeAuthResult | undefined>,
  ): BrowserCdpWebSocketController
  close(): Promise<void>
}

/**
 * Convenience factory creating a complete server-side `@cordisx/plugin-browser-cdp` host runtime.
 */
export function createBrowserCdpPluginHost(
  options: CreateBrowserCdpPluginHostOptions = {},
): BrowserCdpPluginHost {
  const profileStore = new BrowserProfileStore({ filePath: options.profileStorePath })
  const processManager = new ManagedBrowserProcessManager(options.processManagerOptions)
  const service = new BrowserCdpSessionService({
    profileStore,
    processManager,
    meshAdapter: options.meshAdapter,
    observabilityHooks: options.observabilityHooks,
    cdpClientFactory: options.cdpClientFactory,
    discoverFn: options.discoverFn,
    fetchFn: options.fetchFn,
    onVisualEffect: options.onVisualEffect,
  })
  const wsControllers: BrowserCdpWebSocketController[] = []

  return {
    service,
    async handleHttp(input) {
      return await handleBrowserCdpHttpRequest({ ...input, service })
    },
    attachWebSocket(server, authenticateUpgrade) {
      const controller = attachBrowserCdpWebSocket({ server, service, authenticateUpgrade })
      wsControllers.push(controller)
      return controller
    },
    async close() {
      await Promise.all(wsControllers.map(c => c.close()))
      wsControllers.length = 0
      await service.close()
    },
  }
}
