import type { CordisXPermissionPolicyRecordV4 } from './permission-contracts.js'
import { normalizePermissionPolicyRecordV4 } from './permission-model-v4.js'
import { isNativeManagerDomTarget } from './standalone-permission-contract.js'
import { canonicalTaskJson } from './agent-task-record.js'

/** A signed client decision for one owner-verifiable Agent/Session scope. */
export interface AgentRuntimeOnceProof {
  readonly version: 1
  readonly kind: 'agent-runtime-v4'
  readonly target: 'native'
  readonly rendererId: string
  readonly profileId: string
  readonly ownerGeneration: string
  readonly moduleGeneration: string
  readonly requestId: string
  readonly decisionId: string
  readonly issuedAt: number
  readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
  readonly record: CordisXPermissionPolicyRecordV4
  readonly decision: 'allow-once' | 'deny-once'
  readonly taskScope?: unknown
  readonly createScope?: { readonly kind: 'host-create'; readonly reservedSessionId: string }
  readonly persistentCreateFingerprint?: `sha256:${string}`
  readonly authorizationOrigin?: 'certified-policy'
}

export function normalizeAgentRuntimeOnceProof(value: unknown): AgentRuntimeOnceProof {
  const invalid = (): never => {
    throw new Error('agent-runtime-once-proof-invalid')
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
    'issuedAt',
    'artifact',
    'record',
    'decision',
    ...(Object.hasOwn(item, 'taskScope') ? ['taskScope'] : []),
    ...(Object.hasOwn(item, 'createScope') ? ['createScope'] : []),
    ...(Object.hasOwn(item, 'persistentCreateFingerprint') ? ['persistentCreateFingerprint'] : []),
    ...(Object.hasOwn(item, 'authorizationOrigin') ? ['authorizationOrigin'] : []),
  ]
  if (
    Object.keys(item).length !== keys.length || Object.keys(item).some(key => !keys.includes(key))
    || item.version !== 1 || item.kind !== 'agent-runtime-v4' || item.target !== 'native'
    || typeof item.rendererId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.rendererId)
    || typeof item.profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.profileId)
    || typeof item.ownerGeneration !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.ownerGeneration)
    || typeof item.moduleGeneration !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(item.moduleGeneration)
    || typeof item.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(item.requestId)
    || typeof item.decisionId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.decisionId)
    || !Number.isSafeInteger(item.issuedAt) || Number(item.issuedAt) < 0
    || item.decision !== 'allow-once' && item.decision !== 'deny-once'
    || item.authorizationOrigin !== undefined && (item.authorizationOrigin !== 'certified-policy'
        || item.decision !== 'allow-once' || item.persistentCreateFingerprint !== undefined)
    || !item.artifact || typeof item.artifact !== 'object' || Array.isArray(item.artifact)
  ) return invalid()
  const artifact = item.artifact as Record<string, unknown>
  if (
    Object.keys(artifact).length !== 2 || typeof artifact.version !== 'string' || artifact.version.length === 0
    || artifact.version.length > 128 || /[\u0000-\u001f\u007f]/u.test(artifact.version)
    || typeof artifact.integrity !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(artifact.integrity)
  ) return invalid()
  const record = normalizePermissionPolicyRecordV4(item.record)
  const capability = record.key.capability
  if (
    record.key.profileId !== item.profileId || record.policy !== 'ask'
    || !['agents.', 'sessions.', 'approvals.'].some(prefix => capability.startsWith(prefix))
    || !isNativeManagerDomTarget(
      { id: record.key.identity.pluginId, source: record.key.identity.source },
      'manager.content',
    )
    || !Array.isArray(record.key.scope.sessionIds) || record.key.scope.sessionIds.length !== 1
  ) return invalid()
  let taskScope: unknown
  let createScope: AgentRuntimeOnceProof['createScope']
  if (Object.hasOwn(item, 'createScope')) {
    const value = item.createScope
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(item, 'taskScope')) {
      return invalid()
    }
    const scope = value as Record<string, unknown>
    if (
      Object.keys(scope).length !== 2 || scope.kind !== 'host-create'
      || typeof scope.reservedSessionId !== 'string' || scope.reservedSessionId.length < 1
      || scope.reservedSessionId.length > 512 || /[\u0000-\u001f\u007f]/u.test(scope.reservedSessionId)
      || capability !== 'agents.create' || record.key.scope.sessionIds[0] !== scope.reservedSessionId
    ) return invalid()
    createScope = { kind: 'host-create', reservedSessionId: scope.reservedSessionId }
  }
  if (Object.hasOwn(item, 'taskScope')) {
    try {
      if (!item.taskScope || canonicalTaskJson(item.taskScope).length > 16_384) return invalid()
      taskScope = JSON.parse(JSON.stringify(item.taskScope))
    } catch {
      return invalid()
    }
  }
  if (
    item.persistentCreateFingerprint !== undefined && (
      !createScope || typeof item.persistentCreateFingerprint !== 'string'
      || !/^sha256:[a-f0-9]{64}$/u.test(item.persistentCreateFingerprint) || item.decision !== 'allow-once'
    )
  ) return invalid()
  return {
    version: 1,
    kind: 'agent-runtime-v4',
    target: 'native',
    rendererId: item.rendererId,
    profileId: item.profileId,
    ownerGeneration: item.ownerGeneration,
    moduleGeneration: item.moduleGeneration,
    requestId: item.requestId,
    decisionId: item.decisionId,
    issuedAt: Number(item.issuedAt),
    artifact: { version: artifact.version, integrity: artifact.integrity as `sha256:${string}` },
    record,
    decision: item.decision,
    ...(taskScope === undefined ? {} : { taskScope }),
    ...(createScope === undefined ? {} : { createScope }),
    ...(item.persistentCreateFingerprint === undefined
      ? {}
      : { persistentCreateFingerprint: item.persistentCreateFingerprint as `sha256:${string}` }),
    ...(item.authorizationOrigin === undefined ? {} : { authorizationOrigin: 'certified-policy' as const }),
  }
}

export function agentRuntimeOnceProofBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(normalizeAgentRuntimeOnceProof(value)))
}
