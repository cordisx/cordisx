import type { CordisXPermissionPolicyRecordV4 } from './permission-contracts.js'
import { isHostDomPermissionCapability, normalizePermissionPolicyRecordV4 } from './permission-model-v4.js'
import { isNativeManagerDomTarget, isStandaloneManagerDomTarget } from './standalone-permission-contract.js'

export interface HostDomRuntimeOnceProof {
  readonly version: 1
  readonly kind: 'host-dom-runtime-v4'
  readonly target: 'native' | 'standalone'
  readonly rendererId: string
  readonly profileId: string
  readonly ownerGeneration: string
  readonly moduleGeneration: string
  readonly requestId: string
  readonly decisionId: string
  readonly planId: string
  readonly issuedAt: number
  readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
  readonly record: CordisXPermissionPolicyRecordV4
  readonly decision: 'allow-once' | 'deny-once'
}

export function normalizeHostDomRuntimeOnceProof(value: unknown): HostDomRuntimeOnceProof {
  const invalid = (): never => {
    throw new Error('host-dom-runtime-once-proof-invalid')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const item = value as Record<string, unknown>
  const keys = [
    'version',
    'kind',
    'target',
    'rendererId',
    'profileId',
    'ownerGeneration',
    'moduleGeneration',
    'requestId',
    'decisionId',
    'planId',
    'issuedAt',
    'artifact',
    'record',
    'decision',
  ]
  if (
    Object.keys(item).length !== keys.length || Object.keys(item).some(key => !keys.includes(key))
    || item.version !== 1 || item.kind !== 'host-dom-runtime-v4'
    || item.target !== 'native' && item.target !== 'standalone'
    || typeof item.rendererId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.rendererId)
    || typeof item.profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.profileId)
    || typeof item.ownerGeneration !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.ownerGeneration)
    || typeof item.moduleGeneration !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(item.moduleGeneration)
    || typeof item.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(item.requestId)
    || typeof item.decisionId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.decisionId)
    || typeof item.planId !== 'string' || item.planId.length === 0 || item.planId.length > 256
    || /[\u0000-\u001f\u007f]/u.test(item.planId) || !Number.isSafeInteger(item.issuedAt) || Number(item.issuedAt) < 0
    || item.decision !== 'allow-once' && item.decision !== 'deny-once'
    || !item.artifact || typeof item.artifact !== 'object' || Array.isArray(item.artifact)
  ) return invalid()
  const artifact = item.artifact as Record<string, unknown>
  if (
    Object.keys(artifact).length !== 2 || typeof artifact.version !== 'string' || artifact.version.length === 0
    || artifact.version.length > 128 || /[\u0000-\u001f\u007f]/u.test(artifact.version)
    || typeof artifact.integrity !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(artifact.integrity)
  ) return invalid()
  const record = normalizePermissionPolicyRecordV4(item.record)
  const identity = { id: record.key.identity.pluginId, source: record.key.identity.source }
  const validTarget = item.target === 'native' ? isNativeManagerDomTarget : isStandaloneManagerDomTarget
  if (
    record.key.profileId !== item.profileId || record.policy !== 'ask'
    || !isHostDomPermissionCapability(record.key.capability) || !validTarget(identity, 'manager.content')
  ) return invalid()
  return {
    version: 1,
    kind: 'host-dom-runtime-v4',
    target: item.target,
    rendererId: item.rendererId,
    profileId: item.profileId,
    ownerGeneration: item.ownerGeneration,
    moduleGeneration: item.moduleGeneration,
    requestId: item.requestId,
    decisionId: item.decisionId,
    planId: item.planId,
    issuedAt: Number(item.issuedAt),
    artifact: { version: artifact.version, integrity: artifact.integrity as `sha256:${string}` },
    record,
    decision: item.decision,
  }
}

export function hostDomRuntimeOnceProofBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(normalizeHostDomRuntimeOnceProof(value)))
}
