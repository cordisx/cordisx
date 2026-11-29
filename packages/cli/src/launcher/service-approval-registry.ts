import { randomUUID } from 'node:crypto'
import { channelApprovalPreview } from './channel-approval-card.js'

export type ServiceApprovalSource = 'web' | 'codex' | 'channel'
export type ServiceApprovalState = 'pending' | 'submitted' | 'resolved' | 'cancelled' | 'unknown'
type Decision = 'accept' | 'acceptForSession' | 'decline'
type Native = (value: Record<string, unknown>) => Promise<unknown>
type Pending = {
  readonly id: string
  readonly reference: string
  readonly request: {
    readonly requestId: string | number
    readonly threadId: string
    readonly turnId: string
    readonly itemId: string
  }
  readonly method: string
  readonly summary: string
  readonly reason: string
  readonly sessionApproval: boolean
  readonly respond: Native
  state: ServiceApprovalState
  source?: ServiceApprovalSource
  decision?: Decision
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const bounded = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)

/** Owner-only pending approvals; renderer projections must authorize their own reads and decisions. */
export class ServiceApprovalRegistry {
  private readonly byReference = new Map<string, Pending>()
  private readonly byId = new Map<string, Pending>()
  private closed = false

  observe(event: Record<string, unknown>, respond: Native): void {
    if (this.closed || !bounded(event.reference)) return
    const existing = this.byReference.get(event.reference)
    if (event.event === 'requested') {
      if (existing) return
      if (this.byReference.size >= 256) {
        const retired = [...this.byReference.values()].find(item =>
          item.state === 'resolved' || item.state === 'cancelled' || item.state === 'unknown'
        )
        if (!retired) return
        this.byReference.delete(retired.reference)
        this.byId.delete(retired.id)
      }
      const params = object(event.params)
      if (
        !bounded(params.threadId) || !bounded(params.turnId) || !bounded(params.itemId)
        || typeof event.requestId !== 'string' && typeof event.requestId !== 'number'
        || typeof event.requestId === 'string' && !bounded(event.requestId)
        || typeof event.requestId === 'number' && !Number.isSafeInteger(event.requestId)
        || !bounded(event.method)
      ) return
      const summary = channelApprovalPreview(
        params.command,
        event.method === 'item/fileChange/requestApproval' ? 'File changes requested' : 'Runtime operation',
      )
      const location = typeof params.cwd === 'string'
        ? `Working directory: ${channelApprovalPreview(params.cwd, '')}`
        : typeof params.grantRoot === 'string'
        ? `File scope: ${channelApprovalPreview(params.grantRoot, '')}`
        : ''
      const item: Pending = {
        id: randomUUID(),
        reference: event.reference,
        request: {
          requestId: event.requestId,
          threadId: params.threadId,
          turnId: params.turnId,
          itemId: params.itemId,
        },
        method: event.method,
        summary: [summary, location, params.networkApprovalContext ? 'Includes network access' : ''].filter(Boolean)
          .join('\n'),
        reason: channelApprovalPreview(params.reason, 'The runtime requests approval.'),
        sessionApproval: event.sessionApproval !== false,
        respond,
        state: 'pending',
      }
      this.byReference.set(item.reference, item)
      this.byId.set(item.id, item)
      return
    }
    if (!existing) return
    if (existing.state === 'resolved' || existing.state === 'cancelled') return
    if (event.event === 'answered' && existing.state === 'pending') existing.state = 'submitted'
    if (event.event === 'resolved') existing.state = 'resolved'
    if (event.event === 'cancelled') existing.state = 'cancelled'
    if (event.event === 'unknown') existing.state = 'unknown'
  }

  /** The caller must separately prove that this client may view the selected task. */
  list(threadId: string) {
    if (this.closed || !bounded(threadId)) return []
    return [...this.byId.values()].filter(item => item.request.threadId === threadId).map(item => ({
      id: item.id,
      threadId: item.request.threadId,
      turnId: item.request.turnId,
      method: item.method,
      summary: item.summary,
      reason: item.reason,
      sessionApproval: item.sessionApproval,
      state: item.state,
      ...(item.source === undefined ? {} : { source: item.source }),
      ...(item.decision === undefined ? {} : { decision: item.decision }),
    }))
  }

  /** Host-owned view across service tasks; never expose this directly to plugins. */
  listAll() {
    if (this.closed) return []
    const threads = new Set([...this.byId.values()].map(item => item.request.threadId))
    return [...threads].flatMap(threadId => this.list(threadId))
  }

  /** Record a locally verified transport after it accepted an exact decision. */
  recordSource(reference: string, source: ServiceApprovalSource, decision: Decision): void {
    const item = this.byReference.get(reference)
    if (!this.closed && item && item.state !== 'pending' && item.source === undefined) {
      item.source = source
      item.decision = decision
    }
  }

  /** Claim once before dispatch; an uncertain write is never automatically retried. */
  async answer(input: {
    readonly id: string
    readonly threadId: string
    readonly decision: Decision
    readonly source: ServiceApprovalSource
    readonly current: () => boolean
  }): Promise<{ readonly status: ServiceApprovalState | 'expired' | 'unsupported' }> {
    const item = this.byId.get(input.id)
    if (
      this.closed || !item || item.request.threadId !== input.threadId || item.state !== 'pending'
      || !['accept', 'acceptForSession', 'decline'].includes(input.decision)
      || !['web', 'codex', 'channel'].includes(input.source)
    ) return { status: 'expired' }
    try {
      if (!input.current()) return { status: 'expired' }
    } catch {
      return { status: 'expired' }
    }
    if (input.decision === 'acceptForSession' && !item.sessionApproval) return { status: 'unsupported' }
    item.state = 'submitted'
    try {
      const result = object(
        await item.respond({ reference: item.reference, ...item.request, decision: input.decision }),
      )
      if (result.status === 'unsupported' && item.state === 'submitted') {
        item.state = 'pending'
        delete item.source
        return { status: 'unsupported' }
      }
      // A Channel decision may claim the same native request while this
      // client is waiting. Preserve its verified source and report that this
      // client's decision did not acquire the request.
      if (result.status === 'expired' && item.source && item.source !== input.source) return { status: 'expired' }
      if (result.status === 'submitted') {
        item.source = input.source
        item.decision = input.decision
      }
      if (result.status !== 'submitted' && item.state === 'submitted') item.state = 'unknown'
    } catch (error) {
      // The headless authority uses this specific error after it accepted our
      // decision but before the transport has confirmed the native write.
      if (error instanceof Error && error.message === 'HEADLESS_APPROVAL_WRITE_UNCONFIRMED') {
        item.source = input.source
        item.decision = input.decision
      }
      if (item.state === 'submitted') item.state = 'unknown'
    }
    return { status: item.state }
  }

  close(): void {
    this.closed = true
    this.byReference.clear()
    this.byId.clear()
  }
}

/** Native approval references can be reused after a backend restarts. */
export function createServiceApprovalObserver(registry: ServiceApprovalRegistry, respond: Native) {
  const generation = randomUUID()
  return (event: Record<string, unknown>) => {
    if (!bounded(event.reference)) return
    const reference = event.reference
    registry.observe(
      { ...event, reference: `${generation}:${reference}` },
      async input => await respond({ ...input, reference }),
    )
  }
}
