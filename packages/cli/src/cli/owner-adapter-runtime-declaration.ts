import type { CordisXPermissionPolicyRecordV2 } from '../permission-contracts.js'
import { CapabilityRiskCatalog, CORDISX_CAPABILITY_CATALOG_VERSION } from '../capability-risk-catalog.js'
import { isChannelExactRequestDeclaration } from '../channel-exact-request-permissions.js'
import { normalizePermissionScopeV2, permissionSecurityFingerprint } from '../permission-model-v2.js'
import { isRuntimeExactRequestDeclaration } from '../runtime-exact-request-permissions.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { manifestDeclarationsV2 } from '../renderer/platform/platform-permission-types.js'
import { exactPolicyDeclaration } from '../runtime-exact-policy.js'

const runtimeCatalog = new CapabilityRiskCatalog()

/** Persistent policies cover a complete declaration or one validated exact target. */
export function ownerDeclaredRuntimePolicy(input: {
  readonly manifest: unknown
  readonly pluginId: string
  readonly record: CordisXPermissionPolicyRecordV2
}): boolean {
  try {
    ownerRuntimeDeclaration(input)
    const risk = runtimeCatalog.get(input.record.key.capability)
    return (input.record.policy !== 'allow-persistent' || risk.persistentAllow)
      && (input.record.policy !== 'deny-persistent' || risk.persistentDeny)
  } catch {
    return false
  }
}

/** Match only a current declared capability or a single concrete exact-request target. */
export function ownerRuntimeDeclaration(input: {
  readonly manifest: unknown
  readonly pluginId: string
  readonly record: CordisXPermissionPolicyRecordV2
}): { readonly exact: boolean } {
  const invalid = (): never => {
    throw new Error('adapter-permission-unavailable')
  }
  const manifest = normalizePluginManifest(input.manifest, input.pluginId)
  if (manifest.schemaVersion === 1) return invalid()
  const record = input.record
  let declaration = manifestDeclarationsV2(manifest).find(item => item.name === record.key.capability)
  let exact = false
  if (!declaration) {
    const requested = manifest.capabilities.find(item =>
      item.name === record.key.capability
      && (isRuntimeExactRequestDeclaration(item) || isChannelExactRequestDeclaration(item))
    )
    if (!requested) return invalid()
    declaration = exactPolicyDeclaration(record.key.capability, record.key.scope, new Set([requested.name]))
    if (!declaration) return invalid()
    exact = true
  }
  if (
    !attachmentEqual(normalizePermissionScopeV2(declaration.scope), record.key.scope)
    || permissionSecurityFingerprint(CORDISX_CAPABILITY_CATALOG_VERSION, declaration) !== record.key.securityFingerprint
  ) return invalid()
  return { exact }
}
