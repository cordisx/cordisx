import { runtimeReviewWrite } from '../runtime-approval-proof.js'
import { createPublicKey, type JsonWebKey, type KeyObject, verify } from 'node:crypto'
import {
  type CordisXPersistedPermissionPolicyRecord,
  isAgentCreatePolicy,
  isPermissionPolicyRecordV2,
  isPermissionPolicyRecordV3,
  isPermissionPolicyRecordV4,
  normalizePersistedPermissionPolicyRecord,
  persistedPermissionRecordKey,
} from '../permission-persistence.js'
import {
  normalizeStandaloneOncePermissionProofPayload,
  normalizeStandalonePermissionProofPayload,
  standaloneOncePermissionProofBytes,
  standalonePermissionProofBytes,
} from '../standalone-permission-proof.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import { nativeRuntimeOnceProofBytes, normalizeNativeRuntimeOnceProof } from '../native-runtime-once-proof.js'
import { normalizeRuntimePolicyProof, runtimePolicyProofBytes } from '../runtime-policy-proof.js'
import { normalizeWebRuntimeOnceProof, webRuntimeOnceProofBytes } from '../web-runtime-once-proof.js'
import { lifecycleReviewProofBytes, normalizeLifecycleReviewProofPayload } from '../lifecycle-review-proof.js'
import type { DeferredPermissionDecision } from '../permission-deferral.js'
import { hostDomRuntimeOnceProofBytes, normalizeHostDomRuntimeOnceProof } from '../host-dom-runtime-once-proof.js'
import { agentRuntimeOnceProofBytes, normalizeAgentRuntimeOnceProof } from '../agent-runtime-once-proof.js'
import { isAgentRuntimePermission } from '../renderer/platform/platform-permission-types.js'
import { executionDefaultsProofBytes, normalizeExecutionDefaultsProof } from '../execution-defaults-proof.js'
import { channelTaskDefaultsProofBytes, normalizeChannelTaskDefaultsProof } from '../channel-task-defaults-proof.js'
import { normalizeRuntimeApprovalProof, runtimeApprovalProofBytes } from '../runtime-approval-proof.js'

type Entry = {
  readonly signal: AbortSignal
  readonly key: KeyObject
  readonly used: Set<string>
  readonly approvalReads: Map<string, number>
  readonly onAbort: () => void
}

function publicKey(value: unknown): KeyObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('permission-proof-key-invalid')
  const item = value as Record<string, unknown>
  if (
    Object.keys(item).length !== 4 || Object.keys(item).some(key => !['kty', 'crv', 'x', 'y'].includes(key))
    || item.kty !== 'EC' || item.crv !== 'P-256'
    || typeof item.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(item.x)
    || typeof item.y !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(item.y)
    || Buffer.from(item.x, 'base64url').length !== 32 || Buffer.from(item.y, 'base64url').length !== 32
  ) throw new Error('permission-proof-key-invalid')
  return createPublicKey({ key: item as JsonWebKey, format: 'jwk' })
}

/** Owner-private verifier for one pre-plugin key per authenticated Manager document. */
export class ManagerPermissionProofAuthority {
  private readonly entries = new Map<string, Entry>()
  private closed = false

  constructor(
    private readonly input: {
      readonly profileId: string
      readonly generation: string
      readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
      readonly target?: 'standalone' | 'native'
      readonly now?: () => number
    },
  ) {}

  private current(context: ManagerRendererChannelContext): boolean {
    try {
      return !this.closed && !context.signal.aborted && context.profileId === this.input.profileId
        && context.ownerGeneration === this.input.generation && this.input.isCurrent(context) === true
    } catch {
      return false
    }
  }

  /** Registration is single-use and must finish before renderer admission. */
  register(context: ManagerRendererChannelContext, key: unknown): void {
    if (!this.current(context) || context.admitted === true || this.entries.has(context.rendererId)) {
      throw new Error('permission-proof-unavailable')
    }
    const parsed = publicKey(key)
    const onAbort = () => this.retire(context.rendererId, entry)
    const entry: Entry = { signal: context.signal, key: parsed, used: new Set(), approvalReads: new Map(), onAbort }
    this.entries.set(context.rendererId, entry)
    context.signal.addEventListener('abort', onAbort, { once: true })
    if (!this.current(context)) {
      this.retire(context.rendererId, entry)
      throw new Error('permission-proof-unavailable')
    }
  }

  /** Verify a Host approval view or an exact, reviewed runtime decision. */
  authorizeRuntimeApproval(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly action: unknown
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        !entry || entry.signal !== context.signal || context.admitted !== true || !this.current(context)
        || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const target = this.input.target ?? 'standalone'
      const payload = normalizeRuntimeApprovalProof(proof.payload, target)
      const requested = normalizeRuntimeApprovalProof({ ...payload, action: input.action }, target)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.requestId !== input.requestId
        || JSON.stringify(payload.action) !== JSON.stringify(requested.action) || !Number.isSafeInteger(now)
        || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
      ) return false
      for (const [id, expiry] of entry.approvalReads) if (expiry < now) entry.approvalReads.delete(id)
      if (
        entry.used.has(payload.decisionId) || entry.approvalReads.has(payload.decisionId)
        || !runtimeReviewWrite(payload.action) && entry.approvalReads.size >= 512
        || runtimeReviewWrite(payload.action) && entry.used.size >= 4096
        || !verify('sha256', runtimeApprovalProofBytes(payload, target), {
          key: entry.key,
          dsaEncoding: 'ieee-p1363',
        }, signature)
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      if (!runtimeReviewWrite(payload.action)) entry.approvalReads.set(payload.decisionId, payload.issuedAt + 65_000)
      else entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  /** Accept only a fresh, exact user-reviewed change from this admitted document. */
  authorizeExecutionDefaults(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly settings: unknown
    readonly expectedRevision: number
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        !entry || entry.signal !== context.signal || context.admitted !== true || !this.current(context)
        || entry.used.size >= 4096 || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const target = this.input.target ?? 'standalone'
      const payload = normalizeExecutionDefaultsProof(proof.payload, target)
      const requested = normalizeExecutionDefaultsProof({
        ...payload,
        settings: input.settings,
        expectedRevision: input.expectedRevision,
      }, target)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.requestId !== input.requestId
        || payload.expectedRevision !== requested.expectedRevision
        || JSON.stringify(payload.settings) !== JSON.stringify(requested.settings)
        || entry.used.has(payload.decisionId) || !Number.isSafeInteger(now)
        || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || !verify('sha256', executionDefaultsProofBytes(payload, target), {
          key: entry.key,
          dsaEncoding: 'ieee-p1363',
        }, signature)
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  /** Channel defaults are a separate signed decision and cannot reuse an execution proof. */
  authorizeChannelTaskDefaults(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly action: unknown
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        !entry || entry.signal !== context.signal || context.admitted !== true || !this.current(context)
        || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const target = this.input.target ?? 'standalone'
      const payload = normalizeChannelTaskDefaultsProof(proof.payload, target)
      const requested = normalizeChannelTaskDefaultsProof({
        ...payload,
        action: input.action,
      }, target)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.requestId !== input.requestId
        || JSON.stringify(payload.action) !== JSON.stringify(requested.action)
        || !Number.isSafeInteger(now)
        || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
      ) return false
      for (const [id, expiry] of entry.approvalReads) if (expiry < now) entry.approvalReads.delete(id)
      if (
        entry.used.has(payload.decisionId) || entry.approvalReads.has(payload.decisionId)
        || payload.action.kind !== 'save' && entry.approvalReads.size >= 512
        || payload.action.kind === 'save' && entry.used.size >= 4096
        || !verify('sha256', channelTaskDefaultsProofBytes(payload, target), {
          key: entry.key,
          dsaEncoding: 'ieee-p1363',
        }, signature)
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      if (payload.action.kind === 'save') entry.used.add(payload.decisionId)
      else entry.approvalReads.set(payload.decisionId, payload.issuedAt + 65_000)
      return true
    } catch {
      return false
    }
  }

  authorize(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly records: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly expected: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly moduleGeneration: string
    readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        !entry || entry.signal !== context.signal || context.admitted !== true || !this.current(context)
        || input.records.length !== 1 || input.expected.length > 4096 || entry.used.size >= 4096
        || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const record = normalizePersistedPermissionPolicyRecord(input.records[0])
      const now = (this.input.now ?? Date.now)()
      if (isPermissionPolicyRecordV2(record) || isPermissionPolicyRecordV4(record) || isAgentCreatePolicy(record)) {
        const target = this.input.target ?? 'standalone'
        const payload = normalizeRuntimePolicyProof(proof.payload, target)
        if (
          payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
          || payload.ownerGeneration !== context.ownerGeneration || payload.moduleGeneration !== input.moduleGeneration
          || JSON.stringify(payload.artifact) !== JSON.stringify(input.artifact)
          || payload.requestId !== input.requestId
          || entry.used.has(payload.decisionId) || !Number.isSafeInteger(now)
          || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
          || JSON.stringify(record) !== JSON.stringify(payload.record)
        ) return false
        const key = persistedPermissionRecordKey(payload.record)
        const prior = input.expected.filter(item =>
          (isPermissionPolicyRecordV2(item) || isPermissionPolicyRecordV4(item) || isAgentCreatePolicy(item))
          && persistedPermissionRecordKey(item) === key
        )
        if (prior.length > 1 || (prior[0]?.policy ?? 'ask') !== payload.observed) return false
        if (
          !verify('sha256', runtimePolicyProofBytes(payload, target), {
            key: entry.key,
            dsaEncoding: 'ieee-p1363',
          }, signature)
        ) return false
        if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
        entry.used.add(payload.decisionId)
        return true
      }
      const payload = normalizeStandalonePermissionProofPayload(proof.payload, this.input.target)
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.moduleGeneration !== input.moduleGeneration
        || JSON.stringify(payload.artifact) !== JSON.stringify(input.artifact)
        || payload.requestId !== input.requestId || entry.used.has(payload.decisionId)
        || !Number.isSafeInteger(now) || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || JSON.stringify(record) !== JSON.stringify(payload.record)
      ) return false
      const key = persistedPermissionRecordKey(payload.record)
      const prior = input.expected.filter(item =>
        isPermissionPolicyRecordV3(item) && persistedPermissionRecordKey(item) === key
      )
      if (prior.length > 1 || (prior[0]?.policy ?? 'ask') !== payload.observed) return false
      if (
        !verify(
          'sha256',
          standalonePermissionProofBytes(payload, this.input.target),
          { key: entry.key, dsaEncoding: 'ieee-p1363' },
          signature,
        )
      ) {
        return false
      }
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  authorizeOnce(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly record: CordisXPersistedPermissionPolicyRecord
    readonly decision: 'allow-once' | 'deny-once'
    readonly expected: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly moduleGeneration: string
    readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        !entry || entry.signal !== context.signal || context.admitted !== true || !this.current(context)
        || input.expected.length > 4096 || entry.used.size >= 4096
        || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const payload = normalizeStandaloneOncePermissionProofPayload(proof.payload, this.input.target)
      const record = normalizePersistedPermissionPolicyRecord(input.record)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.moduleGeneration !== input.moduleGeneration
        || JSON.stringify(payload.artifact) !== JSON.stringify(input.artifact)
        || payload.requestId !== input.requestId || payload.decision !== input.decision
        || entry.used.has(payload.decisionId)
        || !Number.isSafeInteger(now) || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || JSON.stringify(record) !== JSON.stringify(payload.record)
      ) return false
      const key = persistedPermissionRecordKey(payload.record)
      const prior = input.expected.filter(item =>
        isPermissionPolicyRecordV3(item) && persistedPermissionRecordKey(item) === key
      )
      if (prior.length > 1 || (prior[0]?.policy ?? 'ask') !== 'ask') return false
      if (
        !verify('sha256', standaloneOncePermissionProofBytes(payload, this.input.target), {
          key: entry.key,
          dsaEncoding: 'ieee-p1363',
        }, signature)
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  authorizeHostDomOnce(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly record: CordisXPersistedPermissionPolicyRecord
    readonly decision: 'allow-once' | 'deny-once'
    readonly expected: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly moduleGeneration: string
    readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        !entry || entry.signal !== context.signal || context.admitted !== true || !this.current(context)
        || input.expected.length > 4096 || entry.used.size >= 4096 || !input.proof
        || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const record = normalizePersistedPermissionPolicyRecord(input.record)
      const agent = isPermissionPolicyRecordV4(record) && isAgentRuntimePermission(record.key.capability)
      const payload = agent
        ? normalizeAgentRuntimeOnceProof(proof.payload)
        : normalizeHostDomRuntimeOnceProof(proof.payload)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.target !== (this.input.target ?? 'standalone') || payload.rendererId !== context.rendererId
        || payload.profileId !== context.profileId || payload.ownerGeneration !== context.ownerGeneration
        || payload.moduleGeneration !== input.moduleGeneration
        || JSON.stringify(payload.artifact) !== JSON.stringify(input.artifact)
        || payload.requestId !== input.requestId || payload.decision !== input.decision
        || entry.used.has(payload.decisionId)
        || !Number.isSafeInteger(now) || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || JSON.stringify(record) !== JSON.stringify(payload.record)
      ) return false
      const key = persistedPermissionRecordKey(payload.record)
      const prior = input.expected.filter(item =>
        isPermissionPolicyRecordV4(item) && persistedPermissionRecordKey(item) === key
      )
      if (prior.length > 1 || (prior[0]?.policy ?? 'ask') !== 'ask') return false
      if (
        !verify(
          'sha256',
          agent ? agentRuntimeOnceProofBytes(payload) : hostDomRuntimeOnceProofBytes(payload),
          { key: entry.key, dsaEncoding: 'ieee-p1363' },
          signature,
        )
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  authorizeRuntimeOnce(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly record: CordisXPersistedPermissionPolicyRecord
    readonly decision: 'allow-once' | 'deny-once'
    readonly expected: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly moduleGeneration: string
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        this.input.target !== 'native' || !entry || entry.signal !== context.signal || context.admitted !== true
        || !this.current(context) || input.expected.length > 4096 || entry.used.size >= 4096
        || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const payload = normalizeNativeRuntimeOnceProof(proof.payload)
      const record = normalizePersistedPermissionPolicyRecord(input.record)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.moduleGeneration !== input.moduleGeneration
        || payload.requestId !== input.requestId || payload.decision !== input.decision
        || entry.used.has(payload.decisionId) || !Number.isSafeInteger(now)
        || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || JSON.stringify(record) !== JSON.stringify(payload.record)
      ) return false
      const key = persistedPermissionRecordKey(payload.record)
      const prior = input.expected.filter(item =>
        isPermissionPolicyRecordV2(item) && persistedPermissionRecordKey(item) === key
      )
      if (prior.length > 1 || (prior[0]?.policy ?? 'ask') !== payload.observed) return false
      if (
        !verify(
          'sha256',
          nativeRuntimeOnceProofBytes(payload),
          { key: entry.key, dsaEncoding: 'ieee-p1363' },
          signature,
        )
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  authorizeWebRuntimeOnce(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly record: CordisXPersistedPermissionPolicyRecord
    readonly decision: 'allow-once' | 'deny-once'
    readonly expected: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly moduleGeneration: string
    readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
    readonly proof: unknown
    /** Only an owner-verified initial read path may verify a pre-admission decision. */
    readonly initial?: true
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        this.input.target === 'native' || !entry || entry.signal !== context.signal
        || context.admitted !== true && input.initial !== true
        || !this.current(context) || input.expected.length > 4096 || entry.used.size >= 4096
        || !input.proof || typeof input.proof !== 'object' || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const payload = normalizeWebRuntimeOnceProof(proof.payload)
      const record = normalizePersistedPermissionPolicyRecord(input.record)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.moduleGeneration !== input.moduleGeneration
        || JSON.stringify(payload.artifact) !== JSON.stringify(input.artifact)
        || payload.requestId !== input.requestId || payload.decision !== input.decision
        || entry.used.has(payload.decisionId) || !Number.isSafeInteger(now)
        || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || JSON.stringify(record) !== JSON.stringify(payload.record)
      ) return false
      const key = persistedPermissionRecordKey(payload.record)
      const prior = input.expected.filter(item =>
        isPermissionPolicyRecordV2(item) && persistedPermissionRecordKey(item) === key
      )
      if (prior.length > 1 || (prior[0]?.policy ?? 'ask') !== payload.observed) return false
      if (
        !verify('sha256', webRuntimeOnceProofBytes(payload), { key: entry.key, dsaEncoding: 'ieee-p1363' }, signature)
      ) {
        return false
      }
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  authorizeLifecycle(input: {
    readonly context: ManagerRendererChannelContext
    readonly requestId: string
    readonly reviewToken: string
    readonly decision: DeferredPermissionDecision
    readonly proof: unknown
  }): boolean {
    try {
      const { context } = input
      const entry = this.entries.get(context.rendererId)
      if (
        this.input.target === 'native' || !entry || entry.signal !== context.signal || context.admitted !== true
        || !this.current(context) || entry.used.size >= 4096 || !input.proof || typeof input.proof !== 'object'
        || Array.isArray(input.proof)
      ) return false
      const proof = input.proof as Record<string, unknown>
      if (
        Object.keys(proof).length !== 2 || Object.keys(proof).some(key => !['payload', 'signature'].includes(key))
        || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(proof.signature)
      ) return false
      const signature = Buffer.from(proof.signature, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature) return false
      const payload = normalizeLifecycleReviewProofPayload(proof.payload)
      const now = (this.input.now ?? Date.now)()
      if (
        payload.rendererId !== context.rendererId || payload.profileId !== context.profileId
        || payload.ownerGeneration !== context.ownerGeneration || payload.requestId !== input.requestId
        || payload.reviewToken !== input.reviewToken || entry.used.has(payload.decisionId)
        || !Number.isSafeInteger(now) || payload.issuedAt > now + 5_000 || now - payload.issuedAt > 60_000
        || JSON.stringify(payload.decision) !== JSON.stringify(input.decision)
      ) return false
      if (
        !verify('sha256', lifecycleReviewProofBytes(payload), { key: entry.key, dsaEncoding: 'ieee-p1363' }, signature)
      ) return false
      if (!this.current(context) || this.entries.get(context.rendererId) !== entry) return false
      entry.used.add(payload.decisionId)
      return true
    } catch {
      return false
    }
  }

  private retire(rendererId: string, entry: Entry): void {
    if (this.entries.get(rendererId) !== entry) return
    this.entries.delete(rendererId)
    entry.signal.removeEventListener('abort', entry.onAbort)
    entry.used.clear()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const [rendererId, entry] of this.entries) this.retire(rendererId, entry)
  }
}
