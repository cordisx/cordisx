import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import { isPermissionPolicyRecordV4 } from '../permission-persistence.js'
import { nativeSessionOwnerHasSession } from '../launcher/native-agent-session-rpc.js'
import { isAgentRuntimePermission } from '../renderer/platform/platform-permission-types.js'

/** Route and unbound policies must name an existing Session held under this plugin's owner scope. */
export async function ownerAgentSessionAuthorization(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: { readonly id: string; readonly source: string }
  readonly records: readonly CordisXPersistedPermissionPolicyRecord[]
  readonly requiresOwned?: (record: CordisXPersistedPermissionPolicyRecord) => boolean
  readonly current: () => boolean
}): Promise<boolean> {
  try {
    for (const record of input.records) {
      if (!isPermissionPolicyRecordV4(record) || !isAgentRuntimePermission(record.key.capability)) continue
      if (
        !input.current() || !input.requiresOwned || record.key.profileId !== input.profileId
        || record.key.identity.pluginId !== input.identity.id || record.key.identity.source !== input.identity.source
      ) return false
      if (!input.requiresOwned(record)) continue
      const sessions = record.key.scope.sessionIds
      if (
        !Array.isArray(sessions) || sessions.length !== 1 || !await nativeSessionOwnerHasSession({
          homeDir: input.homeDir,
          profileId: input.profileId,
          identity: { pluginId: input.identity.id, source: input.identity.source },
          sessionId: sessions[0]!,
        })
      ) return false
    }
    return input.current()
  } catch {
    return false
  }
}
