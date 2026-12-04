import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../permission-contracts.js'
import type {
  CordisXPermissionAuthorizationDecisionV2,
  CordisXPermissionAuthorizationDecisionV4,
} from '../permission-contracts.js'
import type { DeferredPermissionDecision } from '../permission-deferral.js'
import { normalizePermissionPolicyRecordV2 } from '../permission-model-v2.js'
import type { PluginLifecycleCoordinator } from '../launcher/plugin-lifecycle.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { isServiceRendererModelManifest } from './service-renderer-model-manifest.js'
import { isServiceRendererManagedManifest } from './service-renderer-managed-manifest.js'
import type { ServiceRendererRuntimeGrants } from './service-renderer-runtime-grants.js'
import { type CordisXPersistedPermissionPolicyRecord, persistedPermissionRecordKey } from '../permission-persistence.js'
import { serviceRendererReviewedInstallCapabilities } from '../service-renderer-capabilities.js'

/** Bind an already-validated lifecycle review to its exact candidate and owner artifact. */
export async function issueReviewedActivationGrants(input: {
  readonly homeDir: string
  readonly coordinator: PluginLifecycleCoordinator
  readonly grants?: ServiceRendererRuntimeGrants
  readonly issuerRendererId: string
  readonly target: 'web' | 'native'
  readonly decision:
    | CordisXPermissionAuthorizationDecisionV2
    | CordisXPermissionAuthorizationDecisionV4
    | DeferredPermissionDecision
  readonly current: () => boolean
}) {
  const { decision } = input
  if (
    !input.grants || (decision.schemaVersion === 7 || decision.schemaVersion === 8)
      && decision.origin !== 'explicit-user'
  ) return undefined
  const selected = decision.decisions.filter(item =>
    serviceRendererReviewedInstallCapabilities.has(item.capability) && item.decision === 'allow-once'
  )
  if (!selected.length) return undefined
  const candidateId = decision.binding.requestId
  if (!candidateId) throw new Error('renderer-runtime-grant-unavailable')
  const candidate = await input.coordinator.store.loadCandidate(candidateId)
  const item = candidate.plugins.find(plugin => plugin.id === decision.identity.pluginId)
  if (!item?.enabled || item.moduleGeneration !== decision.binding.moduleGeneration || !input.current()) {
    throw new Error('renderer-runtime-grant-unavailable')
  }
  const staged = await loadStagedPluginPackage(input.homeDir, item.digest)
  if (staged.identitySource !== decision.identity.source || !input.current()) {
    throw new Error('renderer-runtime-grant-unavailable')
  }
  if (
    input.target === 'web' && !isServiceRendererModelManifest(staged.manifest.runtimeManifest, item.id)
    && !isServiceRendererManagedManifest(staged.manifest.runtimeManifest, item.id)
  ) {
    return undefined
  }
  const records = selected.map(choice =>
    normalizePermissionPolicyRecordV2({
      $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
      schemaVersion: 2,
      key: {
        profileId: decision.profileId,
        identity: decision.identity,
        capability: choice.capability,
        scope: choice.scope,
        securityFingerprint: choice.securityFingerprint,
      },
      policy: 'ask',
    })
  )
  if (
    records.some(record =>
      !ownerDeclaredRuntimePolicy({ manifest: staged.manifest.runtimeManifest, pluginId: item.id, record })
    )
  ) {
    throw new Error('renderer-runtime-grant-unavailable')
  }
  const issued: {
    readonly key: string
    readonly grant: { finish(applied: boolean, policyRevision?: string): void }
  }[] = []
  try {
    for (const record of records) {
      issued.push({
        key: persistedPermissionRecordKey(record),
        grant: input.grants.issueActivation({
          transactionId: candidateId,
          issuerRendererId: input.issuerRendererId,
          digest: item.digest,
          moduleGeneration: item.moduleGeneration,
          record,
        }),
      })
    }
  } catch (error) {
    for (const { grant } of issued) grant.finish(false)
    throw error
  }
  return {
    finish(
      applied: boolean,
      persisted: readonly CordisXPersistedPermissionPolicyRecord[] = [],
      policyRevision?: string,
    ) {
      const persistentKeys = new Set(persisted.map(persistedPermissionRecordKey))
      for (const { key, grant } of issued) grant.finish(applied && !persistentKeys.has(key), policyRevision)
    },
  }
}
