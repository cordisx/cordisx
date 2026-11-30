import { agentRuntimePolicyRecord } from '../agent-runtime-policy.js'
import type { CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'
import { nativeSessionOwnerCanCreate } from '../launcher/native-agent-session-rpc.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'

/** Check the declared create authority and the currently unused Session identity. */
export async function ownerAgentCreateOnce(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: { readonly id: string; readonly source: string }
  readonly manifest: unknown
  readonly record: CordisXPermissionPolicyRecordV4
  readonly createScope: unknown
  readonly current: () => boolean
}): Promise<boolean> {
  try {
    if (
      !input.current() || !input.createScope || typeof input.createScope !== 'object'
      || Array.isArray(input.createScope)
    ) return false
    const scope = input.createScope as Record<string, unknown>
    const sessionId = scope.reservedSessionId
    if (
      Object.keys(scope).length !== 2 || scope.kind !== 'host-create'
      || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512
      || /[\u0000-\u001f\u007f]/u.test(sessionId) || input.record.key.capability !== 'agents.create'
    ) return false
    const manifest = normalizePluginManifest(input.manifest, input.identity.id)
    if (manifest.schemaVersion === 1 || manifest.schemaVersion === 4) return false
    const declaration = manifest.capabilities.find(item => item.name === 'agents.create')
    if (!declaration) return false
    const declared = declaration.scope as Record<string, unknown>
    if (
      declared.sessionIds !== undefined || declared.task !== undefined || declared.taskRequester !== undefined
      || declared.authorityRequester !== undefined
    ) return false
    const expected = agentRuntimePolicyRecord({
      profileId: input.profileId,
      identity: { pluginId: input.identity.id, source: input.identity.source },
      capability: 'agents.create',
      sessionId,
      policy: 'ask',
    })
    return attachmentEqual(expected, input.record) && await nativeSessionOwnerCanCreate({
      homeDir: input.homeDir,
      profileId: input.profileId,
      identity: { pluginId: input.identity.id, source: input.identity.source },
      sessionId,
    }) && input.current()
  } catch {
    return false
  }
}
