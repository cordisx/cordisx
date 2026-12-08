import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  controlPlaneError,
  type ControlPlaneErrorEnvelopeV1,
  type ControlPlaneResultV1,
  isValidOperationId,
} from './contracts.js'

interface PersistedEntry {
  readonly operation: string
  readonly operationId: string
  readonly digest: string
  readonly recordedAt: string
  readonly result: ControlPlaneResultV1<Record<string, unknown>>
}

interface InFlightEntry {
  readonly digest: string
  readonly promise: Promise<{
    readonly dispatched: boolean
    readonly result: ControlPlaneResultV1<Record<string, unknown>>
  }>
}

const MAX_RETAINED_OPERATIONS = 1024

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .filter(key => record[key] !== undefined)
        .sort()
        .map(key => [key, canonicalize(record[key])]),
    )
  }
  return value
}

function payloadDigest(operation: string, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify([operation, canonicalize(payload)])).digest('hex')
}

function attachRepeated<Value extends Record<string, unknown>>(
  result: ControlPlaneResultV1<Value>,
): ControlPlaneResultV1<Value> {
  const cloned = structuredClone(result)
  if ('ok' in cloned && cloned.ok === false) {
    return cloned
  }
  return { ...(cloned as Value), repeated: true } as Value
}

/**
 * Bounded operation-idempotency ledger for Control Plane mutations.
 *
 * - Identical `(operation, operationId, payload)` replays the committed outcome (`repeated: true`).
 * - Different payload with the same `(operation, operationId)` fails closed with `operation-conflict`.
 * - Failures after `markDispatched()` record `reconciliation-required` so callers never double-dispatch.
 * - Pre-dispatch validation failures do not poison the `operationId` slot.
 */
export class ControlPlaneOperationLedger {
  private readonly committed = new Map<string, PersistedEntry>()
  private readonly inFlight = new Map<string, InFlightEntry>()
  private loaded = false
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath?: string) {}

  private key(operation: string, operationId: string): string {
    return `${operation}\0${operationId}`
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded || !this.filePath) {
      this.loaded = true
      return
    }
    this.loaded = true
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as { readonly entries?: unknown }
      if (!Array.isArray(raw.entries)) return
      for (const item of raw.entries.slice(-MAX_RETAINED_OPERATIONS)) {
        if (!item || typeof item !== 'object') continue
        const entry = item as Partial<PersistedEntry>
        if (
          typeof entry.operation === 'string' && typeof entry.operationId === 'string'
          && typeof entry.digest === 'string' && entry.result && typeof entry.result === 'object'
        ) {
          this.committed.set(this.key(entry.operation, entry.operationId), entry as PersistedEntry)
        }
      }
    } catch {
      // Missing or unreadable ledger starts fresh in memory.
    }
  }

  private persist(): void {
    if (!this.filePath) return
    const file = this.filePath
    const snapshot = [...this.committed.values()]
    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(temp, `${JSON.stringify({ version: 1, entries: snapshot })}\n`, { mode: 0o600 })
      await rename(temp, file)
    }).catch(() => undefined)
  }

  async run<Value extends { readonly ok: true }>(input: {
    readonly operation: string
    readonly operationId: string | undefined
    readonly requireOperationId: boolean
    readonly payload: unknown
    readonly execute: (markDispatched: () => void) => Promise<ControlPlaneResultV1<Value>>
  }): Promise<ControlPlaneResultV1<Value>> {
    if (input.operationId === undefined) {
      if (input.requireOperationId) {
        return controlPlaneError('invalid-request', `${input.operation} requires a valid operationId`)
      }
      return await input.execute(() => {})
    }
    if (!isValidOperationId(input.operationId)) {
      return controlPlaneError(
        'invalid-request',
        'operationId must be 1..128 characters matching [A-Za-z0-9._:-]',
      )
    }

    await this.ensureLoaded()
    const operationId = input.operationId
    const slotKey = this.key(input.operation, operationId)
    const digest = payloadDigest(input.operation, input.payload)

    const existing = this.committed.get(slotKey)
    if (existing !== undefined) {
      if (existing.digest !== digest) {
        return controlPlaneError(
          'operation-conflict',
          `operationId "${operationId}" was already used with different parameters for ${input.operation}`,
          { operationId },
        )
      }
      return attachRepeated(existing.result as ControlPlaneResultV1<Value>)
    }

    const active = this.inFlight.get(slotKey)
    if (active !== undefined) {
      if (active.digest !== digest) {
        return controlPlaneError(
          'operation-conflict',
          `operationId "${operationId}" is currently in flight with different parameters for ${input.operation}`,
          { operationId },
        )
      }
      const settled = await active.promise
      return settled.dispatched
        ? attachRepeated(settled.result as ControlPlaneResultV1<Value>)
        : structuredClone(settled.result as ControlPlaneResultV1<Value>)
    }

    if (this.committed.size >= MAX_RETAINED_OPERATIONS) {
      const oldestKey = this.committed.keys().next().value
      if (typeof oldestKey === 'string') this.committed.delete(oldestKey)
    }

    let dispatched = false
    const markDispatched = () => {
      dispatched = true
    }

    const promise = (async (): Promise<{
      readonly dispatched: boolean
      readonly result: ControlPlaneResultV1<Record<string, unknown>>
    }> => {
      try {
        const outcome = await input.execute(markDispatched)
        if (outcome.ok) {
          dispatched = true
        }
        if (dispatched || (!outcome.ok && outcome.error.code === 'reconciliation-required')) {
          const entry: PersistedEntry = {
            operation: input.operation,
            operationId,
            digest,
            recordedAt: new Date().toISOString(),
            result: structuredClone(outcome as unknown as ControlPlaneResultV1<Record<string, unknown>>),
          }
          this.committed.set(slotKey, entry)
          this.persist()
        }
        return {
          dispatched,
          result: outcome as unknown as ControlPlaneResultV1<Record<string, unknown>>,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const uncertain: ControlPlaneErrorEnvelopeV1 = dispatched || message.includes('RESULT_UNKNOWN')
          ? controlPlaneError(
            'reconciliation-required',
            `Effect of ${input.operation} (${operationId}) could not be confirmed; inspect task state before retrying.`,
            { retryable: false, operationId },
          )
          : controlPlaneError('internal-error', message || 'Control plane operation failed', { operationId })
        if (uncertain.error.code === 'reconciliation-required') {
          this.committed.set(slotKey, {
            operation: input.operation,
            operationId,
            digest,
            recordedAt: new Date().toISOString(),
            result: uncertain,
          })
          this.persist()
        }
        return { dispatched: uncertain.error.code === 'reconciliation-required', result: uncertain }
      } finally {
        this.inFlight.delete(slotKey)
      }
    })()

    this.inFlight.set(slotKey, { digest, promise })
    const outcome = await promise
    return structuredClone(outcome.result as ControlPlaneResultV1<Value>)
  }

  async flush(): Promise<void> {
    await this.writeQueue
  }
}
