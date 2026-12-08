import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { bridgeFailure } from './agent-bridge-contract.js'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import { codexThreadLink } from './agent-bridge.js'

export interface NativeMessageScope {
  readonly source: string
  readonly turn: string
  readonly target: string
  /** Host-created scope for a direct request on the Desktop's own stdin. */
  readonly kind?: 'desktop-direct'
}
export type NativeServiceIdentity = NonNullable<
  import('./existing-terminal-provider-rpc.js').ExistingTerminalProviderSource['expectedOwner']
>
export type NativeMessageScopeCheck = (
  scope: NativeMessageScope,
  matchesOwner?: (owner: NativeServiceIdentity) => boolean,
) => Promise<boolean>

type Data = Record<string, unknown>
type Invoke = (
  operation: 'send' | 'read',
  args: Data,
  metadata: unknown,
  beforeEffect?: () => Promise<boolean>,
) => Promise<unknown>
type Receipt = {
  readonly source: string
  readonly sessionId: string
  readonly fingerprint: string
  readonly result: Promise<Data>
  settled: boolean
}
const object = (value: unknown): Data =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}

/** The socket and owner checks identify a local source. The provider separately admits each turn. */
export function attachedMessageCurrent(
  scopeCheck: NativeMessageScopeCheck,
  target: unknown,
  metadata: unknown,
  beforeEffect: (() => Promise<boolean>) | undefined,
) {
  const source = callerThreadId(metadata), turn = callerTurnId(metadata)
  return async () => {
    if (
      !beforeEffect || !source || !turn || source === target || object(metadata)['cordisx/channelContext'] !== undefined
      || typeof target !== 'string' || !target.length || target.length > 512
    ) return false
    try {
      return await beforeEffect() && await scopeCheck({ source, turn, target }) && await beforeEffect()
    } catch {
      return false
    }
  }
}

/** The attached Desktop owns this app-server, even when the cross-app bridge is elsewhere. */
export class AttachedCodexMessages {
  private readonly receipts = new Map<string, Receipt>()
  private readonly fingerprintKey = randomBytes(32)
  constructor(private readonly invoke: Invoke, private readonly scopeCheck: NativeMessageScopeCheck) {}

  async call(
    operation: 'send_message' | 'check_operation',
    args: Data,
    metadata: unknown,
    beforeEffect?: () => Promise<boolean>,
  ) {
    const source = callerThreadId(metadata), turn = callerTurnId(metadata)
    if (!source || !turn || object(metadata)['cordisx/channelContext'] !== undefined) {
      return { status: 'rejected', reason: 'session-source-unavailable' }
    }
    const operationId = args.operationId ?? (operation === 'send_message' ? randomUUID() : undefined)
    if (typeof operationId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(operationId)) {
      return bridgeFailure('invalid-arguments', { detail: 'operationId' })
    }
    const receiptKey = JSON.stringify([source, operationId])
    const prior = this.receipts.get(receiptKey)
    const target = operation === 'check_operation' && prior?.source === source ? prior.sessionId : args.sessionId
    const current = attachedMessageCurrent(this.scopeCheck, target, metadata, beforeEffect)
    if (operation === 'check_operation') {
      if (!prior || prior.source !== source) {
        return bridgeFailure('operation-not-found', {
          retryable: false,
          howToContinue: 'Read the target session history before starting another turn.',
        })
      }
      if (!await current()) return bridgeFailure('session-scope-unavailable')
      const submitted = await prior.result
      if (!await current()) return bridgeFailure('session-scope-unavailable')
      if (submitted.status !== 'sent') return submitted
      const state = object(
        await this.invoke(
          'read',
          {
            runtime: 'codex',
            sessionId: prior.sessionId,
            view: 'turn-status',
            params: { turnId: submitted.turnId },
          },
          metadata,
          current,
        ),
      )
      if (!await current()) return bridgeFailure('session-scope-unavailable')
      if (state.status !== 'observed' || state.turnId !== submitted.turnId) {
        return { ...submitted, status: 'unavailable', reason: 'turn-state-unavailable', retryable: false }
      }
      const status = ['inProgress', 'running'].includes(String(state.turnStatus))
        ? 'running'
        : state.turnStatus === 'completed'
        ? 'done'
        : ['failed', 'interrupted'].includes(String(state.turnStatus))
        ? 'failed'
        : 'unavailable'
      return { ...submitted, status }
    }
    if (
      typeof args.sessionId !== 'string' || !args.sessionId || typeof args.prompt !== 'string'
      || !args.prompt || args.prompt.length > 100_000 || args.prompt.includes('\0')
      || Object.keys(args).some(key => !['app', 'sessionId', 'prompt', 'operationId', 'launch'].includes(key))
    ) {
      return bridgeFailure('invalid-arguments')
    }
    if (!await current()) return bridgeFailure('session-scope-unavailable')
    // Admission can await an owner round trip. Look up again before claiming the operation ID.
    const existing = this.receipts.get(receiptKey)
    const sessionId = args.sessionId
    const fingerprint = createHmac('sha256', this.fingerprintKey).update(
      JSON.stringify([source, sessionId, args.prompt]),
    )
      .digest('hex')
    if (existing) {
      if (existing.fingerprint !== fingerprint) return bridgeFailure('operation-id-conflict')
      const previous = await existing.result
      return await current() ? { ...previous, repeated: true } : bridgeFailure('session-scope-unavailable')
    }
    const result = this.invoke(
      'send',
      {
        runtime: 'codex',
        sessionId,
        mode: 'start',
        operationId,
        params: { input: [{ type: 'text', text: args.prompt, text_elements: [] }] },
      },
      metadata,
      current,
    ).then(value => {
      const reply = object(value)
      if (
        reply.status === 'accepted' && reply.sessionId === sessionId && typeof reply.turnId === 'string' && reply.turnId
      ) {
        return {
          status: 'sent',
          operationId,
          sessionId,
          turnId: reply.turnId,
          link: codexThreadLink(sessionId),
          ...(reply.repeated === true ? { repeated: true } : {}),
        }
      }
      if (
        reply.status === 'rejected'
        || reply.status === 'unavailable' && reply.reason !== 'session-operations-unavailable'
      ) return { ...reply, operationId }
      return {
        ...bridgeFailure('turn-delivery-unknown', { status: 'unavailable' }),
        operationId,
        sessionId,
        ...(reply.repeated === true ? { repeated: true } : {}),
      }
    }).catch(() => ({ ...bridgeFailure('turn-delivery-unknown', { status: 'unavailable' }), operationId, sessionId }))
    const receipt = { source, sessionId, fingerprint, result, settled: false }
    this.receipts.set(receiptKey, receipt)
    void result.then(reply => {
      receipt.settled = true
      const state = object(reply)
      if ((state.status === 'rejected' || state.status === 'unavailable') && state.dispatch === 'not-dispatched') {
        this.receipts.delete(receiptKey)
        return
      }
      // The underlying session ledger retains each operation and its outcome.
      // Retire only settled display receipts; never evict an in-flight call.
      for (const [key, item] of this.receipts) {
        if (this.receipts.size <= 128) break
        if (item.settled) this.receipts.delete(key)
      }
    })
    return await result
  }
}
