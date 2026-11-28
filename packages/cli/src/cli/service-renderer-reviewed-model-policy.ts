import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../permission-contracts.js'
import type { CordisXPermissionPolicyRecordV2 } from '../permission-contracts.js'
import type { DeferredPermissionDecision, DeferredPermissionPlan } from '../permission-deferral.js'
import { assertDeferredPermissionDecision } from '../permission-deferral.js'
import { normalizePermissionPolicyRecordV2 } from '../permission-model-v2.js'
import type { PluginLifecycleCoordinator } from '../launcher/plugin-lifecycle.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { isServiceRendererModelManifest } from './service-renderer-model-manifest.js'

export type ReviewedModelPolicy = {
  readonly record: CordisXPermissionPolicyRecordV2
  readonly digest: `sha256:${string}`
  readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
  readonly moduleGeneration: string
}

/** Resolve a previously authenticated lifecycle choice against its exact owner candidate. */
export async function reviewedModelPolicy(input: {
  readonly homeDir: string
  readonly coordinator: PluginLifecycleCoordinator
  readonly plan: DeferredPermissionPlan
  readonly decision: DeferredPermissionDecision
  readonly current: () => boolean
  readonly requireWebGraph?: true
}): Promise<{ readonly policy: ReviewedModelPolicy; readonly activation: DeferredPermissionDecision }> {
  const { decision } = input
  assertDeferredPermissionDecision(input.plan, decision)
  const [selected] = decision.decisions
  const candidateId = decision.binding.requestId
  if (
    decision.origin !== 'explicit-user' || decision.decisions.length !== 1 || !selected
    || selected.capability !== 'models.read' || selected.decision !== 'allow-persistent' || !candidateId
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
    || !input.current()
  ) throw new Error('renderer-reviewed-model-policy-unavailable')
  const record = normalizePermissionPolicyRecordV2({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
    schemaVersion: 2,
    key: {
      profileId: decision.profileId,
      identity: decision.identity,
      capability: selected.capability,
      scope: selected.scope,
      securityFingerprint: selected.securityFingerprint,
    },
    policy: 'allow-persistent',
  })
  if (!ownerDeclaredRuntimePolicy({ manifest: staged.manifest.runtimeManifest, pluginId: item.id, record })) {
    throw new Error('renderer-reviewed-model-policy-unavailable')
  }
  const activation: DeferredPermissionDecision = {
    ...decision,
    decisions: [{ ...selected, decision: 'allow-once' }],
  }
  assertDeferredPermissionDecision(input.plan, activation)
  return {
    policy: {
      record,
      digest: item.digest,
      artifact: { version: item.version, integrity: staged.artifactIntegrity ?? staged.digest },
      moduleGeneration: item.moduleGeneration,
    },
    activation,
  }
}
