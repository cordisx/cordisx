import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import type { HostCertifiedArtifactReferenceV1 } from '../../certified-policy-v8.js'
import type { CordisXCapabilityDeclaration, CordisXPlatformCapability, CordisXPluginIdentity } from '../../contracts.js'
import type { CordisXPermissionPolicyRecordV4, CordisXPermissionPolicyV2 } from '../../permission-contracts.js'
import { normalizeCertifiedPermissionProjectionV1 } from '../../permission-model-v4.js'
import { agentRuntimePolicyRecord } from '../../agent-runtime-policy.js'
import type { AgentTaskScopeSource } from '../agent-task-permission-scope.js'
import {
  agentPolicySessionRoute,
  agentPolicyTaskCommand,
  type AgentRuntimeLeaseRecord,
  type AgentRuntimePermissionFence,
  type AgentRuntimeScopeSource,
  type Registration,
} from './platform-permission-types.js'

export type OwnerAgentOnce = (input: {
  readonly moduleGeneration: string
  readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
  readonly record: CordisXPermissionPolicyRecordV4
  readonly taskScope?: AgentTaskScopeSource
  readonly createScope?: Extract<AgentRuntimeScopeSource, { readonly kind: 'host-create' }>
  readonly persistentCreateFingerprint?: `sha256:${string}`
  readonly certifiedPolicy?: true
}) => Promise<boolean>

export function agentTaskPolicyRecord(
  profileId: string,
  registration: Registration,
  capability: AgentRuntimeCapability,
  sessionId: string,
  policy: CordisXPermissionPolicyV2,
): CordisXPermissionPolicyRecordV4 {
  const declaration = registration.manifest.capabilities.find(item => item.name === capability)
  const taskPolicy = declaration && agentPolicyTaskCommand(capability, declaration.scope as Record<string, unknown>)
  if (!declaration || !taskPolicy) throw new Error('Agent task permission is unavailable')
  return agentRuntimePolicyRecord({
    profileId,
    identity: { source: registration.identity.source, pluginId: registration.identity.id },
    capability,
    sessionId,
    policy,
    taskPolicy,
    manifestScope: { declaration },
  })
}

export function agentOwnerScope(input: {
  readonly scopeSource: AgentRuntimeScopeSource
  readonly declarationScope: Record<string, unknown>
  readonly declaredSessionIds: unknown
  readonly sessionId: string
  readonly capability: AgentRuntimeCapability
}) {
  const { scopeSource, declarationScope: scope, declaredSessionIds, sessionId, capability } = input
  const eligible = Array.isArray(declaredSessionIds) && declaredSessionIds.includes(sessionId)
      && scope.task === undefined && scope.taskRequester === undefined && scope.authorityRequester === undefined
    || scopeSource.kind === 'host-route' && agentPolicySessionRoute(capability, scope) !== undefined
    || declaredSessionIds === undefined && scopeSource.kind === 'host-exact'
      && agentPolicySessionRoute(capability, scope)?.startsWith('unbound:') === true
  const taskScope = scopeSource.kind === 'host-agent-task' || scopeSource.kind === 'host-agent-task-authority'
    ? scopeSource
    : undefined
  const createScope = scopeSource.kind === 'host-create' ? scopeSource : undefined
  return { eligible, taskScope, createScope }
}

export function agentPromptDeclaration(input: {
  readonly capability: AgentRuntimeCapability
  readonly sessionId: string
  readonly scopeSource: AgentRuntimeScopeSource
  readonly required: boolean
  readonly reason?: CordisXCapabilityDeclaration['reason']
}): CordisXCapabilityDeclaration {
  const task = input.scopeSource.kind === 'host-agent-task'
    ? input.scopeSource
    : input.scopeSource.kind === 'host-agent-task-authority'
    ? input.scopeSource.lease.taskSource
    : undefined
  const display = (value: string): string => value.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 512)
  const taskReason = task === undefined ? undefined : Object.freeze({
    namespace: 'permission',
    key: 'agent-runtime.task-approval',
    fallback: `${input.capability} for command ${display(task.commandId)}; operation ${display(task.operationId)}; `
      + `requester Session ${display(task.sessionId)}`
      + (input.capability === 'approvals.answer' ? `; authority Session ${display(input.sessionId)}` : ''),
  })
  return Object.freeze({
    name: input.capability as CordisXPlatformCapability,
    required: input.required,
    reason: taskReason ?? input.reason
      ?? Object.freeze({
        namespace: 'permission',
        key: `agent-runtime.${input.capability}`,
        fallback: `${input.capability} for one exact Agent Session`,
      }),
    scope: Object.freeze({ sessionIds: Object.freeze([input.sessionId]) }),
  })
}

export function certifiedAgentFence(input: {
  readonly registration: Registration
  readonly active: () => Registration | undefined
  readonly available: () => boolean
  readonly revision: () => number
  readonly now: () => Date
  readonly web: (registration: Registration) => HostCertifiedArtifactReferenceV1 | undefined
}): (() => boolean) | undefined {
  const { registration } = input
  const artifact = registration.artifact
  const identity = { source: registration.identity.source, pluginId: registration.identity.id }
  const full = input.available() && artifact
    ? normalizeCertifiedPermissionProjectionV1(artifact.certification, identity, artifact, input.now())
    : undefined
  const certification = full ?? input.web(registration)
  if (!certification) return undefined
  const revision = input.revision()
  return () => {
    const active = input.active(), currentArtifact = active?.artifact
    const current = full && currentArtifact && input.available() && input.revision() === revision
      ? normalizeCertifiedPermissionProjectionV1(currentArtifact.certification, identity, currentArtifact, input.now())
      : !full && active
      ? input.web(active)
      : undefined
    return active?.token === registration.token
      && current?.fingerprint === certification.fingerprint && current.revision === certification.revision
  }
}

export async function confirmCertifiedAgentOwner(input: {
  readonly registration: Registration
  readonly capability: AgentRuntimeCapability
  readonly sessionId: string
  readonly scopeSource: AgentRuntimeScopeSource
  readonly declaredSessionIds: unknown
  readonly declarationScope: Record<string, unknown>
  readonly owner: OwnerAgentOnce
  readonly record: (taskScope?: AgentTaskScopeSource) => CordisXPermissionPolicyRecordV4
  readonly current: () => Promise<boolean>
}): Promise<boolean> {
  const { eligible, taskScope, createScope } = agentOwnerScope(input)
  const { moduleGeneration } = input.registration.generation, artifact = input.registration.artifact
  if ((!eligible && !taskScope && !createScope) || !moduleGeneration || !artifact) return false
  try {
    return await input.owner({
      moduleGeneration,
      artifact: { version: artifact.version, integrity: artifact.integrity },
      record: input.record(taskScope),
      ...(taskScope === undefined ? {} : { taskScope }),
      ...(createScope === undefined ? {} : { createScope }),
      certifiedPolicy: true,
    }) && await input.current()
  } catch {
    return false
  }
}

export function retireCertifiedAgentLeases(
  registration: Registration,
  leases: Map<string, AgentRuntimeLeaseRecord>,
  listeners: ReadonlySet<(fence: AgentRuntimePermissionFence) => void>,
): void {
  for (const [id, lease] of leases) {
    if (
      !lease.certifiedCurrent || lease.identity.source !== registration.identity.source
      || lease.identity.id !== registration.identity.id
      || lease.moduleGeneration !== registration.generation.moduleGeneration
    ) continue
    leases.delete(id)
    const fence = Object.freeze({
      identity: lease.identity,
      sessionId: lease.lease.sessionId,
      code: 'permission-revoked' as const,
    })
    for (const listener of listeners) {
      try {
        listener(fence)
      } catch { /* Fencing is independent of observers. */ }
    }
  }
}
