import { CORDISX_PERMISSION_POLICY_SCHEMA_V2, CORDISX_PERMISSION_POLICY_SCHEMA_V4 } from '../permission-contracts.js'
import type { CordisXPermissionPolicyRecordV2, CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'
import type { DeferredPermissionDecision, DeferredPermissionPlan } from '../permission-deferral.js'
import { assertDeferredPermissionDecision } from '../permission-deferral.js'
import { normalizePermissionPolicyRecordV2 } from '../permission-model-v2.js'
import type { PluginLifecycleCoordinator } from '../launcher/plugin-lifecycle.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { ownerDeclaredHostDomPolicy, ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { isHostDomPermissionCapability, normalizePermissionPolicyRecordV4 } from '../permission-model-v4.js'
import { isPermissionPolicyRecordV4 } from '../permission-persistence.js'
import { isServiceRendererModelManifest } from './service-renderer-model-manifest.js'
import { isServiceRendererManagedManifest } from './service-renderer-managed-manifest.js'
import { serviceRendererReviewedInstallCapabilities } from '../service-renderer-capabilities.js'

export type ReviewedRuntimePolicy = {
  readonly records: readonly (CordisXPermissionPolicyRecordV2 | CordisXPermissionPolicyRecordV4)[]
  readonly digest: `sha256:${string}`
  readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
  readonly moduleGeneration: string
}

/** Resolve a previously authenticated lifecycle choice against its exact owner candidate. */
export async function reviewedRuntimePolicy(input: {
  readonly homeDir: string
  readonly coordinator: PluginLifecycleCoordinator
  readonly plan: DeferredPermissionPlan
  readonly decision: DeferredPermissionDecision
  readonly current: () => boolean
  readonly requireWebGraph?: true
}): Promise<{ readonly policy: ReviewedRuntimePolicy; readonly activation: DeferredPermissionDecision }> {
  const { decision } = input
  assertDeferredPermissionDecision(input.plan, decision)
  const selected = decision.decisions.filter(choice => choice.decision === 'allow-persistent')
  const candidateId = decision.binding.requestId
  if (
    decision.origin !== 'explicit-user' || selected.length === 0 || selected.length > 24
    || decision.decisions.some(choice => choice.decision === 'deny-persistent') || !candidateId
    || input.requireWebGraph
      && selected.some(choice => !serviceRendererReviewedInstallCapabilities.has(choice.capability))
    || !['install', 'update', 'enable'].includes(decision.operation)
  ) throw new Error('renderer-reviewed-model-policy-unavailable')
  const candidate = await input.coordinator.store.loadCandidate(candidateId)
  const item = candidate.plugins.find(plugin => plugin.id === decision.identity.pluginId)
  if (!item?.enabled || item.moduleGeneration !== decision.binding.moduleGeneration || !input.current()) {
    throw new Error('renderer-reviewed-model-policy-unavailable')
  }
  const staged = await loadStagedPluginPackage(input.homeDir, item.digest)
  if (
    staged.identitySource !== decision.identity.source || staged.manifest.id !== item.id
    || staged.manifest.version !== item.version || input.requireWebGraph
      && !isServiceRendererModelManifest(staged.manifest.runtimeManifest, item.id)
      && !isServiceRendererManagedManifest(staged.manifest.runtimeManifest, item.id)
    || !input.current()
  ) throw new Error('renderer-reviewed-model-policy-unavailable')
  const records = selected.map(choice => {
    const hostDom = isHostDomPermissionCapability(choice.capability)
    const raw = {
      $schema: hostDom ? CORDISX_PERMISSION_POLICY_SCHEMA_V4 : CORDISX_PERMISSION_POLICY_SCHEMA_V2,
      schemaVersion: hostDom ? 4 : 2,
      key: {
        profileId: decision.profileId,
        identity: decision.identity,
        capability: choice.capability,
        scope: choice.scope,
        securityFingerprint: choice.securityFingerprint,
      },
      policy: 'allow-persistent',
    }
    return hostDom ? normalizePermissionPolicyRecordV4(raw) : normalizePermissionPolicyRecordV2(raw)
  })
  if (
    records.some(record =>
      !(isPermissionPolicyRecordV4(record)
        ? ownerDeclaredHostDomPolicy({ manifest: staged.manifest.runtimeManifest, pluginId: item.id, record })
        : ownerDeclaredRuntimePolicy({ manifest: staged.manifest.runtimeManifest, pluginId: item.id, record }))
    )
  ) {
    throw new Error('renderer-reviewed-model-policy-unavailable')
  }
  const activation: DeferredPermissionDecision = {
    ...decision,
    decisions: decision.decisions.map(choice =>
      choice.decision === 'allow-persistent' ? { ...choice, decision: 'allow-once' as const } : choice
    ),
  }
  assertDeferredPermissionDecision(input.plan, activation)
  return {
    policy: {
      records,
      digest: item.digest,
      artifact: { version: item.version, integrity: staged.artifactIntegrity ?? staged.digest },
      moduleGeneration: item.moduleGeneration,
    },
    activation,
  }
}
