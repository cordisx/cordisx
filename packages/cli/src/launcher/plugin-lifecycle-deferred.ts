import type { CordisXPermissionPolicyRecordV1 } from '../platform-contracts.js'
import { certifiedPolicyPlanV8 } from '../certified-policy-v8.js'
import type {
  CordisXCertifiedPermissionProjectionV1,
  CordisXPermissionPolicyRecordV2,
  CordisXPermissionPolicyRecordV4,
} from '../permission-contracts.js'
import {
  type DeferredPermissionPlan,
  deferValidatedPermissionPlan,
  deferValidatedV1PermissionPlan,
  deferValidatedV2PermissionPlan,
} from '../permission-deferral.js'
import {
  authorizationPlan,
  authorizationPlanV2,
  authorizationPlanV4,
  type HostPermissionLifecycleReviewV4Request,
  permissionReviewOperationId,
} from './plugin-lifecycle-model.js'
import type { PluginLifecycleCoordinator } from './plugin-lifecycle.js'
import type { StagedPluginPackage } from './plugin-package.js'

/** Apply Host-owned exact certification to a freshly rebuilt lifecycle plan. */
export function certifiedLifecycleProjection(
  staged: StagedPluginPackage,
  plan: DeferredPermissionPlan,
  certification?: CordisXCertifiedPermissionProjectionV1,
): DeferredPermissionPlan {
  if (certification === undefined || staged.artifactIntegrity === undefined) return plan
  const candidate = certifiedPolicyPlanV8(plan, certification, {
    version: staged.manifest.version,
    integrity: staged.artifactIntegrity,
  }, new Date())
  if (!candidate.declarations.some(item => item.authorizationMode === 'certified-policy')) return plan
  const operationId = permissionReviewOperationId(candidate)
  return Object.freeze({
    ...candidate,
    planId: operationId,
    binding: Object.freeze({
      ...candidate.binding,
      operationId,
    }),
  })
}

/** Project the complete, normalized lifecycle plan; callers must fence it to the candidate again on apply. */
export function lifecycleDeferredPermissionPlan(
  staged: StagedPluginPackage,
  operation: 'install' | 'update' | 'enable',
  profileId: string,
  generation: string,
  moduleGeneration: string,
  requestId: string,
  policiesV2: readonly CordisXPermissionPolicyRecordV2[],
  policiesV4: readonly CordisXPermissionPolicyRecordV4[],
  certification?: CordisXCertifiedPermissionProjectionV1,
  policiesV1: readonly CordisXPermissionPolicyRecordV1[] = [],
): DeferredPermissionPlan {
  const project = (plan: DeferredPermissionPlan) => certifiedLifecycleProjection(staged, plan, certification)
  if (staged.manifest.runtimeManifest.schemaVersion === 1) {
    const legacy = authorizationPlan(staged, operation, profileId, generation, policiesV1)
    const binding = {
      operationId: legacy.planId,
      runtimeGeneration: generation,
      moduleGeneration,
      requestId,
    }
    const projected = deferValidatedV1PermissionPlan(legacy, binding)
    return project(deferValidatedV1PermissionPlan(legacy, {
      ...binding,
      operationId: permissionReviewOperationId(projected),
    }))
  }
  if (staged.manifest.runtimeManifest.schemaVersion === 4) {
    return project(deferValidatedV2PermissionPlan(authorizationPlanV2(
      staged,
      operation,
      profileId,
      generation,
      moduleGeneration,
      requestId,
      policiesV2,
    )))
  }
  return project(deferValidatedPermissionPlan(authorizationPlanV4(
    staged,
    operation,
    profileId,
    generation,
    moduleGeneration,
    requestId,
    policiesV2,
    policiesV4,
    certification,
  )))
}

/** Resolve a staged candidate through the existing lifecycle revision and generation fences. */
export async function deferredLifecycleReview(
  coordinator: Pick<PluginLifecycleCoordinator, 'permissionReviewPlanV7'>,
  request: HostPermissionLifecycleReviewV4Request,
): Promise<DeferredPermissionPlan | undefined> {
  return await coordinator.permissionReviewPlanV7(request)
}
