import type { IncomingMessage, ServerResponse } from 'node:http'
import { isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { getDefaultPaneEffectsHub, type PaneEffectsHub } from './effects-hub.js'
import {
  isValidPaneVisualEffectAction,
  isValidPaneVisualEffectActor,
  PANE_EFFECTS_EMIT_PATH,
  PANE_EFFECTS_STREAM_PATH,
  type PaneVisualEffectEvent,
  type PaneVisualEffectFilter,
  type PaneVisualEffectInput,
  sanitizeBoundedString,
  sanitizeEffectId,
  sanitizeFiniteCoordinate,
  sanitizePaneEffectBox,
  sanitizePositiveDimension,
} from './types.js'

const MAX_EMIT_BODY_BYTES = 16 * 1024
const DEFAULT_SSE_KEEPALIVE_MS = 20_000

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(payload))
}

function writeSseEvent(response: ServerResponse, event: PaneVisualEffectEvent): void {
  if (response.writableEnded || response.destroyed) return
  response.write(`id: ${event.id}\nevent: pane-effect\ndata: ${JSON.stringify(event)}\n\n`)
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_EMIT_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      const err = new Error('Request payload too large') as Error & { status: number; code: string }
      err.status = 413
      err.code = 'PAYLOAD_TOO_LARGE'
      throw err
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    const err = new Error('Invalid JSON payload') as Error & { status: number; code: string }
    err.status = 400
    err.code = 'INVALID_JSON'
    throw err
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Payload must be a JSON object') as Error & { status: number; code: string }
    err.status = 400
    err.code = 'INVALID_REQUEST'
    throw err
  }
  return parsed as Record<string, unknown>
}

export interface HandlePaneEffectsHttpInput {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy?: EvaluatedPermissionPolicy | undefined
  readonly signal?: AbortSignal | undefined
  readonly hub?: PaneEffectsHub | undefined
  readonly keepAliveMs?: number | undefined
}

/**
 * Authenticated, RBAC-gated HTTP routes for real-time pane visual action effects:
 * - `GET  /api/pane-effects/stream?nodeId=...&paneType=...&targetKey=...` (SSE stream)
 * - `POST /api/pane-effects/emit` (local UI / plugin visual effect emitter)
 */
export async function handlePaneEffectsHttpRequest(input: HandlePaneEffectsHttpInput): Promise<boolean> {
  const { request, response, url, principal } = input
  const pathname = url.pathname
  if (pathname !== PANE_EFFECTS_STREAM_PATH && pathname !== PANE_EFFECTS_EMIT_PATH) {
    return false
  }

  // Strictly block guest share viewers from observing or emitting host/remote visual effects.
  if (isGuestPrincipal(principal)) {
    sendJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }

  const hub = input.hub ?? getDefaultPaneEffectsHub()
  const method = (request.method ?? 'GET').toUpperCase()

  if (pathname === PANE_EFFECTS_STREAM_PATH) {
    if (method !== 'GET') {
      sendJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }

    const nodeId = sanitizeBoundedString(url.searchParams.get('nodeId'), 128)
    const paneType = sanitizeBoundedString(url.searchParams.get('paneType'), 64)
    const targetKey = sanitizeBoundedString(url.searchParams.get('targetKey'), 160)
    const filter: PaneVisualEffectFilter = {
      ...(nodeId ? { nodeId } : {}),
      ...(paneType ? { paneType } : {}),
      ...(targetKey ? { targetKey } : {}),
    }

    const headerLastId = typeof request.headers['last-event-id'] === 'string'
      ? request.headers['last-event-id']
      : undefined
    const sinceId = sanitizeEffectId(url.searchParams.get('since') ?? headerLastId)

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.flushHeaders?.()
    response.write('event: connected\ndata: {"ok":true}\n\n')

    if (sinceId) {
      for (const replayEvent of hub.getRecent(filter, { sinceId, limit: 24 })) {
        writeSseEvent(response, replayEvent)
      }
    }

    const unsubscribe = hub.subscribe(event => {
      writeSseEvent(response, event)
    }, filter)

    const keepAliveMs = Math.max(1_000, input.keepAliveMs ?? DEFAULT_SSE_KEEPALIVE_MS)
    const keepAliveTimer = setInterval(() => {
      if (response.writableEnded || response.destroyed) {
        cleanup()
        return
      }
      response.write(': keepalive\n\n')
    }, keepAliveMs)
    keepAliveTimer.unref?.()

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(keepAliveTimer)
      unsubscribe()
      input.signal?.removeEventListener('abort', onAbort)
      request.off('close', cleanup)
      response.off('close', cleanup)
      response.off('error', cleanup)
    }
    const onAbort = () => {
      cleanup()
      if (!response.writableEnded && !response.destroyed) {
        response.end()
      }
    }

    input.signal?.addEventListener('abort', onAbort, { once: true })
    request.once('close', cleanup)
    response.once('close', cleanup)
    response.once('error', cleanup)
    return true
  }

  // POST /api/pane-effects/emit
  if (method !== 'POST') {
    sendJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  // Read-only viewer accounts cannot forge/emit pane visual effects.
  if (principal.role === 'viewer' && !input.policy?.isAdmin) {
    sendJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'viewer-cannot-emit-pane-effects' })
    return true
  }

  let body: Record<string, unknown>
  try {
    body = await readJsonBody(request)
  } catch (error) {
    const err = error as Error & { status?: number; code?: string }
    sendJson(response, err.status ?? 400, { ok: false, error: err.code ?? 'INVALID_REQUEST', message: err.message })
    return true
  }

  const paneType = sanitizeBoundedString(body.paneType, 64)
  if (!paneType) {
    sendJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'paneType is required' })
    return true
  }
  if (!isValidPaneVisualEffectAction(body.action)) {
    sendJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Invalid pane visual effect action' })
    return true
  }
  const actor = isValidPaneVisualEffectActor(body.actor) ? body.actor : 'user'

  const id = sanitizeEffectId(body.id)
  const ts = typeof body.ts === 'number' && Number.isFinite(body.ts) ? body.ts : undefined
  const nodeId = sanitizeBoundedString(body.nodeId, 128)
  const targetKey = sanitizeBoundedString(body.targetKey, 160)
  const x = sanitizeFiniteCoordinate(body.x)
  const y = sanitizeFiniteCoordinate(body.y)
  const endX = sanitizeFiniteCoordinate(body.endX)
  const endY = sanitizeFiniteCoordinate(body.endY)
  const viewportWidth = sanitizePositiveDimension(body.viewportWidth)
  const viewportHeight = sanitizePositiveDimension(body.viewportHeight)
  const deltaX = sanitizeFiniteCoordinate(body.deltaX)
  const deltaY = sanitizeFiniteCoordinate(body.deltaY)
  const box = sanitizePaneEffectBox(body.box)
  const label = typeof body.label === 'string' ? body.label : undefined
  const textLength = typeof body.textLength === 'number' && Number.isFinite(body.textLength)
    ? body.textLength
    : undefined

  const effectInput: PaneVisualEffectInput = {
    ...(id !== undefined ? { id } : {}),
    ...(ts !== undefined ? { ts } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    paneType,
    ...(targetKey !== undefined ? { targetKey } : {}),
    actor,
    action: body.action,
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(endX !== undefined ? { endX } : {}),
    ...(endY !== undefined ? { endY } : {}),
    ...(viewportWidth !== undefined ? { viewportWidth } : {}),
    ...(viewportHeight !== undefined ? { viewportHeight } : {}),
    ...(deltaX !== undefined ? { deltaX } : {}),
    ...(deltaY !== undefined ? { deltaY } : {}),
    ...(box !== undefined ? { box } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(textLength !== undefined ? { textLength } : {}),
  }

  const event = hub.emit(effectInput)
  sendJson(response, 200, { ok: true, event })
  return true
}
