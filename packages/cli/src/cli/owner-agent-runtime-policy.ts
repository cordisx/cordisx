import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import { agentRuntimePolicyRecord } from '../agent-runtime-policy.js'
import { type AgentCreatePolicy, agentCreatePolicyRecord } from '../agent-create-policy.js'
import { isAgentCreatePolicy } from '../permission-persistence.js'
import type { CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'
import { normalizePermissionPolicyRecordV4 } from '../permission-model-v4.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import {
  agentPolicySessionRoute,
  agentPolicyTaskCommand,
  isAgentRuntimePermission,
  isApprovalAuthorityRequesterRouteScope,
  isHostRouteSessionScopeBinding,
} from '../renderer/platform/platform-permission-types.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'

/** Resolve an exact-Session policy against the owner's verified plugin manifest. */
export function ownerAgentRuntimePolicyScope(input: {
  readonly manifest: unknown
  readonly pluginId: string
  readonly record: CordisXPermissionPolicyRecordV4 | AgentCreatePolicy
}): 'literal' | 'route' | 'owned' | 'new-sessions' | undefined {
  try {
    if (isAgentCreatePolicy(input.record)) {
      const manifest = normalizePluginManifest(input.manifest, input.pluginId)
      if (manifest.schemaVersion === 1 || manifest.schemaVersion === 4) return undefined
      const declaration = manifest.capabilities.find(item => item.name === 'agents.create')
      if (!declaration || Object.keys(declaration.scope).length !== 0) return undefined
      return attachmentEqual(
          agentCreatePolicyRecord({
            profileId: input.record.key.profileId,
            identity: input.record.key.identity,
            declaration,
            policy: input.record.policy,
          }),
          input.record,
        )
        ? 'new-sessions'
        : undefined
    }
    const record = normalizePermissionPolicyRecordV4(input.record)
    if (!isAgentRuntimePermission(record.key.capability)) return undefined
    const manifest = normalizePluginManifest(input.manifest, input.pluginId)
    if (manifest.schemaVersion === 1 || manifest.schemaVersion === 4) return undefined
    const declaration = manifest.capabilities.find(item => item.name === record.key.capability)
    if (!declaration) return undefined
    const scope = declaration.scope as Record<string, unknown>
    const ids = scope.sessionIds
    const selected = record.key.scope.sessionIds
    if (!Array.isArray(selected) || selected.length !== 1) return undefined
    const route = agentPolicySessionRoute(record.key.capability, scope)
    const kind = Array.isArray(ids) && ids.includes(selected[0]) && scope.task === undefined
        && scope.taskRequester === undefined && scope.authorityRequester === undefined
      ? 'literal'
      : route && isHostRouteSessionScopeBinding(ids)
      ? 'route'
      : route && (ids === undefined || isApprovalAuthorityRequesterRouteScope(scope.authorityRequester))
      ? 'owned'
      : undefined
    const base = {
      profileId: record.key.profileId,
      identity: record.key.identity,
      capability: record.key.capability as AgentRuntimeCapability,
      sessionId: selected[0]!,
      policy: record.policy,
    }
    if (kind && attachmentEqual(agentRuntimePolicyRecord(base), record)) return kind
    const taskPolicy = agentPolicyTaskCommand(record.key.capability, scope)
    if (!taskPolicy) return undefined
    const task = agentRuntimePolicyRecord({
      ...base,
      taskPolicy,
      manifestScope: { declaration },
    })
    return attachmentEqual(task, record) ? 'owned' : undefined
  } catch {
    return undefined
  }
}

export function ownerDeclaredAgentRuntimePolicy(input: Parameters<typeof ownerAgentRuntimePolicyScope>[0]): boolean {
  return ownerAgentRuntimePolicyScope(input) !== undefined
}

/** A Session list is useful for owner-checked route and unbound declarations. */
export function ownerHasAgentSessionPolicy(manifestValue: unknown, pluginId: string): boolean {
  try {
    const manifest = normalizePluginManifest(manifestValue, pluginId)
    return manifest.schemaVersion !== 1 && manifest.capabilities.some(item => {
      if (!isAgentRuntimePermission(item.name)) return false
      const scope = item.scope as Record<string, unknown>
      return agentPolicySessionRoute(item.name, scope) !== undefined
        || agentPolicyTaskCommand(item.name, scope) !== undefined
    })
  } catch {
    return false
  }
}
