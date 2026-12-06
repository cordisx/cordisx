import { randomUUID } from 'node:crypto'
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { channelApprovalPreview } from './channel-approval-card.js'

function approvalInput(input: unknown, depth = 0): unknown {
  if (depth >= 4) return '[more]'
  if (typeof input === 'string') return channelApprovalPreview(input, '').slice(0, 500)
  if (input === null || typeof input === 'number' || typeof input === 'boolean') return input
  if (Array.isArray(input)) return input.slice(0, 10).map(item => approvalInput(item, depth + 1))
  if (typeof input !== 'object') return undefined
  return Object.fromEntries(
    Object.entries(input).slice(0, 20).map(([key, value]) => [
      key,
      /(?:token|secret|password|api.?key|authorization|cookie|credential|context)/iu.test(key)
        ? '[redacted]'
        : approvalInput(value, depth + 1),
    ]),
  )
}

function toolDescription(tool: RequestPermissionRequest['toolCall']): string {
  const title = channelApprovalPreview(tool.title ?? tool.name, 'Native tool')
  if (tool.rawInput === undefined) return title
  try {
    const details = JSON.stringify(approvalInput(tool.rawInput))
    return details ? `${title}\n${details.slice(0, 1100)}${details.length > 1100 ? ' [truncated]' : ''}` : title
  } catch {
    return title
  }
}

interface Pending {
  readonly sessionId: string
  readonly turnId: string
  readonly itemId: string
  readonly description: string
  readonly options: RequestPermissionRequest['options']
  readonly finish: (response: RequestPermissionResponse) => void
}

/** Map one native ACP request to one Channel approval; never translate always into session scope. */
export class ChannelAcpApprovals {
  private readonly listeners = new Set<(event: Record<string, unknown>) => void>()
  private readonly pending = new Map<string, Pending>()
  private readonly submitted = new Map<string, Pick<Pending, 'sessionId' | 'turnId' | 'itemId'>>()

  subscribe(listener: (event: Record<string, unknown>) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: Record<string, unknown>) {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch { /* A presentation listener cannot grant or interrupt a request. */ }
    }
  }

  request(
    sessionId: string,
    turnId: string,
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (signal.aborted || this.pending.size >= 128 || !request.toolCall.toolCallId) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    const reference = `acp-approval-${randomUUID()}`
    const itemId = request.toolCall.toolCallId
    return new Promise(resolve => {
      let finished = false
      const finish = (response: RequestPermissionResponse) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal.removeEventListener('abort', cancelled)
        this.pending.delete(reference)
        resolve(response)
      }
      const cancelled = () => {
        finish({ outcome: { outcome: 'cancelled' } })
        this.emit({ event: 'cancelled', reference })
      }
      const timer = setTimeout(cancelled, 10 * 60_000)
      timer.unref()
      this.pending.set(reference, {
        sessionId,
        turnId,
        itemId,
        description: toolDescription(request.toolCall),
        options: request.options,
        finish,
      })
      signal.addEventListener('abort', cancelled, { once: true })
      if (signal.aborted) return cancelled()
      this.emit({
        event: 'requested',
        reference,
        requestId: reference,
        method: 'acp/permission',
        sessionApproval: false,
        params: {
          threadId: sessionId,
          turnId,
          itemId,
          command: toolDescription(request.toolCall),
          reason: 'The runtime requests permission for this tool operation.',
        },
      })
    })
  }

  answer(input: Record<string, unknown>) {
    const reference = typeof input.reference === 'string' ? input.reference : ''
    const entry = this.pending.get(reference)
    if (
      !entry || input.requestId !== reference || input.threadId !== entry.sessionId
      || input.turnId !== entry.turnId || input.itemId !== entry.itemId
    ) return { status: 'expired' as const }
    const kind = input.decision === 'accept' ? 'allow_once' : input.decision === 'decline' ? 'reject_once' : undefined
    const matches = entry.options.filter(option => option.kind === kind)
    if (matches.length !== 1) return { status: 'unsupported' as const }
    entry.finish({ outcome: { outcome: 'selected', optionId: matches[0]!.optionId } })
    this.submitted.set(reference, { sessionId: entry.sessionId, turnId: entry.turnId, itemId: entry.itemId })
    this.emit({ event: 'answered', reference })
    return { status: 'submitted' as const }
  }

  list(sessionId: string) {
    return [...this.pending.entries()].filter(([, entry]) => entry.sessionId === sessionId).map((
      [reference, entry],
    ) => ({
      reference,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      itemId: entry.itemId,
      description: entry.description,
      options: entry.options.map(option => ({ optionId: option.optionId, kind: option.kind, name: option.name })),
    }))
  }

  /** Deliver exactly one option actually offered by the native runtime. */
  answerOption(sessionId: string, reference: string, optionId: string) {
    const entry = this.pending.get(reference)
    if (!entry || entry.sessionId !== sessionId) return { status: 'expired' as const }
    if (entry.options.filter(option => option.optionId === optionId).length !== 1) {
      return { status: 'rejected' as const, reason: 'approval-option-unavailable' }
    }
    entry.finish({ outcome: { outcome: 'selected', optionId } })
    this.submitted.set(reference, { sessionId: entry.sessionId, turnId: entry.turnId, itemId: entry.itemId })
    this.emit({ event: 'answered', reference })
    return { status: 'submitted' as const }
  }

  cancelRequest(sessionId: string, reference: string) {
    const entry = this.pending.get(reference)
    if (!entry || entry.sessionId !== sessionId) return { status: 'expired' as const }
    entry.finish({ outcome: { outcome: 'cancelled' } })
    this.emit({ event: 'cancelled', reference })
    return { status: 'submitted' as const }
  }

  observed(sessionId: string, turnId: string, itemId: string) {
    for (const [reference, pending] of this.submitted) {
      if (pending.sessionId !== sessionId || pending.turnId !== turnId || pending.itemId !== itemId) continue
      this.submitted.delete(reference)
      this.emit({ event: 'resolved', reference })
    }
  }

  finishTurn(sessionId: string, turnId: string, uncertain: boolean) {
    for (const [reference, pending] of this.pending) {
      if (pending.sessionId !== sessionId || pending.turnId !== turnId) continue
      pending.finish({ outcome: { outcome: 'cancelled' } })
      this.emit({ event: 'cancelled', reference })
    }
    for (const [reference, pending] of this.submitted) {
      if (pending.sessionId !== sessionId || pending.turnId !== turnId) continue
      this.submitted.delete(reference)
      this.emit({ event: uncertain ? 'unknown' : 'resolved', reference })
    }
  }

  /** Cancel requests when the trusted owner approval view is detached. */
  cancelOutstanding() {
    for (const [reference, pending] of this.pending) {
      pending.finish({ outcome: { outcome: 'cancelled' } })
      this.emit({ event: 'cancelled', reference })
    }
    for (const reference of this.submitted.keys()) this.emit({ event: 'unknown', reference })
    this.submitted.clear()
  }

  dispose() {
    this.cancelOutstanding()
    this.listeners.clear()
  }
}
