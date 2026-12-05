import {
  type NativeSubmissionOrchestratorDescriptor,
  normalizeNativeSubmissionAction,
} from './adapter/native-submission-action-normalizer.js'
import type { NativeSendFailureCode } from './native-send-failure.js'
import { logComposerTiming } from './native-composer-diagnostics.js'
import type { NativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
  NativeSubmissionScope,
  NativeSubmitHookResult,
  PendingNativeProviderSelection,
} from './native-provider-selection-client.js'

export interface NativeSelectionOperation {
  readonly scope: NativeSubmissionScope
  readonly read?: true
  readonly settled?: Promise<void | boolean>
}

export const sameNativeSubmissionScope = (left: NativeSubmissionScope, right: NativeSubmissionScope): boolean =>
  left.targetId === right.targetId && left.rendererGeneration === right.rendererGeneration
  && left.navigationGeneration === right.navigationGeneration && left.threadId === right.threadId
  && left.composerId === right.composerId

export function nativeReadControlSignature(control: NativeModelSelectionControl | undefined): string | undefined {
  return control
    && JSON.stringify([control.model, control.reasoningEffort, control.serviceTierKnown, control.serviceTier])
}

export const validNativeOperationToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 16 && value.length <= 256 && !/[\0\r\n]/u.test(value)

export const sameNativePendingSelection = (
  left: PendingNativeProviderSelection | undefined,
  right: PendingNativeProviderSelection | undefined,
): boolean =>
  left?.providerId === right?.providerId && left?.model === right?.model
  && left?.generation === right?.generation

export async function cancelNativeSubmissionQuietly(
  channel: NativeProviderSelectionCommandChannel,
  scope: NativeSubmissionScope,
  id: string,
): Promise<void> {
  if (!validNativeOperationToken(id)) return
  try {
    await channel.submissionCancel({ scope, id })
  } catch { /* The Node authority still owns expiry and final cleanup. */ }
}

interface ReadAdmissionOptions {
  authority(): MutableNativeSubmitAuthority
  projection(): NativeProviderSelectionProjection
  operations(): ReadonlySet<NativeSelectionOperation>
  generation(): number
  lifetime(): number
  scopeCurrent(scope: NativeSubmissionScope, lifetime: number): boolean
  unsynchronized(threadId: string): boolean
  intentUnacknowledged(): boolean
  hasNextSend(): boolean
  submit(descriptor: NativeSubmissionOrchestratorDescriptor): Promise<NativeSubmitHookResult>
  cancelToken(scope: NativeSubmissionScope, token: string): Promise<void>
  refuse(
    reason: NativeSendFailureCode,
    descriptor: NativeSubmissionOrchestratorDescriptor,
    visible: boolean,
  ): NativeSubmitHookResult
}

/** Wait for an already-running read only; never repeat a submission or provider mutation. */
export class NativeProviderReadAdmission {
  private current: { cancelled: boolean; preparing: boolean; cancel(): void } | undefined

  private readonly backgroundReads = new Set<NativeSelectionOperation>()

  constructor(private readonly options: ReadAdmissionOptions) {}

  private operations(): NativeSelectionOperation[] {
    return [...this.options.operations(), ...this.backgroundReads]
  }

  /** One focus refresh spans the thread/config baseline, binding read and final composer update. */
  trackBackground(
    scope: NativeSubmissionScope,
    read: (authority: MutableNativeSubmitAuthority, ready?: () => void) => Promise<void>,
  ) {
    let finish!: (complete: boolean) => void
    const settled = new Promise<boolean>(resolve => {
      finish = resolve
    })
    const operation = { scope, read: true as const, settled }
    this.backgroundReads.add(operation)
    return {
      refresh: (authority: MutableNativeSubmitAuthority, ready?: () => void) =>
        sameNativeSubmissionScope(scope, authority.scope) && this.backgroundReads.has(operation)
          ? read(authority, ready)
          : Promise.resolve(),
      finish: (complete: boolean) => {
        this.backgroundReads.delete(operation)
        finish(complete)
      },
    }
  }

  get active(): boolean {
    return this.current !== undefined
  }

  get preparing(): boolean {
    return this.current?.preparing === true
  }

  cancel(): void {
    if (this.current) {
      this.current.cancelled = true
      this.current.cancel()
    }
  }

  async run(descriptor: NativeSubmissionOrchestratorDescriptor): Promise<NativeSubmitHookResult> {
    const before = this.options.authority()
    const projection = this.options.projection()
    const reads = this.operations().filter(operation => sameNativeSubmissionScope(operation.scope, before.scope))
    if (reads.length === 0) return this.options.submit(descriptor)
    const intent = normalizeNativeSubmissionAction({ operationId: '', operationGeneration: 0 }, descriptor)
    const supported = intent.intent === 'ordinary-send' && before.idle
      || (intent.intent === 'queue' || intent.intent === 'steer') && !before.idle
    if (
      reads.some(operation => !operation.read || !operation.settled) || !supported
      || !before.scope.threadId || intent.threadId !== before.scope.threadId
      || before.scope.composerId !== undefined && before.nativeControlSignature === undefined
      || !before.effective || !projection.effective || projection.pending !== undefined
      || before.effective.providerId !== projection.effective.providerId
      || before.effective.model !== projection.effective.model
    ) return this.options.submit(descriptor)

    const generation = this.options.generation()
    const lifetime = this.options.lifetime()
    const target = { ...projection.effective }
    const startedAt = performance.now()
    let cancel!: () => void
    const cancelled = new Promise<'cancelled'>(resolve => {
      cancel = () => resolve('cancelled')
    })
    const admission = { cancel, cancelled: false, preparing: false }
    this.current = admission
    let timer: ReturnType<typeof setTimeout> | undefined
    const changed = (): NativeSendFailureCode | undefined => {
      const after = this.options.authority()
      const current = this.options.projection()
      if (this.current !== admission || admission.cancelled || !this.options.scopeCurrent(before.scope, lifetime)) {
        return 'CX-SEND-SCOPE'
      }
      if (this.options.unsynchronized(before.scope.threadId!)) return 'CX-SEND-SYNC'
      if (
        after.idle !== before.idle || this.operations().some(op => sameNativeSubmissionScope(op.scope, before.scope))
      ) {
        return 'CX-SEND-BUSY'
      }
      if (
        this.options.generation() !== generation || !current.available || current.revision !== projection.revision
        || current.pending !== undefined || current.pendingProviderIntent !== undefined
        || this.options.intentUnacknowledged() || this.options.hasNextSend()
      ) return 'CX-SEND-PROJECTION'
      if (
        after.reasoningEffort !== before.reasoningEffort || after.serviceTier !== before.serviceTier
        || after.nativeControlSignature !== before.nativeControlSignature
        || current.effective?.providerId !== target.providerId || current.effective.model !== target.model
        || after.effective?.providerId !== target.providerId || after.effective.model !== target.model
      ) return 'CX-SEND-MODEL'
      return undefined
    }
    const reject = (reason: NativeSendFailureCode) =>
      this.options.refuse(reason, descriptor, this.options.scopeCurrent(before.scope, lifetime))
    logComposerTiming('submission/read-wait', 'pending', startedAt)
    try {
      const outcome = await Promise.race([
        Promise.all(reads.map(operation => operation.settled!)).then(results =>
          results.includes(false) ? 'failed' : 'ready'
        ),
        new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), 2_000)
        }),
        cancelled,
      ])
      const failure = outcome === 'timeout' ? 'CX-SEND-READ-TIMEOUT' : outcome === 'cancelled'
        ? 'CX-SEND-SCOPE'
        : outcome === 'failed'
        ? 'CX-SEND-PROJECTION'
        : changed()
      if (failure) {
        const state = outcome === 'timeout'
          ? 'timeout'
          : outcome === 'failed' || !this.options.projection().available || failure === 'CX-SEND-SYNC'
          ? 'failed'
          : 'stale'
        logComposerTiming('submission/read-wait', state, startedAt)
        return reject(failure)
      }
      logComposerTiming('submission/read-wait', 'ready', startedAt)
      admission.preparing = true
      const result = await this.options.submit(descriptor)
      const stale = result.allow && changed()
      if (stale && result.allow) {
        const token = result.operationToken ?? result.queueAdmission
        if (token) await this.options.cancelToken(before.scope, token)
        logComposerTiming('submission/read-wait', 'stale', startedAt)
        return reject(stale)
      }
      return result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (this.current === admission) this.current = undefined
    }
  }
}
