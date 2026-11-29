import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import { agentRuntimePolicyRecord } from '../agent-runtime-policy.js'
import type { CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'
import { normalizePermissionPolicyRecordV4 } from '../permission-model-v4.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import {
  isAgentRuntimePermission,
  isHostRouteSessionScopeBinding,
} from '../renderer/platform/platform-permission-types.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'

/** Resolve an exact-Session policy against the owner's verified plugin manifest. */
export function ownerAgentRuntimePolicyScope(input: {
  readonly manifest: unknown
  readonly pluginId: string
  readonly record: CordisXPermissionPolicyRecordV4
}): 'literal' | 'route' | 'owned' | undefined {
  try {
    const record = normalizePermissionPolicyRecordV4(input.record)
    if (!isAgentRuntimePermission(record.key.capability)) return undefined
    const manifest = normalizePluginManifest(input.manifest, input.pluginId)
    if (manifest.schemaVersion === 1 || manifest.schemaVersion === 4) return undefined
    const declaration = manifest.capabilities.find(item => item.name === record.key.capability)
    if (!declaration) return undefined
    const scope = declaration.scope as Record<string, unknown>
    const ids = scope.sessionIds
    const selected = record.key.scope.sessionIds
    if (
      !Array.isArray(selected) || selected.length !== 1 || scope.task !== undefined
      || scope.taskRequester !== undefined || scope.authorityRequester !== undefined
    ) return undefined
    const kind = Array.isArray(ids) && ids.includes(selected[0])
      ? 'literal'
      : ids && typeof ids === 'object' && !Array.isArray(ids)
          && (ids as Record<string, unknown>).kind === 'host-route-param'
          && (ids as Record<string, unknown>).param === 'sessionId'
      ? 'route'
      : ids === undefined && record.key.capability !== 'agents.create'
      ? 'owned'
      : undefined
    if (!kind) return undefined
    const expected = agentRuntimePolicyRecord({
      profileId: record.key.profileId,
      identity: record.key.identity,
      capability: record.key.capability as AgentRuntimeCapability,
      sessionId: selected[0]!,
      policy: record.policy,
    })
    return attachmentEqual(expected, record) ? kind : undefined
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
      return (isHostRouteSessionScopeBinding(scope.sessionIds)
        || scope.sessionIds === undefined && item.name !== 'agents.create')
        && scope.task === undefined
        && scope.taskRequester === undefined && scope.authorityRequester === undefined
    })
  } catch {
    return false
  }
}
