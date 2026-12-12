import {
  isAllowedNativeRealtimeMethod,
  isNativeRealtimeDeltaMethod,
  MAX_NATIVE_SESSION_EVENT_TEXT_CHARS,
  MAX_NATIVE_SESSION_EVENTS_BATCH,
  MAX_NATIVE_SESSION_EVENTS_BYTES,
  type NativeSessionEventsPayload,
  type NativeSessionRealtimeForwardEvent,
} from './owner-adapter-native-session-events.js'

export interface AttachedRealtimeOwner {
  nativeSessionEvents(payload: NativeSessionEventsPayload): Promise<boolean>
}

export interface AttachedRealtimeForwarderOptions {
  readonly subscribe: (listener: (event: Record<string, unknown>) => void) => () => void
  readonly owner: () => AttachedRealtimeOwner | undefined
  readonly flushIntervalMs?: number
  readonly maxBatchEvents?: number
  readonly maxBatchBytes?: number
  readonly maxQueueEvents?: number
  readonly maxQueueBytes?: number
}

export interface AttachedRealtimeForwarder {
  flush(): void
  close(): void
}

interface QueuedEvent {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly isDelta: boolean
  bytes: number
}

const DEFAULT_FLUSH_INTERVAL_MS = 20
const DEFAULT_MAX_QUEUE_EVENTS = 256
const DEFAULT_MAX_QUEUE_BYTES = 512 * 1024
const PAYLOAD_WRAPPER_OVERHEAD_BYTES = 128

const IMMEDIATE_LIFECYCLE_METHODS = new Set([
  'turn/started',
  'turn/completed',
  'turn/failed',
  'thread/status/changed',
  'approval/requested',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'approval/resolved',
  'serverRequest/resolved',
  'thread/started',
  'thread/archived',
  'thread/unarchived',
  'thread/name/updated',
  'thread/closed',
  'thread/deleted',
])

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function estimateBytes(event: NativeSessionRealtimeForwardEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event)) + 1
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Translate raw `control.subscribeSessionEvents` frames from the Codex Desktop intermediary
 * into allowlisted Codex notification events ready for `SessionRealtimeHub.ingestCodexNotification`.
 */
export function mapIntermediarySessionEvent(
  raw: Record<string, unknown>,
): NativeSessionRealtimeForwardEvent | undefined {
  if (raw.type === 'native-session-event') {
    const method = raw.method
    const params = asObject(raw.params)
    if (!isAllowedNativeRealtimeMethod(method) || !params) return undefined
    const threadId = asNonEmptyString(params.threadId) ?? asNonEmptyString(asObject(params.thread)?.id)
    if (!threadId) return undefined
    return { method, params: { ...params } }
  }

  if (raw.type === 'native-session-request-event') {
    const event = raw.event
    const params = asObject(raw.params)
    const threadId = asNonEmptyString(raw.threadId) ?? asNonEmptyString(params?.threadId)
    if (!threadId) return undefined
    const turnId = asNonEmptyString(raw.turnId) ?? asNonEmptyString(params?.turnId)
    const itemId = asNonEmptyString(raw.itemId) ?? asNonEmptyString(params?.itemId)

    if (event === 'requested') {
      const method = raw.method
      if (!isAllowedNativeRealtimeMethod(method)) return undefined
      return {
        method,
        params: {
          threadId,
          ...(turnId === undefined ? {} : { turnId }),
          ...(itemId === undefined ? {} : { itemId }),
        },
      }
    }

    if (event === 'resolved' || event === 'answered') {
      const requestId = raw.requestId ?? raw.id
      return {
        method: 'serverRequest/resolved',
        params: {
          threadId,
          ...(turnId === undefined ? {} : { turnId }),
          ...(requestId === undefined ? {} : { requestId }),
        },
      }
    }

    if (event === 'cancelled') {
      return {
        method: 'thread/status/changed',
        params: {
          threadId,
          ...(turnId === undefined ? {} : { turnId }),
          status: { type: 'idle' },
        },
      }
    }
  }

  return undefined
}

/**
 * Coalescing, bounded forwarder that bridges Codex Desktop `app-server` notifications
 * from `cordisx run codex` across the authenticated `OwnerAdapter` RPC to `service-owner`.
 */
export function createAttachedRealtimeForwarder(
  options: AttachedRealtimeForwarderOptions,
): AttachedRealtimeForwarder {
  const flushIntervalMs = Math.max(1, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS)
  const maxBatchEvents = Math.max(1, Math.min(options.maxBatchEvents ?? MAX_NATIVE_SESSION_EVENTS_BATCH, 64))
  const maxBatchBytes = Math.max(
    1024,
    Math.min(options.maxBatchBytes ?? MAX_NATIVE_SESSION_EVENTS_BYTES, MAX_NATIVE_SESSION_EVENTS_BYTES),
  )
  const maxQueueEvents = Math.max(maxBatchEvents, options.maxQueueEvents ?? DEFAULT_MAX_QUEUE_EVENTS)
  const maxQueueBytes = Math.max(maxBatchBytes, options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES)

  const queue: QueuedEvent[] = []
  let queueBytes = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let flushing = false
  let closed = false

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const trimQueue = () => {
    while (queue.length > maxQueueEvents || queueBytes > maxQueueBytes) {
      const deltaIdx = queue.findIndex(item => item.isDelta)
      const removeIdx = deltaIdx >= 0 ? deltaIdx : 0
      const [dropped] = queue.splice(removeIdx, 1)
      if (!dropped) break
      queueBytes = Math.max(0, queueBytes - dropped.bytes)
    }
  }

  const scheduleFlush = () => {
    if (closed || flushing || timer !== undefined || queue.length === 0) return
    timer = setTimeout(() => {
      timer = undefined
      void drain()
    }, flushIntervalMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      ;(timer as { unref: () => void }).unref()
    }
  }

  const drain = async (): Promise<void> => {
    if (closed || flushing || queue.length === 0) return
    if (!options.owner()) return
    clearTimer()
    flushing = true
    try {
      while (!closed && queue.length > 0) {
        const owner = options.owner()
        if (!owner) break

        const batch: NativeSessionRealtimeForwardEvent[] = []
        let batchBytes = PAYLOAD_WRAPPER_OVERHEAD_BYTES
        while (queue.length > 0 && batch.length < maxBatchEvents) {
          const next = queue[0]!
          if (next.bytes + PAYLOAD_WRAPPER_OVERHEAD_BYTES > maxBatchBytes) {
            // Drop any single oversized event so it cannot permanently wedge the queue.
            queue.shift()
            queueBytes = Math.max(0, queueBytes - next.bytes)
            continue
          }
          if (batch.length > 0 && batchBytes + next.bytes > maxBatchBytes) break
          queue.shift()
          queueBytes = Math.max(0, queueBytes - next.bytes)
          batch.push({ method: next.method, params: next.params })
          batchBytes += next.bytes
        }
        if (batch.length === 0) continue

        const ok = await owner.nativeSessionEvents({ events: batch }).catch(() => false)
        if (!ok) {
          // Owner disconnected or busy; leave remaining queued events bounded for reconnection.
          break
        }
      }
    } finally {
      flushing = false
      if (!closed && queue.length > 0 && options.owner()) {
        scheduleFlush()
      }
    }
  }

  const enqueue = (raw: Record<string, unknown>) => {
    if (closed) return
    const mapped = mapIntermediarySessionEvent(raw)
    if (!mapped) return

    const isDelta = isNativeRealtimeDeltaMethod(mapped.method)
    const prev = queue.at(-1)
    if (
      isDelta
      && prev
      && prev.isDelta
      && prev.method === mapped.method
      && prev.params.threadId === mapped.params.threadId
      && prev.params.turnId === mapped.params.turnId
      && prev.params.itemId === mapped.params.itemId
      && typeof prev.params.delta === 'string'
      && typeof mapped.params.delta === 'string'
      && prev.params.delta.length + mapped.params.delta.length <= MAX_NATIVE_SESSION_EVENT_TEXT_CHARS
    ) {
      const mergedDelta = prev.params.delta + mapped.params.delta
      const candidateParams = { ...prev.params, delta: mergedDelta }
      const nextBytes = estimateBytes({ method: prev.method, params: candidateParams })
      if (nextBytes + PAYLOAD_WRAPPER_OVERHEAD_BYTES <= maxBatchBytes) {
        prev.params.delta = mergedDelta
        queueBytes = Math.max(0, queueBytes - prev.bytes) + nextBytes
        prev.bytes = nextBytes
        trimQueue()
        scheduleFlush()
        return
      }
    }

    const bytes = estimateBytes(mapped)
    if (!Number.isFinite(bytes) || bytes + PAYLOAD_WRAPPER_OVERHEAD_BYTES > maxBatchBytes) return
    queue.push({ method: mapped.method, params: mapped.params, isDelta, bytes })
    queueBytes += bytes
    trimQueue()

    if (IMMEDIATE_LIFECYCLE_METHODS.has(mapped.method)) {
      clearTimer()
      void drain()
    } else {
      scheduleFlush()
    }
  }

  const unsubscribe = options.subscribe(enqueue)

  return {
    flush() {
      if (closed) return
      clearTimer()
      void drain()
    },
    close() {
      if (closed) return
      closed = true
      clearTimer()
      unsubscribe()
      queue.length = 0
      queueBytes = 0
    },
  }
}
