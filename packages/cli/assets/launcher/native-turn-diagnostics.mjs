import { nativeAdmissionErrorCode } from './native-provider-errors.mjs'
import { createHash, randomUUID } from 'node:crypto'
const ref = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 20)
const name = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/-]{1,128}$/u.test(value) ? value : 'unknown'
const phases = new Set([
  'input-queue',
  'transport-ready',
  'context-invalidate',
  'execution-prepare',
  'queue-dispatch',
  'queue-wire',
  'queue-prepare-mismatch',
  'queue-gate',
  'queue-reserve',
  'queue-turn-invalid',
  'queue-pin',
  'queue-pin-changed',
  'queue-authorize',
  'queue-thread-changed',
  'queue-recheck',
  'unmarked-provider',
  'direct-start-shape',
  'direct-start-duplicate',
  'direct-start-read',
  'direct-start-target',
  'direct-start-provider',
  'direct-start-route',
  'direct-start-scope',
  'direct-start-revalidate',
  'direct-start-dispatch',
  'consume',
  'authorize',
])

/** Observe only the existing intermediary frames. Never retain content, errors, config or headers. */
export class NativeTurnDiagnostics {
  constructor(emit, now = () => performance.now()) {
    this.emit = emit
    this.now = now
    this.requests = new Map()
    this.turns = new Map()
    this.selections = new Map()
  }
  event(entry, event, extra = {}) {
    try {
      this.emit({
        event,
        requestRef: entry.requestRef,
        ...(entry.preparationRef ? { preparationRef: entry.preparationRef } : {}),
        ...(entry.operationRef ? { operationRef: entry.operationRef } : {}),
        threadRef: entry.threadRef,
        turnRef: entry.turnRef,
        provider: entry.provider,
        model: entry.model,
        method: entry.method,
        elapsedMs: Math.round(this.now() - entry.started),
        ...extra,
      })
    } catch {}
  }
  bounded(map, key, value) {
    if (map.size >= 512 && !map.has(key)) {
      const oldest = map.keys().next().value
      this.event(map.get(oldest), 'model-evidence-gap', { reason: 'correlation-capacity' })
      map.delete(oldest)
    }
    map.set(key, value)
  }
  queued(message) {
    if (!['turn/start', 'turn/steer'].includes(message?.method) || message.id === undefined) return
    const thread = ref(message.params?.threadId ?? 'unknown')
    const selected = this.selections.get(thread)
    const entry = {
      requestRef: randomUUID(),
      threadRef: thread,
      ...(typeof message.params?.clientUserMessageId === 'string' && message.params.clientUserMessageId.length > 0
          && message.params.clientUserMessageId.length <= 512
        ? { operationRef: ref(message.params.clientUserMessageId) }
        : {}),
      method: message.method,
      ...(message.method === 'turn/steer' && typeof message.params?.expectedTurnId === 'string'
        ? { turnRef: ref(message.params.expectedTurnId) }
        : {}),
      started: this.now(),
      provider: name(message.params?.modelProvider ?? selected?.provider),
      model: name(message.params?.model ?? selected?.model),
    }
    this.bounded(this.requests, message.id, entry)
    this.event(entry, 'model-queued', { support: 'upstream-http-timing-unsupported' })
  }
  stage(message, phase, state) {
    const entry = this.requests.get(message?.id)
    if (entry && phases.has(phase) && ['pending', 'ready', 'failed'].includes(state)) {
      this.event(entry, 'model-send-stage', { phase, state })
    }
  }
  fallback(message, phase, reason = 'fail-open') {
    const entry = this.requests.get(message?.id)
    if (entry && phases.has(phase)) {
      this.event(entry, 'model-send-stage', { phase, state: 'failed', outcome: 'fail-open', reason })
    }
  }
  async measure(message, phase, operation) {
    this.stage(message, phase, 'pending')
    try {
      const value = await operation()
      this.stage(message, phase, 'ready')
      return value
    } catch (error) {
      this.stage(message, phase, 'failed')
      throw error
    }
  }
  queuePorts(message, ports) {
    return {
      ...ports,
      controlCall: (type, input) =>
        phases.has(type)
          ? this.measure(message, type, () => ports.controlCall(type, input))
          : ports.controlCall(type, input),
      tracking: {
        ...ports.tracking,
        pinQueue: () => this.measure(message, 'queue-pin', () => ports.tracking.pinQueue()),
      },
    }
  }
  selected(requestId, selection) {
    const entry = this.requests.get(requestId)
    if (entry) {
      if (
        typeof selection.preparationRef === 'string'
        && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(selection.preparationRef)
      ) {
        entry.preparationRef = selection.preparationRef
      }
      entry.provider = name(selection.providerId)
      entry.model = name(selection.model)
    }
  }
  issued(message) {
    if (message?.method === 'turn/interrupt') {
      const thread = ref(message.params?.threadId ?? 'unknown')
      for (const entry of this.turns.values()) {
        if (entry.threadRef === thread) this.event(entry, 'model-cancel-requested')
      }
    }
    const entry = this.requests.get(message?.id)
    if (entry && ['turn/start', 'turn/steer'].includes(message.method)) {
      if (message.params?.model) entry.model = name(message.params.model)
      if (message.params?.modelProvider) entry.provider = name(message.params.modelProvider)
      entry.issued = true
      this.event(entry, 'model-issued')
    }
  }
  rejected(message) {
    const entry = message?.method === undefined && message?.error ? this.requests.get(message.id) : undefined
    if (!entry) return
    this.requests.delete(message.id)
    const code = !entry.issued && nativeAdmissionErrorCode(message.error)
    this.event(entry, 'model-failed', {
      reason: entry.issued ? 'local-response-error' : 'pre-dispatch-rejected',
      ...(code ? { errorCode: code } : {}),
    })
  }
  received(message) {
    const result = message?.result
    if (result?.thread?.id && (result.modelProvider || result.model)) {
      this.bounded(this.selections, ref(result.thread.id), {
        provider: name(result.modelProvider),
        model: name(result.model),
        requestRef: randomUUID(),
        started: this.now(),
      })
    }
    const request = message?.method === undefined ? this.requests.get(message?.id) : undefined
    if (request) {
      this.requests.delete(message.id)
      if (message.error) {
        this.event(request, 'model-failed', {
          reason: 'native-rpc-rejected',
          errorCode: Number.isSafeInteger(message.error.code) ? String(message.error.code) : 'unknown',
        })
      } else if (request.method === 'turn/steer') {
        if (typeof result?.turnId === 'string' && ref(result.turnId) === request.turnRef) {
          this.event(request, 'model-accepted')
        } else this.event(request, 'model-evidence-gap', { reason: 'turn-association-unavailable' })
      } else if (result?.turn?.id) {
        request.turnRef = ref(result.turn.id)
        this.bounded(this.turns, request.turnRef, request)
        this.event(request, 'model-accepted')
      } else this.event(request, 'model-evidence-gap', { reason: 'turn-association-unavailable' })
    }
    const params = message?.params
    const turn = params?.turn?.id ?? params?.turnId
    if (!turn) return
    const key = ref(turn), entry = this.turns.get(key)
    if (!entry) return
    if (!entry.first) {
      entry.first = true
      this.event(entry, 'model-first-event')
    }
    if (
      !entry.firstContent && message.method === 'item/agentMessage/delta' && typeof params?.delta === 'string'
      && params.delta.length > 0
    ) {
      entry.firstContent = true
      this.event(entry, 'model-first-content')
    }
    if (message.method === 'error') {
      this.event(entry, 'model-error', { reason: 'native-upstream-error', support: 'upstream-http-status-unsupported' })
    }
    if (message.method === 'turn/completed') {
      const status = params.turn?.status
      this.event(
        entry,
        status === 'completed' ? 'model-completed' : status === 'interrupted' ? 'model-cancelled' : 'model-failed',
        { reason: ['completed', 'interrupted', 'failed', 'inProgress'].includes(status) ? status : 'unknown' },
      )
      this.turns.delete(key)
    }
  }
  close() {
    for (const entry of [...this.requests.values(), ...this.turns.values()]) {
      this.event(entry, 'model-cancelled', { reason: 'transport-closed' })
    }
    this.requests.clear()
    this.turns.clear()
    this.selections.clear()
  }
}
