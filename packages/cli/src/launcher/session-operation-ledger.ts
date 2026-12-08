import { createHmac, randomBytes } from 'node:crypto'
import { SessionOperationStore } from './session-operation-store.js'

type Data = Record<string, unknown>
type Result = Readonly<Record<string, unknown>>

/** Keep the exact request and outcome for the launch, including uncertain effects. */
export class SessionOperationLedger {
  private readonly operations = new Map<string, { fingerprint: string; result: Promise<Result>; settled: boolean }>()
  private readonly memoryKey = randomBytes(32)
  private readonly store: SessionOperationStore | undefined

  constructor(storage?: { root: string; namespace: string }) {
    if (storage) this.store = new SessionOperationStore(storage.root, storage.namespace)
  }

  async once(
    kind: string,
    args: Data,
    source: string,
    effect: (markDispatch: () => Promise<void>) => Promise<Result>,
    deferDispatch = false,
  ): Promise<Result> {
    if (typeof args.operationId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(args.operationId)) {
      return { status: 'rejected', reason: 'operation-id-required' }
    }
    const fingerprint = createHmac('sha256', this.memoryKey).update(JSON.stringify({ kind, args, source })).digest(
      'hex',
    )
    const key = JSON.stringify([source, args.operationId])
    const prior = this.operations.get(key)
    if (prior) {
      return prior.fingerprint === fingerprint
        ? { ...await prior.result, repeated: true }
        : { status: 'rejected', reason: 'operation-id-conflict' }
    }
    const result = this.store
      ? this.store.once(kind, args, source, effect, deferDispatch)
      : effect(async () => {})
    const entry = { fingerprint, result, settled: false }
    this.operations.set(key, entry)
    void result.then(value => {
      entry.settled = true
      if (
        this.store && value.reason === 'operation-storage-unavailable'
        || (kind === 'send' || kind === 'fresh-send' || kind === 'turn-control'
            || kind === 'create' && args.kind === 'native')
          && (value.status === 'rejected' || value.status === 'unavailable') && value.dispatch === 'not-dispatched'
      ) {
        this.operations.delete(key)
        return
      }
      if (this.store && this.operations.size > 128) {
        for (const [id, candidate] of this.operations) {
          if (candidate.settled && this.operations.size > 128) this.operations.delete(id)
        }
      }
    }).catch(() => {
      entry.settled = true
    })
    return await result
  }
}
