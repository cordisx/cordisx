import { randomUUID } from 'node:crypto'
import { channelApprovalPreview } from './channel-approval-card.js'
import type { RuntimeApprovalAudit, RuntimeApprovalAuditReceipt } from './runtime-approval-audit.js'

export type ServiceApprovalSource = 'web' | 'codex' | 'channel'
export type ServiceApprovalState = 'pending' | 'submitted' | 'resolved' | 'cancelled' | 'unknown'
type Decision = 'accept' | 'acceptForSession' | 'decline'
type Native = (value: Record<string, unknown>) => Promise<unknown>
type AnswerInput = {
  readonly id: string
  readonly threadId: string
  readonly decision: Decision
  readonly source: ServiceApprovalSource
  readonly current: () => boolean
}
type AnswerResult = { readonly status: ServiceApprovalState | 'expired' | 'unsupported' | 'unavailable' }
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
  audit?: RuntimeApprovalAuditReceipt
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const bounded = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)

/** Owner-only pending approvals; renderer projections must authorize their own reads and decisions. */
export class ServiceApprovalRegistry {
  private readonly byReference = new Map<string, Pending>()
  private readonly byId = new Map<string, Pending>()
  private readonly inFlight = new Set<Promise<AnswerResult>>()
  private readonly settlements = new Set<Promise<void>>()
  private closed = false

  constructor(private readonly audit?: RuntimeApprovalAudit) {}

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
    if ((event.event === 'resolved' || event.event === 'cancelled') && existing.audit && existing.source) {
      const settled = existing.audit.settle(event.event).catch(() => undefined)
      this.settlements.add(settled)
      void settled.finally(() => this.settlements.delete(settled))
    }
  }

  /** Host-only acknowledgement that an exact native request was registered. */
  hasPending(reference: string) {
    return !this.closed && this.byReference.get(reference)?.state === 'pending'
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

  async history() {
    if (this.closed || !this.audit) return []
    const items = await this.audit.recent()
    if (this.closed) return []
    return items.map(item => ({
      id: item.id,
      threadId: item.threadId,
      turnId: item.turnId,
      method: item.method,
      summary: item.method === 'item/fileChange/requestApproval' ? 'File changes requested' : 'Runtime operation',
      reason: 'Approval record from an earlier service session.',
      sessionApproval: false,
      state: item.state,
      source: item.source,
      decision: item.decision,
    }))
  }

  /** Record a locally verified transport after it accepted an exact decision. */
  recordSource(reference: string, source: ServiceApprovalSource, decision: Decision): void {
    const item = this.byReference.get(reference)
    if (!this.closed && item && item.state !== 'pending' && item.source === undefined) {
      item.source = source
      item.decision = decision
    }
  }

  /** Channel supplies this only after its own actor and binding checks. */
  async answerChannel(value: Record<string, unknown>, current: () => boolean) {
    const item = typeof value.reference === 'string' ? this.byReference.get(value.reference) : undefined
    if (
      !item || value.requestId !== item.request.requestId || value.threadId !== item.request.threadId
      || value.turnId !== item.request.turnId || value.itemId !== item.request.itemId
      || !['accept', 'acceptForSession', 'decline'].includes(String(value.decision))
    ) return { status: 'expired' as const }
    return await this.answer({
      id: item.id,
      threadId: item.request.threadId,
      decision: value.decision as Decision,
      source: 'channel',
      current,
    })
  }

  /** Claim once before dispatch; an uncertain write is never automatically retried. */
  answer(input: AnswerInput): Promise<AnswerResult> {
    const work = this.decide(input)
    this.inFlight.add(work)
    void work.then(() => this.inFlight.delete(work), () => this.inFlight.delete(work))
    return work
  }

  private async decide(input: AnswerInput): Promise<AnswerResult> {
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
    if (this.audit) {
      try {
        item.audit = await this.audit.begin({
          id: item.id,
          threadId: item.request.threadId,
          turnId: item.request.turnId,
          method: item.method,
          source: input.source,
          decision: input.decision,
        })
      } catch {
        if (item.state === 'submitted') item.state = 'pending'
        return { status: 'unavailable' }
      }
      let current = false
      try {
        current = !this.closed && input.current()
      } catch { /* An invalid caller cannot dispatch. */ }
      if (!current || item.state !== 'submitted') {
        const receipt = item.audit
        delete item.audit
        await receipt.finish('not-dispatched').catch(() => undefined)
        if (item.state === 'submitted') item.state = 'pending'
        return { status: 'expired' }
      }
    }
    let auditOutcome: 'submitted' | 'unknown' | 'not-dispatched' = 'unknown'
    try {
      const result = object(
        await item.respond({ reference: item.reference, ...item.request, decision: input.decision }),
      )
      if (result.status === 'unsupported' && item.state === 'submitted') {
        const receipt = item.audit
        delete item.audit
        await receipt?.finish('not-dispatched').catch(() => undefined)
        if (item.state === 'submitted') item.state = 'pending'
        delete item.source
        return { status: 'unsupported' }
      }
      // A Channel decision may claim the same native request while this
      // client is waiting. Preserve its verified source and report that this
      // client's decision did not acquire the request.
      if (result.status === 'expired' && item.source && item.source !== input.source) {
        const receipt = item.audit
        delete item.audit
        await receipt?.finish('not-dispatched').catch(() => undefined)
        return { status: 'expired' }
      }
      if (result.status === 'submitted') {
        item.source = input.source
        item.decision = input.decision
        auditOutcome = 'submitted'
      }
      if (result.status === 'expired') auditOutcome = 'not-dispatched'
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
    try {
      await item.audit?.finish(auditOutcome)
    } catch {
      return { status: 'unknown' }
    }
    if (auditOutcome === 'not-dispatched') delete item.audit
    // Runtime events can change the state while the response or journal write is pending.
    const state = item.state as ServiceApprovalState
    if (item.audit && item.source === input.source && (state === 'resolved' || state === 'cancelled')) {
      await item.audit.settle(state).catch(() => undefined)
    }
    return { status: item.state }
  }

  async close(): Promise<void> {
    this.closed = true
    this.byReference.clear()
    this.byId.clear()
    await Promise.allSettled([...this.inFlight])
    await Promise.allSettled([...this.settlements])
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
