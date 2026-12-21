import type { HomeConfigWebAccess } from '../config/home-config-web-auth.js'
import type { ConfigLayerProvider } from '../config/layered-config.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { LocalMultiRuntimeHistoryCatalog, UsageOverviewService } from '../local-history/index.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import type { PaneCommandHub } from '../pane-control/command-hub.js'
import type { QuotaService } from '../quota/service.js'
import type { RuntimeProfilesService } from '../quota/runtime-profiles-service.js'
import type { AuthProviderRegistry } from './manager-auth-providers.js'
import type { ManagerRecoveryStore } from './manager-recovery-store.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { ManagerWebDevelopmentSource } from './manager-web-development.js'
import type { ReadSharedSessionFn } from './manager-web-share-routes.js'
import type { ManagerWebStreamAuthorizer } from './manager-web-stream.js'

export interface StartManagerWebOptions {
  /** Private supervisor identity; it must never be supplied by the browser. */
  readonly rendererGateway?: ManagerRendererGatewayProof
  /** Browser-facing origin when a separately configured ingress is used. */
  readonly publicOrigin?: string
  /** Service-owned recovery survives a new owner generation. */
  readonly recovery?: ManagerRecoveryStore
  /** Browser-facing hostname templates corresponding to the owner's local console listeners. */
  readonly publicConsoleOriginTemplates?: readonly string[]
  /** A service-owned gateway reports a failed listener to its owner. */
  readonly onUnavailable?: () => void
  /** Local-only source development revision feed. */
  readonly development?: ManagerWebDevelopmentSource
  /** Optional CordisX home directory override for attachment staging. */
  readonly homeDir?: string
  /** Optional real-time event fan-out hub for `/api/renderer/stream`. */
  readonly realtimeHub?: SessionRealtimeHub
  /** Optional custom authorization check for `/api/renderer/stream` subscriptions. */
  readonly authorizeStreamSubscription?: ManagerWebStreamAuthorizer
  /** Optional deployer-configured LAN/public Web listener (never permits direct loopback auth). */
  readonly webAccess?: HomeConfigWebAccess
  /** Optional pluggable auth provider registry (defaults to Host global registry + discovered auth plugins). */
  readonly authProviderRegistry?: AuthProviderRegistry
  /** Optional extra directories to scan for `cordisx.auth-provider/v1` plugin packages. */
  readonly authProviderPluginDirs?: readonly string[]
  /** Explicitly enable/disable automatic auth provider plugin discovery (defaults to true when no custom registry is supplied). */
  readonly discoverAuthPlugins?: boolean
  /** Optional HTTP fetch seam for auth providers in tests. */
  readonly authProviderFetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Optional API base URL override for auth providers in tests. */
  readonly authProviderApiBaseUrl?: string
  /** Optional instance-scoped cookie suffix for multi-instance OAuth state/PKCE cookie isolation. */
  readonly authCookieSuffix?: string
  /** Optional environment override for reading auth secrets/config. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional symmetric Peer-to-Peer Mesh service (`/mesh/v1/*` and `/api/mesh/*`). */
  readonly meshService?: MeshNodeService
  /** Optional Host read-only session reader for `/s/:token.json` anonymous share JSON exports. */
  readonly readSharedSession?: ReadSharedSessionFn | undefined
  /** Optional shared multi-runtime history catalog for usage analytics. */
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog | undefined
  /** Optional pre-configured usage overview service (useful for tests). */
  readonly usageOverview?: UsageOverviewService | undefined
  /** Optional pre-configured quota service (useful for tests). */
  readonly quotaService?: QuotaService | undefined
  /** Optional pre-configured runtime profiles service (useful for tests). */
  readonly runtimeProfilesService?: RuntimeProfilesService | undefined
  /** Optional reserved `team` configuration layer provider plugged into the layered config engine. */
  readonly teamConfigLayerProvider?: ConfigLayerProvider
  /** Enable/disable automatic `@cordisx/plugin-browser-cdp` server/Mesh runtime wiring (defaults to true). */
  readonly discoverBrowserCdpPlugin?: boolean
  /** Optional extra directories to scan for `@cordisx/plugin-browser-cdp`. */
  readonly browserCdpPluginDirs?: readonly string[]
  /** Optional host options forwarded to `createBrowserCdpPluginHost` (primarily for tests). */
  readonly browserCdpHostOptions?: Readonly<Record<string, unknown>>
  /** Optional shared AI UI pane command hub (`/api/pane-control/*`). */
  readonly paneCommandHub?: PaneCommandHub
}
