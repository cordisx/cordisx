import { createHash, randomUUID } from 'node:crypto'
import type { NativeSubmissionControlServer } from './native-submission-control-server.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined
type Event = { sequence: number; threadId: string; method: string; params: unknown; bytes: number }
type Pending = { reference: string; requestId: string | number; threadId: string; method: string; params: RecordValue }

/** A bounded observation of this native connection; it is not a durable event log. */
export class SessionEventLog {
  private epoch = randomUUID()
  private sequence = 0
  private bytes = 0
  private readonly events: Event[] = []
  private readonly pending = new Map<string, Pending>()
  private readonly incompleteRequests = new Set<string>()
  private readonly confirmations = new Map<
    string,
    { request: Pending; source: string; digest: string; expires: number }
  >()
  private readonly waiters = new Set<() => void>()
  private readonly unsubscribe: () => void
  private closed = false

  constructor(
    private readonly native: Pick<NativeSubmissionControlServer, 'subscribeSessionEvents' | 'respondSessionRequest'>,
  ) {
    this.unsubscribe = native.subscribeSessionEvents(value => this.observe(value))
  }

  private wake() {
    for (const waiter of this.waiters) waiter()
  }

  private observe(event: RecordValue) {
    if (event.type === 'native-session-disconnected') {
      this.epoch = randomUUID()
      this.sequence = 0
      this.events.length = 0
      this.bytes = 0
      this.pending.clear()
      this.incompleteRequests.clear()
      this.confirmations.clear()
      this.wake()
      return
    }
    if (event.type === 'native-session-request-event') {
      if (event.event === 'overflow' && typeof event.threadId === 'string') {
        this.incompleteRequests.add(event.threadId)
        this.wake()
        return
      }
      const reference = event.reference
      if (typeof reference !== 'string') return
      if (event.event !== 'requested') {
        this.pending.delete(reference)
      } else {
        const params = object(event.params)
        if (
          params && typeof params.threadId === 'string' && typeof event.method === 'string'
          && (typeof event.requestId === 'string' || typeof event.requestId === 'number')
        ) {
          this.pending.set(reference, {
            reference,
            requestId: event.requestId,
            threadId: params.threadId,
            method: event.method,
            params,
          })
        }
      }
    }
    const params = object(event.params)
    const threadId = typeof params?.threadId === 'string' ? params.threadId : event.threadId
    if (typeof threadId !== 'string') return
    const method = typeof event.method === 'string' ? event.method : String(event.event ?? 'request')
    const data = event.type === 'native-session-event' ? params : event
    const bytes = Buffer.byteLength(JSON.stringify(data))
    this.events.push({ sequence: ++this.sequence, threadId, method, params: data, bytes })
    this.bytes += bytes
    while (this.events.length > 500 || this.bytes > 1024 * 1024) this.bytes -= this.events.shift()!.bytes
    this.wake()
  }

  async watch(threadId: string, cursor: unknown, limit: number, timeoutMs: number) {
    if (this.closed) return { status: 'unavailable', reason: 'session-observer-closed' }
    const parse = typeof cursor === 'string' ? /^([0-9a-f-]{36}):(\d+)$/u.exec(cursor) : undefined
    if (cursor !== undefined && !parse) return { status: 'rejected', reason: 'invalid-event-cursor' }
    const epoch = parse?.[1] ?? this.epoch
    const after = parse ? Number(parse[2]) : 0
    if (!Number.isSafeInteger(after)) return { status: 'rejected', reason: 'invalid-event-cursor' }
    if (epoch === this.epoch && after > this.sequence) return { status: 'rejected', reason: 'invalid-event-cursor' }
    const hasEvents = () =>
      epoch !== this.epoch || this.events.some(event => event.threadId === threadId && event.sequence > after)
    if (!hasEvents() && timeoutMs > 0) {
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout>
        const done = () => {
          clearTimeout(timer)
          this.waiters.delete(notify)
          resolve()
        }
        const notify = () => {
          if (this.closed || hasEvents()) done()
        }
        timer = setTimeout(done, timeoutMs)
        this.waiters.add(notify)
        notify()
      })
    }
    if (this.closed) return { status: 'unavailable', reason: 'session-observer-closed' }
    const changed = epoch !== this.epoch
    const oldest = this.events[0]?.sequence ?? this.sequence + 1
    const gap = changed || after < oldest - 1
    const matching = this.events.filter(event => event.threadId === threadId && event.sequence > (changed ? 0 : after))
    const selected = matching.slice(0, limit)
    const end = matching.length > limit ? selected.at(-1)!.sequence : this.sequence
    return {
      status: 'observed',
      events: selected.map(({ sequence, method, params }) => ({ sequence, method, params })),
      nextCursor: `${this.epoch}:${end}`,
      gap,
      observation: 'current-connection-only',
    }
  }

  listRequests(threadId: string) {
    return [...this.pending.values()].filter(request => request.threadId === threadId)
  }

  requestsComplete(threadId: string) {
    return !this.incompleteRequests.has(threadId)
  }

  getRequest(threadId: string, reference: string) {
    const request = this.pending.get(reference)
    return request?.threadId === threadId ? request : undefined
  }

  prepareResponse(request: Pending, result: RecordValue, source: string) {
    if (this.getRequest(request.threadId, request.reference) !== request) return undefined
    for (const [token, value] of this.confirmations) if (value.expires <= Date.now()) this.confirmations.delete(token)
    if (this.confirmations.size >= 128) return undefined
    const token = randomUUID()
    this.confirmations.set(token, {
      request,
      source,
      digest: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
      expires: Date.now() + 90_000,
    })
    return token
  }

  consumeConfirmation(token: unknown, request: Pending, result: RecordValue, source: string) {
    if (typeof token !== 'string') return false
    const confirmation = this.confirmations.get(token)
    this.confirmations.delete(token)
    return confirmation !== undefined && confirmation.expires > Date.now() && confirmation.request === request
      && confirmation.source === source && this.getRequest(request.threadId, request.reference) === request
      && confirmation.digest === createHash('sha256').update(JSON.stringify(result)).digest('hex')
  }

  async respond(request: Pending, result: RecordValue) {
    if (this.getRequest(request.threadId, request.reference) !== request) return { status: 'expired' }
    return await this.native.respondSessionRequest({
      requestId: request.requestId,
      reference: request.reference,
      threadId: request.threadId,
      result,
    })
  }

  close() {
    this.unsubscribe()
    this.closed = true
    this.pending.clear()
    this.incompleteRequests.clear()
    this.confirmations.clear()
    this.wake()
    this.waiters.clear()
    this.events.length = 0
  }
}
