import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import { agentRuntimePolicyRecord } from '../agent-runtime-policy.js'
import type { CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'
import { normalizePermissionPolicyRecordV4 } from '../permission-model-v4.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { isAgentRuntimePermission } from '../renderer/platform/platform-permission-types.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'

/** Resolve a static exact-Session policy from the owner's verified plugin manifest. */
export function ownerDeclaredAgentRuntimePolicy(input: {
  readonly manifest: unknown
  readonly pluginId: string
  readonly record: CordisXPermissionPolicyRecordV4
}): boolean {
  try {
    const record = normalizePermissionPolicyRecordV4(input.record)
    if (!isAgentRuntimePermission(record.key.capability)) return false
    const manifest = normalizePluginManifest(input.manifest, input.pluginId)
    if (manifest.schemaVersion === 1 || manifest.schemaVersion === 4) return false
    const declaration = manifest.capabilities.find(item => item.name === record.key.capability)
    if (!declaration) return false
    const scope = declaration.scope as Record<string, unknown>
    const ids = scope.sessionIds
    const selected = record.key.scope.sessionIds
    if (
      !Array.isArray(ids) || !Array.isArray(selected) || selected.length !== 1 || !ids.includes(selected[0])
      || scope.task !== undefined || scope.taskRequester !== undefined || scope.authorityRequester !== undefined
    ) return false
    const expected = agentRuntimePolicyRecord({
      profileId: record.key.profileId,
      identity: record.key.identity,
      capability: record.key.capability as AgentRuntimeCapability,
      sessionId: selected[0]!,
      policy: record.policy,
    })
    return attachmentEqual(expected, record)
  } catch {
    return false
  }
}
