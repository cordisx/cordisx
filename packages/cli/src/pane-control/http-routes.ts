import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { managerWebBody, managerWebJson } from '../cli/manager-web-http.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { PaneCommandHub } from './command-hub.js'
import {
  PANE_CONTROL_API_PREFIX,
  PANE_CONTROL_COMMANDS_PATH,
  PANE_CONTROL_SCHEMA_VERSION,
  PANE_CONTROL_STATE_PATH,
  PANE_CONTROL_STREAM_PATH,
  type PaneControlCommand,
  parsePaneControlCommandInput,
  parsePaneStateSyncInput,
} from './contracts.js'

const DEFAULT_SSE_HEARTBEAT_MS = 25_000

function isHubAdmin(principal: ManagerPrincipal, policy: EvaluatedPermissionPolicy): boolean {
  return policy.isAdmin || isAdminPrincipal(principal) || principal.kind === 'owner'
}

function canIssuePaneCommands(principal: ManagerPrincipal, policy: EvaluatedPermissionPolicy): boolean {
  return isHubAdmin(principal, policy) || policy.can('host.tasks.write')
}

function formatSseCommandFrame(command: PaneControlCommand): string {
  return `id: ${command.commandId}\ndata: ${JSON.stringify(command)}\n\n`
}

export interface HandlePaneControlHttpOptions {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly hub: PaneCommandHub
  readonly activeSession?: () => boolean
  readonly heartbeatIntervalMs?: number
}

/**
 * Authenticated RBAC-gated HTTP & SSE routes for AI UI Pane Control:
 * - `GET  /api/pane-control/stream`   — live SSE command stream (`EventSource` compatible)
 * - `POST /api/pane-control/commands` — enqueue & broadcast a `PaneControlCommand`
 * - `POST /api/pane-control/state`    — sync connected client's open pane snapshot
 * - `GET  /api/pane-control/state`    — query currently open panes (`?conversationId=...`)
 */
export async function handlePaneControlHttpRoutes(options: HandlePaneControlHttpOptions): Promise<boolean> {
  const { request, response, url, principal, policy, hub } = options
  if (url.pathname !== PANE_CONTROL_API_PREFIX && !url.pathname.startsWith(`${PANE_CONTROL_API_PREFIX}/`)) {
    return false
  }

  if (isGuestPrincipal(principal)) {
    managerWebJson(response, 403, {
      ok: false,
      error: 'FORBIDDEN',
      message: 'Guest principals cannot access pane control',
    })
    return true
  }

  const isAdmin = isHubAdmin(principal, policy)
  const method = request.method ?? 'GET'

  // 1. Live SSE stream: GET /api/pane-control/stream
  if (url.pathname === PANE_CONTROL_STREAM_PATH) {
    if (method !== 'GET') {
      managerWebJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }

    const conversationId = url.searchParams.get('conversationId')?.trim() || undefined
    const requestedClientId = url.searchParams.get('clientId')?.trim() || undefined
    const lastEventIdHeader = request.headers['last-event-id']
    const sinceCommandId = url.searchParams.get('since')?.trim()
      || (typeof lastEventIdHeader === 'string' ? lastEventIdHeader.trim() : undefined)
      || undefined

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.flushHeaders?.()

    let cleanedUp = false
    let heartbeatTimer: NodeJS.Timeout | undefined
    let unsubscribe: (() => void) | undefined

    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = undefined
      }
      unsubscribe?.()
      unsubscribe = undefined
      if (!response.writableEnded && !response.destroyed) {
        try {
          response.end()
        } catch {
          // Ignore close errors.
        }
      }
    }

    const writeChunk = (chunk: string): boolean => {
      if (cleanedUp || response.destroyed || response.writableEnded) return false
      if (options.activeSession && !options.activeSession()) {
        cleanup()
        return false
      }
      try {
        response.write(chunk)
        return true
      } catch {
        cleanup()
        return false
      }
    }

    let subscribed: { readonly clientId: string; readonly unsubscribe: () => void }
    try {
      subscribed = hub.subscribe({
        ...(requestedClientId ? { clientId: requestedClientId } : {}),
        accountId: principal.accountId,
        isAdmin,
        ...(conversationId ? { conversationId } : {}),
        sendCommand: command => writeChunk(formatSseCommandFrame(command)),
        close: cleanup,
      })
    } catch {
      cleanup()
      return true
    }
    unsubscribe = subscribed.unsubscribe

    writeChunk(
      `event: ready\ndata: ${
        JSON.stringify({
          schemaVersion: PANE_CONTROL_SCHEMA_VERSION,
          clientId: subscribed.clientId,
          ...(conversationId ? { conversationId } : {}),
        })
      }\n\n`,
    )

    if (sinceCommandId) {
      const backlog = hub.listRecentCommands({
        accountId: principal.accountId,
        isAdmin,
        sinceCommandId,
        ...(conversationId ? { conversationId } : {}),
      })
      for (const cmd of backlog) {
        if (!writeChunk(formatSseCommandFrame(cmd))) break
      }
    }

    const heartbeatMs = Math.max(1_000, options.heartbeatIntervalMs ?? DEFAULT_SSE_HEARTBEAT_MS)
    heartbeatTimer = setInterval(() => {
      if (!writeChunk(': ping\n\n')) {
        cleanup()
      }
    }, heartbeatMs)
    heartbeatTimer.unref()

    request.once('close', cleanup)
    response.once('close', cleanup)
    return true
  }

  // 2. Dispatch pane command: POST /api/pane-control/commands
  if (url.pathname === PANE_CONTROL_COMMANDS_PATH) {
    if (method === 'GET') {
      const conversationId = url.searchParams.get('conversationId')?.trim() || undefined
      const sinceCommandId = url.searchParams.get('since')?.trim() || undefined
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw && /^\d+$/u.test(limitRaw) ? Math.min(100, Number.parseInt(limitRaw, 10)) : undefined
      const commands = hub.listRecentCommands({
        accountId: principal.accountId,
        isAdmin,
        ...(sinceCommandId ? { sinceCommandId } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      managerWebJson(response, 200, {
        schemaVersion: PANE_CONTROL_SCHEMA_VERSION,
        ok: true,
        commands,
      })
      return true
    }
    if (method !== 'POST') {
      managerWebJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (!canIssuePaneCommands(principal, policy)) {
      managerWebJson(response, 403, {
        ok: false,
        error: 'FORBIDDEN',
        requiredScope: 'host.tasks.write',
        message: 'Permission host.tasks.write is required to issue pane commands',
      })
      return true
    }
    let rawBody: unknown
    try {
      rawBody = await managerWebBody(request)
    } catch {
      managerWebJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Invalid JSON request body' })
      return true
    }
    const parsed = parsePaneControlCommandInput(rawBody)
    if (!parsed.ok) {
      managerWebJson(response, 400, { ok: false, error: parsed.error, message: parsed.message })
      return true
    }
    const dispatched = hub.dispatch(parsed.value, {
      accountId: principal.accountId,
      isAdmin,
      ...(principal.displayName ? { displayName: principal.displayName } : {}),
    })
    managerWebJson(response, 200, dispatched)
    return true
  }

  // 3. Sync & query open pane state: POST|GET /api/pane-control/state
  if (url.pathname === PANE_CONTROL_STATE_PATH) {
    if (method === 'GET') {
      const conversationId = url.searchParams.get('conversationId')?.trim() || undefined
      const result = hub.queryState({
        accountId: principal.accountId,
        isAdmin,
        ...(conversationId ? { conversationId } : {}),
      })
      managerWebJson(response, 200, result)
      return true
    }
    if (method === 'POST') {
      let rawBody: unknown
      try {
        rawBody = await managerWebBody(request)
      } catch {
        managerWebJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Invalid JSON request body' })
        return true
      }
      const parsed = parsePaneStateSyncInput(rawBody)
      if (!parsed.ok) {
        managerWebJson(response, 400, { ok: false, error: parsed.error, message: parsed.message })
        return true
      }
      const snapshot = hub.syncState(parsed.value, {
        accountId: principal.accountId,
        isAdmin,
      })
      managerWebJson(response, 200, {
        schemaVersion: PANE_CONTROL_SCHEMA_VERSION,
        ok: true,
        snapshot,
      })
      return true
    }
    managerWebJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  managerWebJson(response, 404, { ok: false, error: 'NOT_FOUND' })
  return true
}

export interface ManagerWebPaneControlBridge {
  readonly hub: PaneCommandHub
  handleHttp(input: Omit<HandlePaneControlHttpOptions, 'hub'>): Promise<boolean>
  close(): void
}

/**
 * Convenience bridge used by `startManagerWeb` to keep `PaneCommandHub` lifecycle
 * and `/api/pane-control/*` dispatch cleanly encapsulated outside `manager-web.ts`.
 */
export function createManagerWebPaneControlBridge(
  externalHub?: PaneCommandHub,
): ManagerWebPaneControlBridge {
  const hub = externalHub ?? new PaneCommandHub()
  return {
    hub,
    handleHttp: input => handlePaneControlHttpRoutes({ ...input, hub }),
    close() {
      if (!externalHub) hub.close()
    },
  }
}
