import type { IncomingMessage, Server } from 'node:http'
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
