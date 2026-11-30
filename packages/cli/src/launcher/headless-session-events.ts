import { randomUUID } from 'node:crypto'
import { SessionEventLog } from './session-event-log.js'
import { validSessionRequestResult } from '../../assets/launcher/native-session-request-result.mjs'
import {
  isNativeSessionEvent,
  projectNativeSessionEvent,
  projectNativeSessionRequest,
} from '../../assets/launcher/native-session-event-projection.mjs'

type Data = Record<string, unknown>
const object = (value: unknown): Data =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
type Pending = {
  readonly id: string | number
  readonly reference: string
  readonly threadId: string
  readonly turnId: string
  readonly method: string
  readonly nativeParams: Data
  resolve(value: unknown): void
  reject(error: Error): void
}

/** Adapt the owned app-server connection to the existing bounded session observer. */
export class HeadlessSessionEvents {
  private readonly listeners = new Set<(event: Data) => void>()
  private readonly pending = new Map<string | number, Pending>()
  private closed = false
  private generation = 0
  readonly events = new SessionEventLog({
    subscribeSessionEvents: listener => {
      this.listeners.add(listener)
      return () => this.listeners.delete(listener)
    },
    respondSessionRequest: async value => {
      const id = value.requestId
      const request = typeof id === 'string' || typeof id === 'number' ? this.pending.get(id) : undefined
      if (!request || request.reference !== value.reference || request.threadId !== value.threadId) {
        return { status: 'expired' }
      }
      if (!validSessionRequestResult(request.method, request.nativeParams, value.result)) {
        return { status: 'rejected', reason: 'invalid-request-result' }
      }
      this.pending.delete(request.id)
      request.resolve(value.result)
      this.emit({ type: 'native-session-request-event', event: 'submitted', reference: request.reference })
      // The app-server still has to receive and acknowledge the JSON-RPC response.
      return { status: 'submitted' }
    },
  })

  private emit(event: Data) {
    for (const listener of this.listeners) listener(event)
  }

  async request(
    method: string,
    params: unknown,
    id: string | number | undefined,
    owned: (threadId: string) => Promise<boolean>,
  ): Promise<{ handled: false } | { handled: true; result: Promise<unknown> }> {
    const generation = this.generation
    const value = object(params)
    if (
      ![
        'item/commandExecution/requestApproval',
        'item/fileChange/requestApproval',
        'item/permissions/requestApproval',
        'item/tool/requestUserInput',
        'mcpServer/elicitation/request',
      ]
        .includes(method)
      || typeof value.threadId !== 'string' || typeof value.turnId !== 'string'
      || id === undefined
    ) return { handled: false }
    const isOwned = await owned(value.threadId)
    if (this.closed || this.generation !== generation) throw new Error('HEADLESS_SESSION_REQUEST_UNAVAILABLE')
    if (!isOwned) return { handled: false }
    const projected = projectNativeSessionRequest(method, value)
    if (
      this.pending.has(id) || this.pending.size >= 128
      || Buffer.byteLength(JSON.stringify(projected)) > 128 * 1024
    ) {
      this.emit({ type: 'native-session-request-event', event: 'overflow', threadId: value.threadId })
      throw new Error('HEADLESS_SESSION_REQUEST_UNAVAILABLE')
    }
    const reference = randomUUID(), threadId = value.threadId, turnId = value.turnId
    const result = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { id, reference, threadId, turnId, method, nativeParams: value, resolve, reject })
    })
    this.emit({
      type: 'native-session-request-event',
      event: 'requested',
      reference,
      requestId: id,
      method,
      params: projected,
    })
    return { handled: true, result }
  }

  notification(method: string, params: unknown) {
    const value = object(params)
    const threadId = value.threadId ?? object(value.thread).id
    if (isNativeSessionEvent(method) && typeof threadId === 'string') {
      const projected = projectNativeSessionEvent(method, value, threadId)
      this.emit({
        ...projected,
        params: Buffer.byteLength(JSON.stringify(projected.params)) <= 128 * 1024
          ? projected.params
          : { threadId, truncated: true },
      })
    }
    if (method !== 'turn/completed' && method !== 'thread/closed' && method !== 'serverRequest/resolved') return
    const turn = object(value.turn).id ?? value.turnId
    for (const pending of this.pending.values()) {
      if (pending.threadId !== value.threadId) continue
      if (method === 'serverRequest/resolved' && pending.id !== value.requestId) continue
      if (method !== 'serverRequest/resolved' && turn && pending.turnId !== turn) continue
      this.pending.delete(pending.id)
      pending.reject(new Error('HEADLESS_SESSION_REQUEST_EXPIRED'))
      this.emit({ type: 'native-session-request-event', event: 'expired', reference: pending.reference })
    }
  }

  disconnected() {
    this.generation++
    for (const pending of this.pending.values()) pending.reject(new Error('HEADLESS_SESSION_CLOSED'))
    this.pending.clear()
    this.emit({ type: 'native-session-disconnected' })
  }

  close() {
    this.closed = true
    this.disconnected()
    this.events.close()
    this.listeners.clear()
  }
}
