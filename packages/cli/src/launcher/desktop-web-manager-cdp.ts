import { openManagerBrowser } from '../cli/manager-command.js'
import { managerRendererGatewayPaths } from '../cli/manager-renderer-gateway.js'
import { ensureManager } from '../cli/manager-supervisor.js'
import { requestManagerEntry, requestManagerLink, requestSupervisorPing } from '../cli/supervisor-control.js'
import { processIdentityStatus, readSupervisorStateResult, type SupervisorState } from '../cli/supervisor-state.js'
import { isManagerDocumentAddress } from '../independent-manager/manager-document-address.js'
import type { CdpSession, CdpTarget } from './cdp-session.js'
import { enableViteLoopbackPermission, restoreViteLoopbackPermission } from './loopback-permissions.js'

export const DESKTOP_WEB_MANAGER_BINDING = '__cordisxDesktopWebManagerRequestV1'
export const DESKTOP_WEB_MANAGER_RECEIVER = '__cordisxDesktopWebManagerReceiveV1'
const MAX_REQUEST_BYTES = 16 * 1024
const DEFAULT_MANAGER_PATH = '/manager/plugins'

export type DesktopWebManagerResolveResult =
  | {
    readonly status: 'ready'
    readonly webOrigin: string
    readonly url: string
    readonly path: string
  }
  | {
    readonly status: 'unavailable'
    readonly path: string
    readonly reason: string
    readonly webOrigin?: string
  }

function normalizeManagerPath(candidate: unknown): string {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 8192) {
    return DEFAULT_MANAGER_PATH
  }
  return isManagerDocumentAddress(candidate) ? candidate : DEFAULT_MANAGER_PATH
}

async function probeLoopbackManagerOrigin(origin: string): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/manager.css`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(1_500),
    })
    return response.ok
  } catch {
    return false
  }
}

async function readReadyGatewayState(
  homeDir: string,
  profileId: string,
): Promise<{ readonly socket: string; readonly state: SupervisorState } | undefined> {
  const paths = managerRendererGatewayPaths(homeDir, profileId)
  const current = await readSupervisorStateResult(paths)
  if (current.status !== 'valid') return undefined
  const { state } = current
  if (state.phase !== 'ready' || typeof state.managerPublicOrigin !== 'string' || !state.managerPublicOrigin) {
    return undefined
  }
  if (await processIdentityStatus(state.pid, state.processStartedAt) !== 'alive') return undefined
  if (!await requestSupervisorPing(paths.socket, state.instanceToken)) return undefined
  if (!await probeLoopbackManagerOrigin(state.managerPublicOrigin)) return undefined
  return { socket: paths.socket, state }
}

export async function resolveDesktopWebManagerEndpoint(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly requestedPath?: unknown
  readonly lastKnownOrigin?: string
  readonly ensure?: typeof ensureManager
}): Promise<DesktopWebManagerResolveResult> {
  const normalizedPath = normalizeManagerPath(input.requestedPath)
  let lastOrigin = input.lastKnownOrigin
  try {
    const existing = await readReadyGatewayState(input.homeDir, input.profileId)
    let socket = existing?.socket
    let state = existing?.state
    if (state === undefined) {
      const env: NodeJS.ProcessEnv = { ...process.env, CORDISX_HOME: input.homeDir }
      const ensured = await (input.ensure ?? ensureManager)(input.profileId, undefined, env)
      socket = ensured.paths.socket
      state = ensured.state
    }
    const webOrigin = state.managerPublicOrigin
    if (typeof webOrigin !== 'string' || !webOrigin) {
      return {
        status: 'unavailable',
        path: normalizedPath,
        reason: 'web-origin-missing',
        ...(lastOrigin === undefined ? {} : { webOrigin: lastOrigin }),
      }
    }
    lastOrigin = webOrigin
    if (!await probeLoopbackManagerOrigin(webOrigin)) {
      return {
        status: 'unavailable',
        path: normalizedPath,
        reason: 'web-origin-unreachable',
        webOrigin,
      }
    }
    if (state.managerDirectOpen) {
      return {
        status: 'ready',
        webOrigin,
        url: `${webOrigin}${normalizedPath}`,
        path: normalizedPath,
      }
    }
    const link = socket === undefined
      ? undefined
      : await requestManagerLink(socket, state.instanceToken, webOrigin)
    if (!link) {
      return {
        status: 'unavailable',
        path: normalizedPath,
        reason: 'manager-link-unavailable',
        webOrigin,
      }
    }
    return {
      status: 'ready',
      webOrigin,
      url: link,
      path: normalizedPath,
    }
  } catch (error) {
    return {
      status: 'unavailable',
      path: normalizedPath,
      reason: error instanceof Error && error.message ? error.message : 'manager-unavailable',
      ...(lastOrigin === undefined ? {} : { webOrigin: lastOrigin }),
    }
  }
}

async function grantClipboardForOrigin(session: CdpSession, origin: string): Promise<void> {
  for (const name of ['clipboard-read-write', 'clipboard-sanitized-write']) {
    await session.send('Browser.setPermission', {
      permission: { name },
      setting: 'granted',
      origin,
      embeddedOrigin: origin,
    }).catch(() => undefined)
  }
}

export async function installDesktopWebManagerCdpBinding(input: {
  readonly session: CdpSession
  readonly target?: CdpTarget
  readonly loopbackModules?: boolean
  readonly homeDir: string
  readonly profileId: string
  readonly token: string
  readonly controller: AbortController
}): Promise<() => void> {
  const { session, target, homeDir, profileId, token, controller } = input
  let bypassEnabledByBinding = false
  let loopbackPermission: { readonly name: string; readonly origin: string } | undefined
  let lastKnownOrigin: string | undefined
  const grantedClipboardOrigins = new Set<string>()

  const ensureFramingReady = async (webOrigin?: string): Promise<void> => {
    if (input.loopbackModules !== true && !bypassEnabledByBinding) {
      if (target !== undefined) {
        loopbackPermission = await enableViteLoopbackPermission(session, target).catch(() => undefined)
      }
      await session.send('Page.setBypassCSP', { enabled: true }).catch(() => undefined)
      bypassEnabledByBinding = true
    }
    if (webOrigin !== undefined && !grantedClipboardOrigins.has(webOrigin)) {
      grantedClipboardOrigins.add(webOrigin)
      await grantClipboardForOrigin(session, webOrigin)
    }
  }

  await session.send('Runtime.addBinding', { name: DESKTOP_WEB_MANAGER_BINDING })
  const removeListener = session.onEvent('Runtime.bindingCalled', params => {
    if (params.name !== DESKTOP_WEB_MANAGER_BINDING || typeof params.payload !== 'string') return
    const payload = params.payload
    void (async () => {
      let requestId = 'invalid'
      try {
        if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
          throw new Error('desktop web manager request exceeds maximum size')
        }
        const parsed = JSON.parse(payload) as {
          readonly version?: unknown
          readonly requestId?: unknown
          readonly token?: unknown
          readonly profileId?: unknown
          readonly operation?: { readonly kind?: unknown; readonly path?: unknown }
        }
        if (typeof parsed.requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(parsed.requestId)) {
          requestId = parsed.requestId
        }
        if (
          parsed.version !== 1 || parsed.token !== token || parsed.profileId !== profileId
          || requestId === 'invalid' || controller.signal.aborted
        ) {
          throw new Error('desktop web manager request scope is invalid')
        }
        const kind = parsed.operation?.kind
        if (kind === 'resolve') {
          const resolved = await resolveDesktopWebManagerEndpoint({
            homeDir,
            profileId,
            requestedPath: parsed.operation?.path,
            ...(lastKnownOrigin === undefined ? {} : { lastKnownOrigin }),
          })
          if (resolved.webOrigin !== undefined) lastKnownOrigin = resolved.webOrigin
          if (resolved.status === 'ready') await ensureFramingReady(resolved.webOrigin)
          await session.send('Runtime.evaluate', {
            expression: `void globalThis.${DESKTOP_WEB_MANAGER_RECEIVER}?.(${
              JSON.stringify(JSON.stringify({ requestId, ok: true, value: resolved }))
            })`,
            allowUnsafeEvalBlockedByCSP: true,
          })
          return
        }
        if (kind === 'open-external') {
          const normalizedPath = normalizeManagerPath(parsed.operation?.path)
          const gateway = await readReadyGatewayState(homeDir, profileId)
          let targetUrl: string | undefined
          if (gateway !== undefined) {
            lastKnownOrigin = gateway.state.managerPublicOrigin
            targetUrl = gateway.state.managerDirectOpen && gateway.state.managerPublicOrigin
              ? `${gateway.state.managerPublicOrigin}${normalizedPath}`
              : await requestManagerEntry(gateway.socket, gateway.state.instanceToken)
          } else {
            const resolved = await resolveDesktopWebManagerEndpoint({
              homeDir,
              profileId,
              requestedPath: normalizedPath,
              ...(lastKnownOrigin === undefined ? {} : { lastKnownOrigin }),
            })
            if (resolved.webOrigin !== undefined) lastKnownOrigin = resolved.webOrigin
            targetUrl = resolved.status === 'ready'
              ? resolved.url
              : lastKnownOrigin === undefined
              ? undefined
              : `${lastKnownOrigin}${normalizedPath}`
          }
          if (!targetUrl) throw new Error('MANAGER_ENTRY_UNAVAILABLE')
          await openManagerBrowser(targetUrl)
          await session.send('Runtime.evaluate', {
            expression: `void globalThis.${DESKTOP_WEB_MANAGER_RECEIVER}?.(${
              JSON.stringify(JSON.stringify({ requestId, ok: true, value: { opened: true, url: targetUrl } }))
            })`,
            allowUnsafeEvalBlockedByCSP: true,
          })
          return
        }
        throw new Error('desktop web manager operation is unsupported')
      } catch (error) {
        await session.send('Runtime.evaluate', {
          expression: `void globalThis.${DESKTOP_WEB_MANAGER_RECEIVER}?.(${
            JSON.stringify(JSON.stringify({
              requestId,
              ok: false,
              error: error instanceof Error ? error.message : 'desktop web manager request failed',
            }))
          })`,
          allowUnsafeEvalBlockedByCSP: true,
        }).catch(() => undefined)
      }
    })()
  })

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    removeListener()
    if (!session.isClosed()) {
      void session.send('Runtime.removeBinding', { name: DESKTOP_WEB_MANAGER_BINDING }).catch(() => undefined)
      if (bypassEnabledByBinding) {
        void session.send('Page.setBypassCSP', { enabled: false }).catch(() => undefined)
        void restoreViteLoopbackPermission(session, loopbackPermission).catch(() => undefined)
      }
    }
  }
  controller.signal.addEventListener('abort', cleanup, { once: true })
  return cleanup
}
