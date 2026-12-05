import { createHash } from 'node:crypto'
import type { CordisXPermissionPolicyRecordV2 } from '../permission-contracts.js'
import { type CordisXPersistedPermissionPolicyRecord, persistedPermissionRecordKey } from '../permission-persistence.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import {
  serviceRendererReviewedInstallCapabilities,
  serviceRendererReviewedReadCapabilities,
} from '../service-renderer-capabilities.js'

type Grant = {
  readonly key: string
  readonly moduleGeneration: string
  readonly expires: number
  readonly current: () => boolean
  readonly policyRevision?: string
  readonly policyEpoch: number
}

type ActivationGrant = {
  readonly key: string
  readonly transactionId: string
  readonly moduleGeneration: string
  readonly digest: string
  readonly issuerRendererId: string
  readonly expires: number
  committed: boolean
  policyRevision?: string
  policyEpoch?: number
  readonly consumedPeers: Set<string>
}

/** A one-time receipt expires if the service permission snapshot changes. */
export function runtimeGrantPolicyRevision(records: readonly CordisXPersistedPermissionPolicyRecord[]): string {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex')
}

/** Owner-side one-use grants for a specific admitted renderer and request. */
export class ServiceRendererRuntimeGrants {
  private readonly sessions = new WeakMap<AbortSignal, Map<string, Grant>>()
  private readonly activations = new Map<string, ActivationGrant>()
  private policyEpoch = 0

  private readonly policyScopes = new Map<string, object>()

  /** Pin an exact Host policy key while a reviewed transfer is active. */
  observePolicyKey(key: string): () => boolean {
    let version = this.policyScopes.get(key)
    if (!version) {
      if (this.policyScopes.size >= 4096) this.policyScopes.clear()
      version = {}
      this.policyScopes.set(key, version)
    }
    return () => this.policyScopes.get(key) === version
  }

  /** A later policy mutation invalidates every previously issued one-use grant. */
  invalidateForPolicyMutation(updates?: readonly CordisXPersistedPermissionPolicyRecord[]): void {
    if (updates) { for (const record of updates) this.policyScopes.delete(persistedPermissionRecordKey(record)) }
    else this.policyScopes.clear()
    this.policyEpoch++
  }

  issue(context: ManagerRendererChannelContext, input: {
    readonly requestId: string
    readonly record: CordisXPermissionPolicyRecordV2
    readonly moduleGeneration: string
    readonly current: () => boolean
    readonly policyRevision?: string
    readonly initial?: true
  }): void {
    if (context.admitted !== true && input.initial !== true || context.signal.aborted || !input.current()) {
      throw new Error('renderer-runtime-grant-unavailable')
    }
    let grants = this.sessions.get(context.signal)
    if (!grants) {
      grants = new Map()
      this.sessions.set(context.signal, grants)
      context.signal.addEventListener('abort', () => grants!.clear(), { once: true })
    }
    const now = Date.now()
    for (const [id, grant] of grants) if (grant.expires < now) grants.delete(id)
    if (grants.size >= 4096 || grants.has(input.requestId)) throw new Error('renderer-runtime-grant-unavailable')
    grants.set(input.requestId, {
      key: persistedPermissionRecordKey(input.record),
      moduleGeneration: input.moduleGeneration,
      expires: now + 60_000,
      current: input.current,
      policyEpoch: this.policyEpoch,
      ...(input.policyRevision === undefined ? {} : { policyRevision: input.policyRevision }),
    })
  }

  consume(context: ManagerRendererChannelContext, input: {
    readonly requestId: string
    readonly record: CordisXPermissionPolicyRecordV2
    readonly moduleGeneration: string
    readonly policyRevision?: string
    readonly initial?: true
  }): boolean {
    const grants = this.sessions.get(context.signal)
    const grant = grants?.get(input.requestId)
    if (!grant) return false
    grants!.delete(input.requestId)
    try {
      return (context.admitted === true || input.initial === true) && !context.signal.aborted
        && grant.expires >= Date.now()
        && grant.moduleGeneration === input.moduleGeneration
        && grant.policyEpoch === this.policyEpoch
        && (grant.policyRevision === undefined || grant.policyRevision === input.policyRevision)
        && grant.key === persistedPermissionRecordKey(input.record) && grant.current()
    } catch {
      return false
    }
  }

  /** A reviewed install grants one scoped use; only read capabilities may run during staging. */
  issueActivation(input: {
    readonly transactionId: string
    readonly record: CordisXPermissionPolicyRecordV2
    readonly moduleGeneration: string
    readonly digest: string
    readonly issuerRendererId: string
  }): { finish(applied: boolean, policyRevision?: string): void } {
    const now = Date.now()
    for (const [id, value] of this.activations) if (value.expires < now) this.activations.delete(id)
    const key = persistedPermissionRecordKey(input.record)
    const grantId = `${input.transactionId}:${createHash('sha256').update(key).digest('hex')}`
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.transactionId)
      || !/^[a-f0-9]{64}$/u.test(input.issuerRendererId)
      || input.record.policy !== 'ask' || !serviceRendererReviewedInstallCapabilities.has(input.record.key.capability)
      || !/^sha256:[a-f0-9]{64}$/u.test(input.digest) || this.activations.has(grantId)
      || this.activations.size >= 256
    ) throw new Error('renderer-runtime-grant-unavailable')
    const grant: ActivationGrant = {
      key,
      transactionId: input.transactionId,
      moduleGeneration: input.moduleGeneration,
      digest: input.digest,
      issuerRendererId: input.issuerRendererId,
      expires: now + 300_000,
      committed: false,
      consumedPeers: new Set(),
    }
    this.activations.set(grantId, grant)
    let finished = false
    return {
      finish: (applied, policyRevision) => {
        if (finished) return
        finished = true
        if (
          !applied || grant.consumedPeers.size > 0
          || policyRevision === undefined && !serviceRendererReviewedReadCapabilities.has(input.record.key.capability)
        ) this.activations.delete(grantId)
        else {
          grant.committed = true
          grant.policyEpoch = this.policyEpoch
          if (policyRevision !== undefined) grant.policyRevision = policyRevision
        }
      },
    }
  }

  consumeActivation(input: {
    readonly transactionId?: string
    readonly record: CordisXPermissionPolicyRecordV2
    readonly moduleGeneration: string
    readonly digest: string
    readonly rendererId: string
    readonly policyRevision?: string
  }): boolean {
    const key = persistedPermissionRecordKey(input.record)
    const match = [...this.activations.entries()].find(([, grant]) =>
      grant.key === key && grant.moduleGeneration === input.moduleGeneration && grant.digest === input.digest
      && (input.transactionId === undefined ? grant.committed : grant.transactionId === input.transactionId)
    )
    const grant = match?.[1]
    if (grant?.committed && grant.issuerRendererId !== input.rendererId) return false
    if (grant?.committed && grant.policyEpoch !== this.policyEpoch) {
      this.activations.delete(match![0])
      return false
    }
    if (grant?.policyRevision !== undefined && grant.policyRevision !== input.policyRevision) {
      this.activations.delete(match![0])
      return false
    }
    if (
      !grant || grant.expires < Date.now() || !/^[a-f0-9]{64}$/u.test(input.rendererId)
      || input.transactionId !== undefined && !serviceRendererReviewedReadCapabilities.has(input.record.key.capability)
      || grant.consumedPeers.has(input.rendererId) || grant.consumedPeers.size >= 16
    ) return false
    grant.consumedPeers.add(input.rendererId)
    if (grant.committed) this.activations.delete(match![0])
    return true
  }
}
