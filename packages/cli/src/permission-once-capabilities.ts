import type { CordisXPermissionIdentityV2 } from './permission-contracts.js'

export interface PermissionOnceCapabilityFilter {
  readonly runtimeGeneration: string
  readonly moduleGeneration: string | undefined
  readonly profileId: string
  readonly identity: CordisXPermissionIdentityV2
  readonly capabilities: ReadonlySet<string>
}

/** Invalidate only the plugin capabilities whose owner policies changed. */
export function clearPermissionOnceCapabilities(grants: Set<string>, input: PermissionOnceCapabilityFilter): void {
  for (const grant of grants) {
    const parsed = JSON.parse(grant) as readonly [string, string, string, string | null]
    if (parsed[2] !== input.runtimeGeneration || parsed[3] !== (input.moduleGeneration ?? null)) continue
    const key = JSON.parse(parsed[0]) as readonly [string, string, string, string]
    if (
      key[0] === input.profileId && key[1] === input.identity.source && key[2] === input.identity.pluginId
      && input.capabilities.has(key[3])
    ) grants.delete(grant)
  }
}
