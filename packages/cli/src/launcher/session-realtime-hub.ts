import type { ControlPlaneTaskEventEnvelopeV1 } from '../control-plane/contracts.js'
import type {
  CordisXTaskStreamCatalogChangeReason,
  CordisXTaskStreamDeltaChannel,
  CordisXTaskStreamEvent,
  CordisXTaskStreamItemStatus,
  CordisXTaskStreamItemType,
  CordisXTaskStreamResyncReason,
  CordisXTaskStreamSessionStatus,
  CordisXTaskStreamTarget,
  CordisXTaskStreamTurnStatus,
} from '../platform-task-stream.js'

type PublishableEvent = Exclude<CordisXTaskStreamEvent, { readonly kind: 'resync' }>
type SessionStatusEvent = Extract<CordisXTaskStreamEvent, { readonly kind: 'session-status' }>
type SessionsChangedEvent = Extract<CordisXTaskStreamEvent, { readonly kind: 'sessions-changed' }>

export interface CatalogChangeNotification {
  readonly providerId: string
  readonly sessionId: string
  readonly reason: CordisXTaskStreamCatalogChangeReason
  readonly title?: string
  readonly updatedAt?: number
}

export interface BufferedTaskStreamEvent {
  readonly seq: number
  readonly event: PublishableEvent
}

export interface HubSubscriptionHandle {
  readonly seq: number
  readonly replay: readonly BufferedTaskStreamEvent[]
  readonly resyncReason?: CordisXTaskStreamResyncReason
  readonly unsubscribe: () => void
}

export type HubEventListener = (entry: BufferedTaskStreamEvent) => void

export interface SessionRealtimeHubOptions {
  readonly maxBufferSize?: number
  readonly maxTrackedSessions?: number
  readonly catalogCoalesceMs?: number
  readonly now?: () => number
}

interface SessionChannelState {
  seq: number
  readonly buffer: BufferedTaskStreamEvent[]
  readonly listeners: Set<HubEventListener>
}

interface SessionIdSubscription {
  readonly providerId: string
  readonly listener: HubEventListener
}

const DEFAULT_MAX_BUFFER_SIZE = 256
const DEFAULT_MAX_TRACKED_SESSIONS = 512
const DEFAULT_CATALOG_COALESCE_MS = 200
const MAX_DELTA_CHARS = 64 * 1024
const MAX_ITEM_TEXT_CHARS = 256 * 1024
const MAX_CATALOG_TITLE_CHARS = 256

const CATALOG_REASON_PRIORITY: Readonly<Record<CordisXTaskStreamCatalogChangeReason, number>> = {
  status: 1,
  updated: 2,
  created: 3,
  archived: 4,
  deleted: 5,
}

const APPROVAL_REQUEST_METHODS = new Set([
  'approval/requested',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
])

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function sessionKey(providerId: string, sessionId: string): string {
  return `${providerId}\u0000${sessionId}`
}

function classifyCodexDeltaChannel(method: string): CordisXTaskStreamDeltaChannel | undefined {
  if (method === 'item/agentMessage/delta') return 'text'
  if (/^item\/reasoning\/.*delta$/iu.test(method)) return 'reasoning'
  if (/^item\/[^/]+\/outputdelta$/iu.test(method)) return 'tool-output'
  if (/^item\/[^/]+\/inputdelta$/iu.test(method)) return 'tool-input'
  return undefined
}

function extractCodexDeltaText(params: Record<string, unknown>): string | undefined {
  if (typeof params.delta === 'string') return params.delta
  if (typeof params.text === 'string') return params.text
  if (typeof params.chunk === 'string') return params.chunk
  const deltaObj = asObject(params.delta)
  if (typeof deltaObj?.text === 'string') return deltaObj.text
  return undefined
}

function extractCodexItemType(rawType: unknown): CordisXTaskStreamItemType {
  if (typeof rawType !== 'string') return 'tool'
  const normalized = rawType.toLowerCase()
  if (normalized === 'agentmessage' || normalized === 'usermessage' || normalized === 'message') {
    return 'message'
  }
  if (normalized === 'reasoning' || normalized === 'thinking' || normalized === 'thought') {
    return 'reasoning'
  }
  return 'tool'
}

function extractCodexItemText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === 'string') return item.text.slice(0, MAX_ITEM_TEXT_CHARS)
  if (typeof item.summary === 'string') return item.summary.slice(0, MAX_ITEM_TEXT_CHARS)
  if (typeof item.output === 'string') return item.output.slice(0, MAX_ITEM_TEXT_CHARS)
  if (Array.isArray(item.content)) {
    const parts: string[] = []
    for (const part of item.content) {
      const obj = asObject(part)
      if (typeof obj?.text === 'string') parts.push(obj.text)
    }
    if (parts.length > 0) return parts.join('').slice(0, MAX_ITEM_TEXT_CHARS)
  }
  return undefined
}

function extractCodexToolName(item: Record<string, unknown>): string | undefined {
  return asNonEmptyString(item.toolName)
    ?? asNonEmptyString(item.tool)
    ?? asNonEmptyString(item.name)
    ?? (item.type === 'commandExecution' ? 'commandExecution' : undefined)
    ?? (item.type === 'fileChange' ? 'fileChange' : undefined)
    ?? asNonEmptyString(item.type)
}

function normalizeTurnStatus(rawStatus: unknown): CordisXTaskStreamTurnStatus {
  const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : ''
  if (status === 'failed' || status === 'error') return 'failed'
  if (status === 'interrupted' || status === 'cancelled' || status === 'canceled') return 'interrupted'
  if (status === 'inprogress' || status === 'in-progress' || status === 'running' || status === 'active') {
    return 'running'
  }
  if (status === 'awaiting-approval' || status === 'awaitingapproval' || status === 'waitingapproval') {
    return 'awaiting-approval'
  }
  if (status === 'idle') return 'idle'
  return 'completed'
}

function mapThreadStatus(rawStatus: unknown): CordisXTaskStreamSessionStatus | undefined {
  const statusObj = asObject(rawStatus)
  const raw = typeof rawStatus === 'string'
    ? rawStatus
    : asNonEmptyString(statusObj?.type) ?? asNonEmptyString(statusObj?.status)
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower === 'active' || lower === 'running' || lower === 'inprogress' || lower === 'in-progress') {
    return 'running'
  }
  if (lower === 'idle' || lower === 'notloaded' || lower === 'completed' || lower === 'closed') {
    return 'idle'
  }
  if (lower === 'awaitingapproval' || lower === 'awaiting-approval' || lower === 'waitingapproval') {
    return 'awaiting-approval'
  }
  if (lower === 'error' || lower === 'failed') return 'error'
  return undefined
}

function turnStatusToSessionStatus(status: CordisXTaskStreamTurnStatus): CordisXTaskStreamSessionStatus {
  if (status === 'running') return 'running'
  if (status === 'awaiting-approval') return 'awaiting-approval'
  if (status === 'failed') return 'error'
  return 'idle'
}

/**
 * Bounded real-time event fan-out hub aggregating live Codex app-server notifications,
 * ACP runtime streaming chunks, and Control Plane task events into `CordisXTaskStreamEvent` frames.
 */
export class SessionRealtimeHub {
  private readonly maxBufferSize: number
  private readonly maxTrackedSessions: number
  private readonly catalogCoalesceMs: number
  private readonly now: () => number
  private readonly sessions = new Map<string, SessionChannelState>()
  private readonly sessionIdSubs = new Map<string, Set<SessionIdSubscription>>()
  private readonly sessionProviders = new Map<string, string>()
  private statusSeq = 0
  private readonly statusBuffer: BufferedTaskStreamEvent[] = []
  private readonly latestStatuses = new Map<string, SessionStatusEvent>()
  private readonly statusListeners = new Set<HubEventListener>()
  private readonly pendingCatalogChanges = new Map<string, SessionsChangedEvent>()
  private catalogFlushTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(options: SessionRealtimeHubOptions = {}) {
    this.maxBufferSize = Math.max(1, Math.min(options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE, 4096))
    this.maxTrackedSessions = Math.max(16, Math.min(options.maxTrackedSessions ?? DEFAULT_MAX_TRACKED_SESSIONS, 4096))
    this.catalogCoalesceMs = Math.max(0, Math.min(options.catalogCoalesceMs ?? DEFAULT_CATALOG_COALESCE_MS, 5_000))
    this.now = options.now ?? Date.now
  }

  rememberSessionProvider(sessionId: string, providerId: string): void {
    if (this.closed || !sessionId || !providerId) return
    this.sessionProviders.delete(sessionId)
    this.sessionProviders.set(sessionId, providerId)
    while (this.sessionProviders.size > this.maxTrackedSessions * 2) {
      const oldest = this.sessionProviders.keys().next().value
      if (oldest === undefined) break
      this.sessionProviders.delete(oldest)
    }
  }

  private getOrCreateSession(key: string): SessionChannelState {
    let state = this.sessions.get(key)
    if (state) {
      this.sessions.delete(key)
      this.sessions.set(key, state)
      return state
    }
    state = { seq: 0, buffer: [], listeners: new Set() }
    this.sessions.set(key, state)
    while (this.sessions.size > this.maxTrackedSessions) {
      let evicted = false
      for (const [candidateKey, candidate] of this.sessions) {
        if (candidate.listeners.size === 0) {
          this.sessions.delete(candidateKey)
          evicted = true
          break
        }
      }
      if (!evicted) break
    }
    return state
  }

  private appendRing(buffer: BufferedTaskStreamEvent[], entry: BufferedTaskStreamEvent): void {
    buffer.push(entry)
    while (buffer.length > this.maxBufferSize) buffer.shift()
  }

  private flushPendingCatalogChanges(): void {
    if (this.catalogFlushTimer !== undefined) {
      clearTimeout(this.catalogFlushTimer)
      this.catalogFlushTimer = undefined
    }
    if (this.closed || this.pendingCatalogChanges.size === 0) return
    const batch = [...this.pendingCatalogChanges.values()]
    this.pendingCatalogChanges.clear()
    for (const event of batch) {
      this.publish(event)
    }
  }

  /**
   * Schedule a coalesced `sessions-changed` broadcast on the global sidebar status stream
   * whenever a session is created, renamed, archived, deleted, or updated externally.
   */
  notifyCatalogChanged(input: CatalogChangeNotification): void {
    if (this.closed || !input.providerId || !input.sessionId) return
    this.rememberSessionProvider(input.sessionId, input.providerId)
    const title = asNonEmptyString(input.title)?.slice(0, MAX_CATALOG_TITLE_CHARS)
    const updatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt > 0
      ? input.updatedAt
      : this.now()
    const incoming: SessionsChangedEvent = {
      kind: 'sessions-changed',
      providerId: input.providerId,
      sessionId: input.sessionId,
      reason: input.reason,
      updatedAt,
      ...(title === undefined ? {} : { title }),
    }
    if (this.catalogCoalesceMs === 0) {
      this.publish(incoming)
      return
    }
    const key = sessionKey(incoming.providerId, incoming.sessionId)
    const existing = this.pendingCatalogChanges.get(key)
    if (existing) {
      const mergedReason = CATALOG_REASON_PRIORITY[incoming.reason] >= CATALOG_REASON_PRIORITY[existing.reason]
        ? incoming.reason
        : existing.reason
      const mergedTitle = incoming.title ?? existing.title
      this.pendingCatalogChanges.set(key, {
        kind: 'sessions-changed',
        providerId: incoming.providerId,
        sessionId: incoming.sessionId,
        reason: mergedReason,
        updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
        ...(mergedTitle === undefined ? {} : { title: mergedTitle }),
      })
    } else {
      this.pendingCatalogChanges.set(key, incoming)
      while (this.pendingCatalogChanges.size > this.maxTrackedSessions) {
        const oldest = this.pendingCatalogChanges.keys().next().value
        if (oldest === undefined) break
        this.pendingCatalogChanges.delete(oldest)
      }
    }
    if (this.catalogFlushTimer === undefined) {
      this.catalogFlushTimer = setTimeout(() => {
        this.catalogFlushTimer = undefined
        this.flushPendingCatalogChanges()
      }, this.catalogCoalesceMs)
      if (typeof (this.catalogFlushTimer as { unref?: () => void }).unref === 'function') {
        ;(this.catalogFlushTimer as { unref: () => void }).unref()
      }
    }
  }

  publish(event: PublishableEvent): number {
    if (this.closed) return 0
    if (event.kind === 'session-status' || event.kind === 'sessions-changed') {
      if (event.kind === 'session-status') {
        const key = sessionKey(event.providerId, event.sessionId)
        this.latestStatuses.delete(key)
        this.latestStatuses.set(key, event)
        while (this.latestStatuses.size > this.maxTrackedSessions) {
          const oldest = this.latestStatuses.keys().next().value
          if (oldest === undefined) break
          this.latestStatuses.delete(oldest)
        }
      }
      const seq = ++this.statusSeq
      const entry: BufferedTaskStreamEvent = { seq, event }
      this.appendRing(this.statusBuffer, entry)
      for (const listener of [...this.statusListeners]) {
        try {
          listener(entry)
        } catch {
          // One failing subscriber must never block other subscribers or the runtime.
        }
      }
      return seq
    }

    this.rememberSessionProvider(event.sessionId, event.providerId)
    const key = sessionKey(event.providerId, event.sessionId)
    const state = this.getOrCreateSession(key)
    const seq = ++state.seq
    const entry: BufferedTaskStreamEvent = { seq, event }
    this.appendRing(state.buffer, entry)
    for (const listener of [...state.listeners]) {
      try {
        listener(entry)
      } catch {
        // Isolate subscriber callback errors.
      }
    }
    return seq
  }

  subscribeSession(
    target: CordisXTaskStreamTarget,
    listener: HubEventListener,
    options: { readonly lastSeq?: number } = {},
  ): HubSubscriptionHandle {
    if (this.closed) {
      return { seq: 0, replay: [], unsubscribe: () => {} }
    }
    this.rememberSessionProvider(target.sessionId, target.providerId)
    const key = sessionKey(target.providerId, target.sessionId)
    const state = this.getOrCreateSession(key)
    state.listeners.add(listener)

    const idSub: SessionIdSubscription = { providerId: target.providerId, listener }
    let byId = this.sessionIdSubs.get(target.sessionId)
    if (!byId) {
      byId = new Set()
      this.sessionIdSubs.set(target.sessionId, byId)
    }
    byId.add(idSub)

    let replay: BufferedTaskStreamEvent[] = []
    let resyncReason: CordisXTaskStreamResyncReason | undefined
    const lastSeq = options.lastSeq
    if (typeof lastSeq === 'number' && Number.isSafeInteger(lastSeq) && lastSeq >= 0) {
      if (lastSeq < state.seq) {
        const oldest = state.buffer[0]?.seq
        if (oldest !== undefined && oldest <= lastSeq + 1) {
          replay = state.buffer.filter(item => item.seq > lastSeq)
        } else {
          resyncReason = 'gap'
        }
      } else if (lastSeq > state.seq) {
        resyncReason = 'gap'
      }
    }

    const unsubscribe = () => {
      state.listeners.delete(listener)
      const subs = this.sessionIdSubs.get(target.sessionId)
      if (subs) {
        subs.delete(idSub)
        if (subs.size === 0) this.sessionIdSubs.delete(target.sessionId)
      }
    }
    return {
      seq: state.seq,
      replay,
      ...(resyncReason === undefined ? {} : { resyncReason }),
      unsubscribe,
    }
  }

  subscribeStatus(
    listener: HubEventListener,
    options: { readonly lastSeq?: number } = {},
  ): HubSubscriptionHandle {
    if (this.closed) {
      return { seq: 0, replay: [], unsubscribe: () => {} }
    }
    this.statusListeners.add(listener)

    let replay: BufferedTaskStreamEvent[] = []
    let resyncReason: CordisXTaskStreamResyncReason | undefined
    const lastSeq = options.lastSeq
    if (typeof lastSeq === 'number' && Number.isSafeInteger(lastSeq) && lastSeq >= 0) {
      if (lastSeq < this.statusSeq) {
        const oldest = this.statusBuffer[0]?.seq
        if (oldest !== undefined && oldest <= lastSeq + 1) {
          replay = this.statusBuffer.filter(item => item.seq > lastSeq)
        } else {
          resyncReason = 'gap'
        }
      } else if (lastSeq > this.statusSeq) {
        resyncReason = 'gap'
      }
    } else {
      // Fresh sidebar subscription receives currently active non-idle sessions immediately.
      for (const status of this.latestStatuses.values()) {
        if (status.status !== 'idle') {
          replay.push({ seq: this.statusSeq, event: status })
        }
      }
    }

    return {
      seq: this.statusSeq,
      replay,
      ...(resyncReason === undefined ? {} : { resyncReason }),
      unsubscribe: () => {
        this.statusListeners.delete(listener)
      },
    }
  }

  private resolveCodexProviderIds(sessionId: string, params: Record<string, unknown>, explicit?: string): string[] {
    const discovered = explicit
      ?? asNonEmptyString(params.providerId)
      ?? asNonEmptyString(params.modelProvider)
      ?? asNonEmptyString(asObject(params.thread)?.modelProvider)
      ?? asNonEmptyString(asObject(params.threadSettings)?.modelProvider)
    if (discovered) {
      this.rememberSessionProvider(sessionId, discovered)
      return [discovered]
    }
    const activeSubs = this.sessionIdSubs.get(sessionId)
    if (activeSubs && activeSubs.size > 0) {
      const providers = new Set<string>()
      for (const sub of activeSubs) providers.add(sub.providerId)
      return [...providers]
    }
    const remembered = this.sessionProviders.get(sessionId)
    return [remembered ?? 'codex']
  }

  /** Translate a live Codex `app-server` JSON-RPC notification into normalized stream events. */
  ingestCodexNotification(
    method: string,
    params: unknown,
    explicitProviderId?: string,
  ): readonly PublishableEvent[] {
    if (this.closed || typeof method !== 'string') return []
    const value = asObject(params)
    if (!value) return []
    const thread = asObject(value.thread)
    const sessionId = asNonEmptyString(value.threadId) ?? asNonEmptyString(thread?.id)
    if (!sessionId) return []

    const turn = asObject(value.turn)
    const turnId = asNonEmptyString(value.turnId) ?? asNonEmptyString(turn?.id)
    const wasKnown = this.sessionProviders.has(sessionId)
    const providers = this.resolveCodexProviderIds(sessionId, value, explicitProviderId)
    const ts = this.now()
    const emitted: PublishableEvent[] = []

    const emitForProviders = (build: (providerId: string) => PublishableEvent) => {
      for (const providerId of providers) {
        const event = build(providerId)
        this.publish(event)
        emitted.push(event)
      }
    }

    const deltaChannel = classifyCodexDeltaChannel(method)
    if (deltaChannel !== undefined) {
      const delta = extractCodexDeltaText(value)
      if (delta === undefined || delta.length === 0) return emitted
      const itemId = asNonEmptyString(value.itemId) ?? asNonEmptyString(asObject(value.item)?.id)
      const boundedDelta = delta.slice(0, MAX_DELTA_CHARS)
      emitForProviders(providerId => ({
        kind: 'delta',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        ...(itemId === undefined ? {} : { itemId }),
        channel: deltaChannel,
        delta: boundedDelta,
        ts,
      }))
      return emitted
    }

    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      const item = asObject(value.item)
      const itemId = asNonEmptyString(item?.id) ?? asNonEmptyString(value.itemId)
      if (!item || !itemId) return emitted
      const itemType = extractCodexItemType(item.type)
      const rawItemStatus = typeof item.status === 'string' ? item.status.toLowerCase() : ''
      const status: CordisXTaskStreamItemStatus = method === 'item/completed'
        ? (rawItemStatus === 'failed' || rawItemStatus === 'error' ? 'failed' : 'completed')
        : (rawItemStatus === 'failed' || rawItemStatus === 'error'
          ? 'failed'
          : rawItemStatus === 'completed'
          ? 'completed'
          : 'in-progress')
      const toolName = itemType === 'tool' ? extractCodexToolName(item) : undefined
      const text = extractCodexItemText(item)
      emitForProviders(providerId => ({
        kind: 'item',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        itemId,
        itemType,
        status,
        ...(toolName === undefined ? {} : { toolName }),
        ...(text === undefined ? {} : { text }),
        ts,
      }))
      return emitted
    }

    if (method === 'turn/started') {
      if (!wasKnown) {
        for (const providerId of providers) {
          this.notifyCatalogChanged({ providerId, sessionId, reason: 'created', updatedAt: ts })
        }
      }
      emitForProviders(providerId => ({
        kind: 'turn',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        status: 'running',
        ts,
      }))
      emitForProviders(providerId => ({
        kind: 'session-status',
        sessionId,
        providerId,
        status: 'running',
        updatedAt: ts,
      }))
      return emitted
    }

    if (method === 'turn/completed' || method === 'turn/failed') {
      const status: CordisXTaskStreamTurnStatus = method === 'turn/failed'
        ? 'failed'
        : normalizeTurnStatus(turn?.status ?? value.status)
      emitForProviders(providerId => ({
        kind: 'turn',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        status,
        ts,
      }))
      emitForProviders(providerId => ({
        kind: 'session-status',
        sessionId,
        providerId,
        status: turnStatusToSessionStatus(status),
        updatedAt: ts,
      }))
      return emitted
    }

    if (APPROVAL_REQUEST_METHODS.has(method)) {
      emitForProviders(providerId => ({
        kind: 'turn',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        status: 'awaiting-approval',
        ts,
      }))
      emitForProviders(providerId => ({
        kind: 'session-status',
        sessionId,
        providerId,
        status: 'awaiting-approval',
        updatedAt: ts,
      }))
      return emitted
    }

    if (method === 'approval/resolved' || method === 'serverRequest/resolved') {
      emitForProviders(providerId => ({
        kind: 'turn',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        status: 'running',
        ts,
      }))
      emitForProviders(providerId => ({
        kind: 'session-status',
        sessionId,
        providerId,
        status: 'running',
        updatedAt: ts,
      }))
      return emitted
    }

    if (method === 'thread/status/changed') {
      const status = mapThreadStatus(value.status ?? thread?.status)
      if (!status) return emitted
      emitForProviders(providerId => ({
        kind: 'session-status',
        sessionId,
        providerId,
        status,
        updatedAt: ts,
      }))
      if (status === 'awaiting-approval' || status === 'idle') {
        emitForProviders(providerId => ({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status,
          ts,
        }))
      }
      return emitted
    }

    if (method === 'thread/started') {
      const title = asNonEmptyString(thread?.name)
        ?? asNonEmptyString(value.name)
        ?? asNonEmptyString(thread?.title)
        ?? asNonEmptyString(thread?.preview)
      for (const providerId of providers) {
        this.notifyCatalogChanged({
          providerId,
          sessionId,
          reason: 'created',
          ...(title === undefined ? {} : { title }),
          updatedAt: ts,
        })
      }
      return emitted
    }

    if (method === 'thread/name/updated') {
      const title = asNonEmptyString(value.threadName)
        ?? asNonEmptyString(value.name)
        ?? asNonEmptyString(value.title)
        ?? asNonEmptyString(thread?.name)
      for (const providerId of providers) {
        this.notifyCatalogChanged({
          providerId,
          sessionId,
          reason: 'updated',
          ...(title === undefined ? {} : { title }),
          updatedAt: ts,
        })
      }
      return emitted
    }

    if (method === 'thread/settings/updated' || method === 'thread/unarchived') {
      for (const providerId of providers) {
        this.notifyCatalogChanged({ providerId, sessionId, reason: 'updated', updatedAt: ts })
      }
      return emitted
    }

    if (method === 'thread/archived') {
      for (const providerId of providers) {
        this.notifyCatalogChanged({ providerId, sessionId, reason: 'archived', updatedAt: ts })
      }
      return emitted
    }

    if (method === 'thread/closed' || method === 'thread/deleted') {
      for (const providerId of providers) {
        this.notifyCatalogChanged({ providerId, sessionId, reason: 'deleted', updatedAt: ts })
      }
      return emitted
    }

    return emitted
  }

  /** Forward a Control Plane multi-runtime event (Claude Code / AGY / Aiden / DSH / Codex) into the hub. */
  ingestControlPlaneEvent(envelope: ControlPlaneTaskEventEnvelopeV1): readonly PublishableEvent[] {
    if (this.closed || !envelope || envelope.type === 'heartbeat') return []
    const { providerId, sessionId, turnId } = envelope
    if (!providerId || !sessionId) return []
    const wasKnown = this.sessionProviders.has(sessionId)
    const ts = Date.parse(envelope.observedAt) || this.now()
    const emitted: PublishableEvent[] = []
    const push = (event: PublishableEvent) => {
      this.publish(event)
      emitted.push(event)
    }

    switch (envelope.type) {
      case 'task.snapshot': {
        if (envelope.task !== undefined) {
          push({ kind: 'snapshot', sessionId, providerId, chat: envelope.task, ts })
        }
        if (!wasKnown) {
          this.notifyCatalogChanged({ providerId, sessionId, reason: 'created', updatedAt: ts })
        }
        break
      }
      case 'turn.started': {
        if (!wasKnown) {
          this.notifyCatalogChanged({ providerId, sessionId, reason: 'created', updatedAt: ts })
        }
        push({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status: 'running',
          ts,
        })
        push({ kind: 'session-status', sessionId, providerId, status: 'running', updatedAt: ts })
        break
      }
      case 'turn.updated': {
        if (envelope.task !== undefined) {
          push({ kind: 'snapshot', sessionId, providerId, chat: envelope.task, ts })
        } else if (typeof envelope.outputText === 'string' && envelope.outputText.length > 0) {
          push({
            kind: 'item',
            sessionId,
            providerId,
            ...(turnId === undefined ? {} : { turnId }),
            itemId: `${turnId ?? 'turn'}-assistant`,
            itemType: 'message',
            status: 'in-progress',
            text: envelope.outputText.slice(0, MAX_ITEM_TEXT_CHARS),
            ts,
          })
        }
        push({ kind: 'session-status', sessionId, providerId, status: 'running', updatedAt: ts })
        break
      }
      case 'turn.completed': {
        if (typeof envelope.outputText === 'string' && envelope.outputText.length > 0) {
          push({
            kind: 'item',
            sessionId,
            providerId,
            ...(turnId === undefined ? {} : { turnId }),
            itemId: `${turnId ?? 'turn'}-assistant`,
            itemType: 'message',
            status: 'completed',
            text: envelope.outputText.slice(0, MAX_ITEM_TEXT_CHARS),
            ts,
          })
        }
        push({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status: 'completed',
          ts,
        })
        push({ kind: 'session-status', sessionId, providerId, status: 'idle', updatedAt: ts })
        break
      }
      case 'turn.interrupted': {
        push({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status: 'interrupted',
          ts,
        })
        push({ kind: 'session-status', sessionId, providerId, status: 'idle', updatedAt: ts })
        break
      }
      case 'turn.failed': {
        push({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status: 'failed',
          ts,
        })
        push({ kind: 'session-status', sessionId, providerId, status: 'error', updatedAt: ts })
        break
      }
      case 'approval.required': {
        push({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status: 'awaiting-approval',
          ts,
        })
        push({ kind: 'session-status', sessionId, providerId, status: 'awaiting-approval', updatedAt: ts })
        break
      }
      case 'approval.resolved': {
        push({
          kind: 'turn',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          status: 'running',
          ts,
        })
        push({ kind: 'session-status', sessionId, providerId, status: 'running', updatedAt: ts })
        break
      }
    }
    return emitted
  }

  /** Translate live ACP `session/update` notifications (Claude Code / AGY / DSH / Aiden) into stream events. */
  ingestAcpUpdate(
    providerId: string,
    sessionId: string,
    turnId: string | undefined,
    rawUpdate: unknown,
  ): readonly PublishableEvent[] {
    if (this.closed || !providerId || !sessionId) return []
    const update = asObject(rawUpdate)
    if (!update) return []
    const ts = this.now()
    const emitted: PublishableEvent[] = []
    const push = (event: PublishableEvent) => {
      this.publish(event)
      emitted.push(event)
    }

    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = asObject(update.content)
      if (content?.type === 'text' && typeof content.text === 'string' && content.text.length > 0) {
        push({
          kind: 'delta',
          sessionId,
          providerId,
          ...(turnId === undefined ? {} : { turnId }),
          itemId: `${turnId ?? 'turn'}-${kind === 'agent_thought_chunk' ? 'reasoning' : 'assistant'}`,
          channel: kind === 'agent_thought_chunk' ? 'reasoning' : 'text',
          delta: content.text.slice(0, MAX_DELTA_CHARS),
          ts,
        })
      }
      return emitted
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const itemId = asNonEmptyString(update.toolCallId)
      if (!itemId) return emitted
      const rawStatus = typeof update.status === 'string' ? update.status.toLowerCase() : ''
      const status: CordisXTaskStreamItemStatus = rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'failed' || rawStatus === 'error'
        ? 'failed'
        : 'in-progress'
      const toolName = asNonEmptyString(update.title) ?? asNonEmptyString(update.kind) ?? asNonEmptyString(update.name)
      const text = typeof update.rawOutput === 'string'
        ? update.rawOutput.slice(0, MAX_ITEM_TEXT_CHARS)
        : undefined
      push({
        kind: 'item',
        sessionId,
        providerId,
        ...(turnId === undefined ? {} : { turnId }),
        itemId,
        itemType: 'tool',
        status,
        ...(toolName === undefined ? {} : { toolName }),
        ...(text === undefined ? {} : { text }),
        ts,
      })
      return emitted
    }
    return emitted
  }

  /** Publish a turn lifecycle transition for ACP or custom runtimes. */
  ingestTurnStatus(
    providerId: string,
    sessionId: string,
    turnId: string | undefined,
    status: CordisXTaskStreamTurnStatus,
  ): readonly PublishableEvent[] {
    if (this.closed || !providerId || !sessionId) return []
    const wasKnown = this.sessionProviders.has(sessionId)
    const ts = this.now()
    if (!wasKnown && status === 'running') {
      this.notifyCatalogChanged({ providerId, sessionId, reason: 'created', updatedAt: ts })
    }
    const turnEvent: PublishableEvent = {
      kind: 'turn',
      sessionId,
      providerId,
      ...(turnId === undefined ? {} : { turnId }),
      status,
      ts,
    }
    const statusEvent: PublishableEvent = {
      kind: 'session-status',
      sessionId,
      providerId,
      status: turnStatusToSessionStatus(status),
      updatedAt: ts,
    }
    this.publish(turnEvent)
    this.publish(statusEvent)
    return [turnEvent, statusEvent]
  }

  close(): void {
    this.closed = true
    if (this.catalogFlushTimer !== undefined) {
      clearTimeout(this.catalogFlushTimer)
      this.catalogFlushTimer = undefined
    }
    this.pendingCatalogChanges.clear()
    for (const state of this.sessions.values()) state.listeners.clear()
    this.sessions.clear()
    this.sessionIdSubs.clear()
    this.sessionProviders.clear()
    this.statusListeners.clear()
    this.statusBuffer.length = 0
    this.latestStatuses.clear()
  }
}
