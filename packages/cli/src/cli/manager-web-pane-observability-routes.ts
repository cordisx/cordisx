import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import {
  buildPaneActivitySummary,
  isValidRecordingId,
  type PaneActivityBounds,
  type PaneObservabilityService,
} from '../pane-observability/index.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebJson, managerWebObject } from './manager-web-http.js'

const PREFIX = '/api/pane-observability'
const DEFAULT_MAX_BODY_BYTES = 1_048_576
const FRAME_MAX_BODY_BYTES = 8 * 1024 * 1024

const RECORDING_FRAME_ROUTE = /^\/api\/pane-observability\/recordings\/([^/]+)\/frame$/u
const RECORDING_STOP_ROUTE = /^\/api\/pane-observability\/recordings\/([^/]+)\/stop$/u
const RECORDING_ITEM_ROUTE = /^\/api\/pane-observability\/recordings\/([^/]+)$/u

async function readBoundedJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    total += chunk.length
    if (total > maxBytes) {
      const err = new Error('REQUEST_TOO_LARGE') as Error & { status: number; code: string }
      err.status = 413
      err.code = 'REQUEST_TOO_LARGE'
      throw err
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as unknown
}

function parseBounds(raw: unknown): PaneActivityBounds | undefined {
  const obj = managerWebObject(raw)
  if (!obj) return undefined
  const { x, y, width, height } = obj
  if (
    typeof x === 'number' && Number.isFinite(x)
    && typeof y === 'number' && Number.isFinite(y)
    && typeof width === 'number' && Number.isFinite(width)
    && typeof height === 'number' && Number.isFinite(height)
  ) {
    return { x, y, width, height }
  }
  return undefined
}

function parsePositiveLimit(raw: string | null, fallback: number, max: number): number {
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(1, Math.min(max, Math.floor(n)))
}

/**
 * Authenticated, RBAC-gated HTTP routes for `/api/pane-observability/*`:
 * - `GET  /api/pane-observability/config`
 * - `PUT  /api/pane-observability/config` (user scope for authenticated users; platform scope admin-only)
 * - `POST /api/pane-observability/events` (frontend panes report redacted UI actions)
 * - `GET  /api/pane-observability/events` (chronological timeline + AI summary)
 * - `POST /api/pane-observability/recordings/start`
 * - `POST /api/pane-observability/recordings/:id/frame`
 * - `POST /api/pane-observability/recordings/:id/stop`
 * - `GET  /api/pane-observability/recordings`
 * - `GET  /api/pane-observability/recordings/:id`
 * - `DELETE /api/pane-observability/recordings/:id`
 */
export async function handleAuthenticatedPaneObservabilityRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly service?: PaneObservabilityService | undefined
}): Promise<boolean> {
  const { request, response, url, principal, policy, service } = input
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false

  if (isGuestPrincipal(principal)) {
    managerWebJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (!service) {
    managerWebJson(response, 503, { error: 'PANE_OBSERVABILITY_UNAVAILABLE' })
    return true
  }

  const method = request.method ?? 'GET'
  const accountId = principal.accountId
  const canManagePlatform = policy.isAdmin || policy.can('host.settings.platform')

  try {
    // 1. Config GET / PUT / PATCH
    if (url.pathname === `${PREFIX}/config`) {
      if (method === 'GET') {
        const [snapshot, storageStats] = await Promise.all([
          service.resolveConfig(accountId),
          service.getStorageStats(accountId),
        ])
        managerWebJson(response, 200, { ...snapshot, storageStats, canManagePlatform })
        return true
      }

      if (method === 'PUT' || method === 'PATCH') {
        const body = managerWebObject(await readBoundedJsonBody(request, DEFAULT_MAX_BODY_BYTES))
        if (!body) {
          managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
          return true
        }
        const scope = body.scope === 'platform' || body.layer === 'platform' ? 'platform' : 'user'
        if (scope === 'platform') {
          if (!canManagePlatform) {
            managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.settings.platform' })
            return true
          }
          const values = managerWebObject(body.values ?? body.config)
          const lockedKeys = Array.isArray(body.lockedKeys)
            ? body.lockedKeys.filter((k): k is string => typeof k === 'string')
            : undefined
          const unsetKeys = Array.isArray(body.unsetKeys)
            ? body.unsetKeys.filter((k): k is string => typeof k === 'string')
            : undefined
          if (values === undefined && lockedKeys === undefined && unsetKeys === undefined) {
            managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
            return true
          }
          const result = await service.updatePlatformConfig({ values, lockedKeys, unsetKeys }, accountId)
          if (!result.ok) {
            managerWebJson(response, result.status, {
              error: result.error,
              ...(result.key ? { key: result.key } : {}),
              message: result.message,
            })
            return true
          }
          const storageStats = await service.getStorageStats(accountId)
          managerWebJson(response, 200, { ...result.snapshot, storageStats, canManagePlatform })
          return true
        }

        // User scope
        if (body.resetAll === true) {
          const snapshot = await service.resetAllUserConfig(accountId)
          const storageStats = await service.getStorageStats(accountId)
          managerWebJson(response, 200, { ...snapshot, storageStats, canManagePlatform })
          return true
        }
        if (typeof body.resetKey === 'string' && body.resetKey.trim()) {
          const snapshot = await service.resetUserConfigKey(accountId, body.resetKey.trim())
          const storageStats = await service.getStorageStats(accountId)
          managerWebJson(response, 200, { ...snapshot, storageStats, canManagePlatform })
          return true
        }
        const rawPatch = managerWebObject(body.values ?? body.config) ?? (() => {
          const copy: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(body)) {
            if (k === 'scope' || k === 'layer') continue
            copy[k] = v
          }
          return copy
        })()
        if (Object.keys(rawPatch).length === 0) {
          managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
          return true
        }
        const result = await service.updateUserConfig(accountId, rawPatch)
        if (!result.ok) {
          managerWebJson(response, result.status, {
            error: result.error,
            ...(result.key ? { key: result.key } : {}),
            message: result.message,
          })
          return true
        }
        const storageStats = await service.getStorageStats(accountId)
        managerWebJson(response, 200, { ...result.snapshot, storageStats, canManagePlatform })
        return true
      }

      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }

    // 2. Events POST / GET
    if (url.pathname === `${PREFIX}/events`) {
      if (method === 'POST') {
        const body = managerWebObject(await readBoundedJsonBody(request, DEFAULT_MAX_BODY_BYTES))
        if (
          !body
          || typeof body.paneId !== 'string' || !body.paneId.trim()
          || typeof body.paneType !== 'string' || !body.paneType.trim()
          || typeof body.action !== 'string' || !body.action.trim()
          || typeof body.summary !== 'string' || !body.summary.trim()
        ) {
          managerWebJson(response, 400, {
            error: 'INVALID_ACTIVITY_EVENT',
            message: 'paneId, paneType, action, and summary are required non-empty strings',
          })
          return true
        }
        const result = await service.recordEvent(
          {
            conversationId: typeof body.conversationId === 'string'
              ? body.conversationId
              : body.conversationId === null
              ? null
              : undefined,
            paneId: body.paneId,
            paneType: body.paneType,
            targetNodeId: typeof body.targetNodeId === 'string' ? body.targetNodeId : undefined,
            action: body.action,
            summary: body.summary,
            url: typeof body.url === 'string' ? body.url : undefined,
            targetLabel: typeof body.targetLabel === 'string' ? body.targetLabel : undefined,
            selector: typeof body.selector === 'string' ? body.selector : undefined,
            bounds: parseBounds(body.bounds),
            recordingId: typeof body.recordingId === 'string' ? body.recordingId : undefined,
            metadata: managerWebObject(body.metadata),
            ts: typeof body.ts === 'string' ? body.ts : undefined,
          },
          accountId,
        )
        managerWebJson(response, result.recorded ? 201 : 200, result)
        return true
      }

      if (method === 'GET') {
        const conversationId = url.searchParams.get('conversationId')?.trim() || undefined
        const paneId = url.searchParams.get('paneId')?.trim() || undefined
        const paneType = url.searchParams.get('paneType')?.trim() || undefined
        const targetNodeId = url.searchParams.get('targetNodeId')?.trim() || undefined
        const action = url.searchParams.get('action')?.trim() || undefined
        const since = url.searchParams.get('since')?.trim() || undefined
        const limit = parsePositiveLimit(url.searchParams.get('limit'), 50, 500)

        const queried = await service.listEvents(
          { conversationId, paneId, paneType, targetNodeId, action, since, limit },
          accountId,
        )
        const summary = buildPaneActivitySummary(queried.events, {
          conversationId,
          sinceIso: queried.sinceIso,
        })
        managerWebJson(response, 200, {
          events: queried.events,
          total: queried.total,
          ...(queried.sinceIso ? { sinceIso: queried.sinceIso } : {}),
          summary,
          markdown: summary.markdown,
        })
        return true
      }

      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }

    // 3. Recordings Start / List
    if (url.pathname === `${PREFIX}/recordings/start`) {
      if (method !== 'POST') {
        managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return true
      }
      const body = managerWebObject(await readBoundedJsonBody(request, DEFAULT_MAX_BODY_BYTES))
      if (
        !body
        || typeof body.paneId !== 'string' || !body.paneId.trim()
        || typeof body.paneType !== 'string' || !body.paneType.trim()
      ) {
        managerWebJson(response, 400, {
          error: 'INVALID_RECORDING_REQUEST',
          message: 'paneId and paneType are required',
        })
        return true
      }
      const recording = await service.startRecording(
        {
          conversationId: typeof body.conversationId === 'string'
            ? body.conversationId
            : body.conversationId === null
            ? null
            : undefined,
          paneId: body.paneId,
          paneType: body.paneType,
          targetNodeId: typeof body.targetNodeId === 'string' ? body.targetNodeId : undefined,
          mode: body.mode === 'manual' || body.mode === 'auto-on-interact' || body.mode === 'off'
            ? body.mode
            : undefined,
          fps: body.fps === 1 || body.fps === 2 || body.fps === 5 ? body.fps : undefined,
          quality: body.quality === 'low' || body.quality === 'medium' || body.quality === 'high'
            ? body.quality
            : undefined,
          maxSegmentMinutes: typeof body.maxSegmentMinutes === 'number' && Number.isInteger(body.maxSegmentMinutes)
              && body.maxSegmentMinutes >= 1 && body.maxSegmentMinutes <= 180
            ? body.maxSegmentMinutes
            : undefined,
        },
        accountId,
      )
      managerWebJson(response, 201, { recording })
      return true
    }

    if (url.pathname === `${PREFIX}/recordings`) {
      if (method !== 'GET') {
        managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return true
      }
      const recordings = await service.listRecordings(
        {
          conversationId: url.searchParams.get('conversationId')?.trim() || undefined,
          paneId: url.searchParams.get('paneId')?.trim() || undefined,
          paneType: url.searchParams.get('paneType')?.trim() || undefined,
          limit: parsePositiveLimit(url.searchParams.get('limit'), 50, 200),
        },
        accountId,
      )
      managerWebJson(response, 200, { recordings })
      return true
    }

    // 4. Recording Frame / Stop / Get / Delete
    const frameMatch = RECORDING_FRAME_ROUTE.exec(url.pathname)
    if (frameMatch) {
      if (method !== 'POST') {
        managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return true
      }
      const recordingId = decodeURIComponent(frameMatch[1]!)
      if (!isValidRecordingId(recordingId)) {
        managerWebJson(response, 400, { error: 'INVALID_RECORDING_ID' })
        return true
      }
      const body = managerWebObject(await readBoundedJsonBody(request, FRAME_MAX_BODY_BYTES))
      if (!body || typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) {
        managerWebJson(response, 400, { error: 'INVALID_FRAME_PAYLOAD', message: 'dataBase64 is required' })
        return true
      }
      const format = body.format === 'jpeg' || body.format === 'webp' || body.format === 'png'
          || body.format === 'webm' || body.format === 'mp4'
        ? body.format
        : undefined
      const result = await service.appendRecordingFrame(
        recordingId,
        {
          dataBase64: body.dataBase64,
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
          format,
          width: typeof body.width === 'number' ? body.width : undefined,
          height: typeof body.height === 'number' ? body.height : undefined,
          ts: typeof body.ts === 'string' ? body.ts : undefined,
        },
        accountId,
      )
      managerWebJson(response, 200, result)
      return true
    }

    const stopMatch = RECORDING_STOP_ROUTE.exec(url.pathname)
    if (stopMatch) {
      if (method !== 'POST') {
        managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return true
      }
      const recordingId = decodeURIComponent(stopMatch[1]!)
      if (!isValidRecordingId(recordingId)) {
        managerWebJson(response, 400, { error: 'INVALID_RECORDING_ID' })
        return true
      }
      const recording = await service.stopRecording(recordingId, accountId)
      if (!recording) {
        managerWebJson(response, 404, { error: 'RECORDING_NOT_FOUND' })
        return true
      }
      managerWebJson(response, 200, { recording })
      return true
    }

    const itemMatch = RECORDING_ITEM_ROUTE.exec(url.pathname)
    if (itemMatch) {
      const recordingId = decodeURIComponent(itemMatch[1]!)
      if (!isValidRecordingId(recordingId)) {
        managerWebJson(response, 400, { error: 'INVALID_RECORDING_ID' })
        return true
      }
      if (method === 'GET') {
        const detail = await service.getRecording(recordingId, accountId)
        if (!detail) {
          managerWebJson(response, 404, { error: 'RECORDING_NOT_FOUND' })
          return true
        }
        managerWebJson(response, 200, detail)
        return true
      }
      if (method === 'DELETE') {
        const deleted = await service.deleteRecording(recordingId, accountId)
        if (!deleted) {
          managerWebJson(response, 404, { error: 'RECORDING_NOT_FOUND' })
          return true
        }
        managerWebJson(response, 200, { deleted: true, id: recordingId })
        return true
      }
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }

    managerWebJson(response, 404, { error: 'NOT_FOUND' })
    return true
  } catch (error) {
    const typed = error as { status?: number; code?: string; message?: string }
    const status = typeof typed?.status === 'number'
      ? typed.status
      : typed?.message === 'REQUEST_TOO_LARGE' || typed?.message === 'FRAME_TOO_LARGE'
      ? 413
      : typed?.message === 'EMPTY_FRAME_DATA' || error instanceof SyntaxError
      ? 400
      : 500
    const code = typeof typed?.code === 'string'
      ? typed.code
      : status === 413
      ? 'REQUEST_TOO_LARGE'
      : status === 400
      ? 'INVALID_REQUEST'
      : 'PANE_OBSERVABILITY_ERROR'
    managerWebJson(response, status, {
      error: code,
      message: error instanceof Error ? error.message : 'Unexpected pane observability error',
    })
    return true
  }
}
