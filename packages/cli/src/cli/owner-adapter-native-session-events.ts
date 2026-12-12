import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'

export const MAX_NATIVE_SESSION_EVENTS_BATCH = 64
export const MAX_NATIVE_SESSION_EVENTS_BYTES = 160 * 1024
export const MAX_NATIVE_SESSION_EVENT_TEXT_CHARS = 64 * 1024

export interface NativeSessionRealtimeForwardEvent {
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface NativeSessionEventsPayload {
  readonly events: readonly NativeSessionRealtimeForwardEvent[]
}

const ALLOWED_STATIC_METHODS = new Set([
  'item/agentMessage/delta',
  'item/started',
  'item/updated',
  'item/completed',
  'turn/started',
  'turn/completed',
  'turn/failed',
  'approval/requested',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'approval/resolved',
  'serverRequest/resolved',
  'thread/status/changed',
  'thread/started',
  'thread/settings/updated',
  'thread/closed',
  'thread/deleted',
  'thread/archived',
  'thread/unarchived',
  'thread/name/updated',
])

const ALLOWED_DELTA_METHOD_RE = /^item\/(?:reasoning\/.*delta|[^/]+\/(?:input|output)delta)$/iu

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function validThreadId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

export function isAllowedNativeRealtimeMethod(method: unknown): method is string {
  return typeof method === 'string' && method.length <= 128
    && (ALLOWED_STATIC_METHODS.has(method) || ALLOWED_DELTA_METHOD_RE.test(method))
}

export function isNativeRealtimeDeltaMethod(method: string): boolean {
  return method === 'item/agentMessage/delta' || ALLOWED_DELTA_METHOD_RE.test(method)
}

/** Validate an authenticated OwnerAdapter `native-session-events` batch strictly before hub ingestion. */
export function parseNativeSessionEventsPayload(value: unknown): NativeSessionEventsPayload | undefined {
  const root = asObject(value)
  if (!root) return undefined
  const rootKeys = Object.keys(root)
  if (rootKeys.length !== 1 || rootKeys[0] !== 'events') return undefined
  if (!Array.isArray(root.events) || root.events.length === 0 || root.events.length > MAX_NATIVE_SESSION_EVENTS_BATCH) {
    return undefined
  }

  let serializedBytes: number
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(root))
  } catch {
    return undefined
  }
  if (serializedBytes > MAX_NATIVE_SESSION_EVENTS_BYTES) return undefined

  const events: NativeSessionRealtimeForwardEvent[] = []
  for (const raw of root.events) {
    const entry = asObject(raw)
    if (!entry) return undefined
    const entryKeys = Object.keys(entry)
    if (entryKeys.length !== 2 || !entryKeys.includes('method') || !entryKeys.includes('params')) {
      return undefined
    }
    if (!isAllowedNativeRealtimeMethod(entry.method)) return undefined
    const params = asObject(entry.params)
    if (!params) return undefined
    const threadId = params.threadId ?? asObject(params.thread)?.id
    if (!validThreadId(threadId)) return undefined
    events.push({ method: entry.method, params })
  }
  return { events }
}

/**
 * Service-owner receiver for batched Codex Desktop `app-server` notifications forwarded
 * across the authenticated `OwnerAdapter` bridge into the profile's `SessionRealtimeHub`.
 */
export function createOwnerAdapterNativeSessionEvents(input: {
  readonly hub: () => SessionRealtimeHub | undefined
}) {
  return async (value: unknown, context: OwnerAdapterManagementContext): Promise<boolean> => {
    if (!context.live() || !context.current(true)) return false
    const parsed = parseNativeSessionEventsPayload(value)
    if (!parsed) throw new Error('NATIVE_SESSION_EVENTS_INVALID')
    const hub = input.hub()
    if (!hub) return false
    for (const event of parsed.events) {
      hub.ingestCodexNotification(event.method, event.params)
    }
    return true
  }
}
