import { createHash } from 'node:crypto'

type Data = Record<string, unknown>
type Result = Readonly<Record<string, unknown>>

/** Keep the exact request and outcome for the launch, including uncertain effects. */
export class SessionOperationLedger {
  private readonly operations = new Map<string, { fingerprint: string; result: Promise<Result> }>()

  async once(kind: string, args: Data, source: string, effect: () => Promise<Result>): Promise<Result> {
    if (typeof args.operationId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(args.operationId)) {
      return { status: 'rejected', reason: 'operation-id-required' }
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({ kind, args, source })).digest('hex')
    const prior = this.operations.get(args.operationId)
    if (prior) {
      return prior.fingerprint === fingerprint
        ? { ...await prior.result, repeated: true }
        : { status: 'rejected', reason: 'operation-id-conflict' }
    }
    if (this.operations.size >= 1024) return { status: 'unavailable', reason: 'session-operation-capacity' }
    const result = effect()
    this.operations.set(args.operationId, { fingerprint, result })
    return await result
  }
}
