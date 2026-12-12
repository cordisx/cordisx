import {
  classifyCodexPreDispatchRpcError,
  type CodexPreDispatchRpcErrorKind,
} from '../providers/codex-rpc-error-classification.js'

type Params = Readonly<Record<string, unknown>>
type Dispatch<T> = (markSent: () => void) => Promise<T>
const passive = new Set(['thread/read', 'thread/items/list', 'thread/turns/list'])
const affectsExecution = new Set([
  'turn/start',
  'thread/resume',
  'thread/settings/update',
  'thread/rollback',
  'thread/archive',
  'thread/unarchive',
  'thread/unsubscribe',
  'thread/delete',
])
const approvalKeys = ['permissions', 'sandboxPolicy', 'sandbox', 'approvalPolicy', 'approvalsReviewer']

/** This error is produced only before the native permission operation is dispatched. */
export class SessionExecutionNotDispatched extends Error {
  constructor(
    readonly reason: 'changed' | 'reconnect' | CodexPreDispatchRpcErrorKind = 'changed',
    override readonly cause?: unknown,
  ) {
    super('SESSION_EXECUTION_NOT_DISPATCHED')
  }
}

/** One instance belongs to one native connection. Ordinary requests can still run in parallel. */
export class HeadlessSessionPolicyFence {
  private readonly inFlight = new Map<string, number>()
  private readonly policyWrites = new Map<string, Promise<void>>()
  private readonly uncertain = new Set<string>()
  private overflow = false

  constructor(private readonly canChangePolicy: (id: string) => Promise<boolean>) {}

  async run<T>(method: string, params: Params, send: Dispatch<T>): Promise<T> {
    const id = params.threadId
    if (typeof id !== 'string' || passive.has(method)) return await send(() => {})
    const changesPolicy = method === 'thread/settings/update' && approvalKeys.some(key => Object.hasOwn(params, key))
    if (changesPolicy) {
      if (this.overflow || this.uncertain.has(id)) throw new SessionExecutionNotDispatched('reconnect')
      if (this.inFlight.has(id) || this.policyWrites.has(id)) throw new SessionExecutionNotDispatched()
      let release!: () => void
      this.policyWrites.set(
        id,
        new Promise<void>(resolve => {
          release = resolve
        }),
      )
      try {
        if (!await this.canChangePolicy(id).catch(() => false)) throw new SessionExecutionNotDispatched()
        return await send(() => {})
      } finally {
        this.policyWrites.delete(id)
        release()
      }
    }
    // A pending Send keeps its ordinary authorization and rechecks it at the actual native write.
    while (this.policyWrites.has(id)) await this.policyWrites.get(id)
    this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1)
    let sent = false
    try {
      return await send(() => {
        sent = true
      })
    } catch (error) {
      // An unknown native mutation may arrive after a later idle read. Only the optional
      // permission editor is withheld for that thread until the next connection.
      // Deterministic pre-dispatch RPC rejections prove no native mutation occurred.
      if (sent && affectsExecution.has(method) && !classifyCodexPreDispatchRpcError(error)) {
        if (this.uncertain.size >= 512) this.overflow = true
        else this.uncertain.add(id)
      }
      throw error
    } finally {
      const left = this.inFlight.get(id)! - 1
      if (left) this.inFlight.set(id, left)
      else this.inFlight.delete(id)
    }
  }
}
