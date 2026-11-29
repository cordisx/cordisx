import type {
  CordisXCapabilityDeclarationV2,
  CordisXPermissionCapabilityV2,
  CordisXPermissionScopeV2,
} from './permission-contracts.js'
import { normalizePermissionScopeV2 } from './permission-model-v2.js'
import { normalizeAbsoluteCwd } from './renderer/platform/platform-runtime-exact-scope.js'

/** Reconstruct only a single concrete target from an exact-request declaration. */
export function exactPolicyDeclaration(
  capability: string,
  rawScope: CordisXPermissionScopeV2,
  declared: ReadonlySet<string>,
): CordisXCapabilityDeclarationV2 | undefined {
  if (!declared.has(capability)) return undefined
  try {
    const scope = normalizePermissionScopeV2(rawScope)
    const keys = Object.keys(scope)
    const valid = capability === 'tasks.create'
      ? keys.length === 2 && scope.providers?.length === 1 && scope.cwdRoots?.length === 1
        && (normalizeAbsoluteCwd(scope.cwdRoots[0], 'posix') === scope.cwdRoots[0]
          || normalizeAbsoluteCwd(scope.cwdRoots[0], 'win32') === scope.cwdRoots[0])
      : ['tasks.content.read', 'tasks.control', 'turns.submit', 'turns.control'].includes(capability)
      ? keys.length === 1 && scope.sessions?.length === 1
      : capability === 'channel.accounts.connect'
      ? keys.length === 1 && scope.channelAccounts?.length === 1
      : capability === 'channel.bindings.write'
      ? keys.length === 1 && scope.channelTenants?.length === 1
      : false
    return valid ? { name: capability as CordisXPermissionCapabilityV2, required: false, scope } : undefined
  } catch {
    return undefined
  }
}
