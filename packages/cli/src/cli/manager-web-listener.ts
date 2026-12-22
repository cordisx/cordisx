import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import {
  attachManagerWebStream,
  type ManagerWebStreamAuthorizer,
  type ManagerWebStreamSessionView,
} from './manager-web-stream.js'
import type { ManagerPrincipal } from './manager-auth-principal.js'
import {
  configuredPublicOrigins,
  type HomeConfigWebAccess,
  resolveMatchingPublicOrigin,
} from '../config/home-config-web-auth.js'
import { isManagerBrowserOrigin } from '../independent-manager/manager-browser-origin.js'
import type { ManagerRecoveryStore } from './manager-recovery-store.js'

/** Build the deduplicated allowlist of configured public origins for the public listener. */
export function buildPublicOriginAllowlist(
  webAccess: HomeConfigWebAccess | undefined,
  publicOrigin: string | undefined,
): readonly string[] {
  const configured = configuredPublicOrigins(webAccess)
  return publicOrigin && !configured.includes(publicOrigin)
    ? [publicOrigin, ...configured]
    : configured
}

/** Create a request-scoped origin/authority resolver shared by HTTP, WebSocket, and CDP listeners. */
export function createListenerOriginResolver(input: {
  readonly publicAllowlist: readonly string[]
  readonly getManagerOrigin: () => string
  readonly getAuthority: () => string
  readonly getPublicListenerOrigin: () => string | undefined
  readonly getPublicListenerAuthority: () => string | undefined
}) {
  return (request: IncomingMessage | undefined, isPublicListener: boolean) =>
    resolveListenerRequestOrigin({
      ...(request ? { request } : {}),
      isPublicListener,
      publicAllowlist: input.publicAllowlist,
      managerOrigin: input.getManagerOrigin(),
      authority: input.getAuthority(),
      publicListenerOrigin: input.getPublicListenerOrigin(),
      publicListenerAuthority: input.getPublicListenerAuthority(),
    })
}

/** Resolve the effective origin and authority for an HTTP or WebSocket request. */
export function resolveListenerRequestOrigin(input: {
  readonly request?: IncomingMessage | undefined
  readonly isPublicListener: boolean
  readonly publicAllowlist: readonly string[]
  readonly managerOrigin: string
  readonly authority: string
  readonly publicListenerOrigin?: string | undefined
  readonly publicListenerAuthority?: string | undefined
}): {
  readonly effectiveOrigin: string
  readonly effectiveAuthority: string
  readonly publicHostRejected: boolean
} {
  if (!input.isPublicListener) {
    return {
      effectiveOrigin: input.managerOrigin,
      effectiveAuthority: input.authority,
      publicHostRejected: false,
    }
  }
  const host = input.request?.headers.host
  if (input.publicAllowlist.length > 0) {
    const matched = resolveMatchingPublicOrigin({
      configuredOrigins: input.publicAllowlist,
      requestHost: host,
      forwardedHost: input.request?.headers['x-forwarded-host'],
      forwardedProto: input.request?.headers['x-forwarded-proto'],
    })
    if (matched === undefined) {
      return {
        effectiveOrigin: input.publicListenerOrigin ?? `http://${host ?? input.authority}`,
        effectiveAuthority: input.publicListenerAuthority ?? host ?? input.authority,
        publicHostRejected: true,
      }
    }
    return {
      effectiveOrigin: matched,
      effectiveAuthority: new URL(matched).host,
      publicHostRejected: false,
    }
  }
  const dynamicOrigin = host && isManagerBrowserOrigin(`http://${host}`) ? `http://${host}` : undefined
  return {
    effectiveOrigin: dynamicOrigin ?? input.publicListenerOrigin ?? `http://${host ?? input.authority}`,
    effectiveAuthority: host ?? input.authority,
    publicHostRejected: false,
  }
}

/** Keep a service-owned local Web origin stable across owner restarts. */
export async function listenManagerWeb(server: Server, recovery?: ManagerRecoveryStore): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(recovery?.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MANAGER_LISTEN_FAILED')
  try {
    recovery?.setPort(address.port)
  } catch (error) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }
  return `http://127.0.0.1:${address.port}`
}

/** Bind an optional deployer-configured LAN/public HTTP listener (never allowing direct loopback auth). */
export async function listenManagerWebPublic(
  server: Server,
  host: string,
  port: number,
): Promise<{ readonly host: string; readonly port: number }> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MANAGER_PUBLIC_LISTEN_FAILED')
  return { host: address.address, port: address.port }
}

/** Close an HTTP server after terminating active keep-alive connections. */
export async function closeHttpServer(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

/** Start the optional LAN/public HTTP listener and bind its stream/CDP handlers. */
export async function startPublicManagerWebListener<TStream>(input: {
  readonly webAccess: HomeConfigWebAccess
  readonly publicAllowlist: readonly string[]
  readonly handleHttpRequest: (request: IncomingMessage, response: ServerResponse, isPublic: boolean) => void
  readonly onUnavailable?: (() => void) | undefined
  readonly resolveRequestOrigin: (req: IncomingMessage | undefined, isPublic: boolean) => {
    readonly effectiveOrigin: string
    readonly effectiveAuthority: string
  }
  readonly attachStream: (
    targetServer: Server,
    getAuthority: (req?: IncomingMessage) => string,
    getManagerOrigin: (req?: IncomingMessage) => string,
    trustForwardedHost?: boolean,
  ) => TStream
  readonly attachCdpServer: (server: Server, getOrigin: () => string) => void
}): Promise<{
  readonly publicServer: Server
  readonly publicListenerOrigin: string
  readonly publicListenerAuthority: string | undefined
  readonly publicStreamController: TStream
}> {
  const bindHost = input.webAccess.bindHost ?? '0.0.0.0'
  const publicServer = createServer((request, response) => void input.handleHttpRequest(request, response, true))
  if (input.onUnavailable) publicServer.on('error', input.onUnavailable)
  const bound = await listenManagerWebPublic(publicServer, bindHost, input.webAccess.port ?? 19646)
  const primary = input.webAccess.publicOrigin ?? input.publicAllowlist[0]
  const publicListenerOrigin = primary ?? `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${bound.port}`
  const publicListenerAuthority = primary ? new URL(primary).host : undefined
  const resolvePublicOrigin = (req?: IncomingMessage) => input.resolveRequestOrigin(req, true).effectiveOrigin
  const publicStreamController = input.attachStream(
    publicServer,
    req => input.resolveRequestOrigin(req, true).effectiveAuthority,
    resolvePublicOrigin,
    input.publicAllowlist.length > 0,
  )
  input.attachCdpServer(publicServer, resolvePublicOrigin)
  return { publicServer, publicListenerOrigin, publicListenerAuthority, publicStreamController }
}

export type ManagerWebStreamController = ReturnType<typeof attachManagerWebStream>

export interface ManagerWebStreamSetup {
  readonly owner: ManagerOwner
  readonly hub: SessionRealtimeHub
  readonly getSession: (token: string) => ManagerWebStreamSessionView | undefined
  readonly rendererGateway?: ManagerRendererGatewayProof | undefined
  readonly authorizeSubscription?: ManagerWebStreamAuthorizer | undefined
  readonly authorizePrincipal: ManagerWebStreamAuthorizer
  readonly ignorePathnames?: readonly string[] | undefined
}

/** Start the local and optional public Manager Web servers and attach stream/CDP handlers. */
export async function startManagerWebServers(input: {
  readonly server: Server
  readonly publicOrigin: string | undefined
  readonly recovery: ManagerRecoveryStore | undefined
  readonly webAccess: HomeConfigWebAccess | undefined
  readonly publicAllowlist: readonly string[]
  readonly handleHttpRequest: (request: IncomingMessage, response: ServerResponse, isPublic: boolean) => void
  readonly onUnavailable?: (() => void) | undefined
  readonly resolveRequestOrigin: (req: IncomingMessage | undefined, isPublic: boolean) => {
    readonly effectiveOrigin: string
    readonly effectiveAuthority: string
  }
  readonly stream: ManagerWebStreamSetup | undefined
  readonly attachCdpServer: (server: Server, getOrigin: () => string) => void
  readonly onLocalOrigin: (managerOrigin: string, authority: string) => void
}): Promise<{
  readonly localOrigin: string
  readonly streamController: ReturnType<typeof attachManagerWebStream> | undefined
  readonly publicServer?: Server | undefined
  readonly publicListenerOrigin?: string | undefined
  readonly publicListenerAuthority?: string | undefined
  readonly publicStreamController?: ReturnType<typeof attachManagerWebStream> | undefined
}> {
  const attachStream = (
    targetServer: Server,
    getAuthority: (req?: IncomingMessage) => string,
    getManagerOrigin: (req?: IncomingMessage) => string,
    trustForwardedHost = false,
  ) =>
    input.stream
      ? attachManagerWebStream({
        server: targetServer,
        owner: input.stream.owner,
        hub: input.stream.hub,
        getAuthority,
        getManagerOrigin,
        getSession: input.stream.getSession,
        ...(input.stream.rendererGateway === undefined ? {} : { rendererGateway: input.stream.rendererGateway }),
        ...(input.stream.authorizeSubscription === undefined
          ? {}
          : { authorizeSubscription: input.stream.authorizeSubscription }),
        authorizePrincipal: input.stream.authorizePrincipal,
        ...(input.stream.ignorePathnames ? { ignorePathnames: input.stream.ignorePathnames } : {}),
        ...(trustForwardedHost ? { trustForwardedHost: true } : {}),
      })
      : undefined
  if (input.onUnavailable) input.server.on('error', input.onUnavailable)
  const localOrigin = await listenManagerWeb(
    input.server,
    input.publicOrigin === undefined ? input.recovery : undefined,
  )
  const managerOrigin = input.publicOrigin ?? localOrigin
  const authority = new URL(managerOrigin).host
  input.onLocalOrigin(managerOrigin, authority)
  const streamController = attachStream(input.server, () => authority, () => managerOrigin)
  input.attachCdpServer(input.server, () => managerOrigin)
  if (!input.webAccess?.enabled) return { localOrigin, streamController }
  const pub = await startPublicManagerWebListener({
    webAccess: input.webAccess,
    publicAllowlist: input.publicAllowlist,
    handleHttpRequest: input.handleHttpRequest,
    onUnavailable: input.onUnavailable,
    resolveRequestOrigin: input.resolveRequestOrigin,
    attachStream,
    attachCdpServer: input.attachCdpServer,
  })
  return { localOrigin, streamController, ...pub }
}

/** Tear down Manager Web timers, caches, sessions, streams, bridges, and listeners. */
export async function closeManagerWebResources(input: {
  readonly preserveResume: boolean
  readonly syncClose: () => void
  readonly closeBootstraps: () => Promise<void>
  readonly closeDirectAttempts: () => void
  readonly retireSessions: (preserve: boolean) => Promise<void>
  readonly closeStreamsAndBridges: () => Promise<void>
  readonly closeResumes: (preserve: boolean) => void
  readonly server: Server
  readonly publicServer?: Server | undefined
}): Promise<void> {
  input.syncClose()
  await input.closeBootstraps()
  input.closeDirectAttempts()
  await input.retireSessions(input.preserveResume)
  await input.closeStreamsAndBridges()
  input.closeResumes(input.preserveResume)
  await closeHttpServer(input.server)
  if (input.publicServer) await closeHttpServer(input.publicServer)
}
