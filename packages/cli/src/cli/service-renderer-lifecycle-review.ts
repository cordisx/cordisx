import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { PluginLifecycleCoordinator } from '../launcher/plugin-lifecycle.js'
import { LifecycleFailure } from '../launcher/plugin-lifecycle-model.js'
import { assertDeferredPermissionDecision, type DeferredPermissionDecision } from '../permission-deferral.js'
import type { PluginManagementService } from '../management/service.js'
import type { PluginManagementSnapshot } from '../management/contracts.js'
import type { ManagerPermissionProofAuthority } from './manager-permission-proof-authority.js'
import { type ManagerRendererChannelContext, rejectedUndispatchedRendererWrite } from './manager-renderer-sessions.js'
import type { PermissionDecisionJournal } from './permission-decision-journal.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import { beginLifecycleDecisionJournal } from './lifecycle-decision-journal.js'
import { issueReviewedActivationGrants } from './service-renderer-reviewed-activation-grants.js'
import { type ReviewedRuntimePolicy, reviewedRuntimePolicy } from './service-renderer-reviewed-runtime-policy.js'
import { serviceRendererReviewedInstallCapabilities } from '../service-renderer-capabilities.js'
import { runtimeGrantPolicyRevision } from './service-renderer-runtime-grants.js'
import type { ServicePluginOperations } from './service-plugin-operations.js'

/** Apply a trusted, session-bound Web review on the service lifecycle owner. */
export function createServiceRendererLifecycleReview(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly generation: string
  readonly coordinator: PluginLifecycleCoordinator
  readonly journal: PermissionDecisionJournal
  readonly proof: ManagerPermissionProofAuthority
  readonly bootstrap: ServiceRendererBootstrap
  readonly service: PluginManagementService
  readonly detachedOperations?: ServicePluginOperations
  readonly commitDetachedPolicy?: (requestId: string, policy: ReviewedRuntimePolicy) => Promise<void>
  readonly commitPolicy?: (
    context: ManagerRendererChannelContext,
    requestId: string,
    policy: ReviewedRuntimePolicy,
  ) => Promise<void>
}) {
  return async (
    operation: Extract<PluginManagementRpcOperation, { readonly kind: 'plugin-review-apply' }>,
    requestId: string,
    context: ManagerRendererChannelContext,
  ): Promise<unknown> => {
    const reject = () => rejectedUndispatchedRendererWrite(requestId, 'unavailable')
    const entry = input.bootstrap.managementEntry(context)
    const plans = entry?.restricted?.plans
    const review = plans?.peekReview(operation.reviewToken)
    if (!entry?.confirmed || !entry.snapshot || !plans || !review || !entry.current()) return reject()
    const snapshot = entry.snapshot
    const current = () => {
      const next = input.bootstrap.managementEntry(context)
      return !context.signal.aborted && !!next?.confirmed && next.current() && next.restricted?.plans === plans
        && attachmentEqual(next.snapshot, snapshot) && snapshot.active.revision === review.activationRevision
    }
    let decision: DeferredPermissionDecision
    let activation: DeferredPermissionDecision
    let policy: ReviewedRuntimePolicy | undefined
    let receipts: readonly { commit(): Promise<void> }[]
    let activationGrant: Awaited<ReturnType<typeof issueReviewedActivationGrants>>
    try {
      decision = operation.decision as DeferredPermissionDecision
      assertDeferredPermissionDecision(review.rendererPlan, decision)
      const management = await input.service.query()
      if (
        decision.origin !== 'explicit-user'
        || decision.decisions.some(item =>
          item.decision !== 'allow-once' && item.decision !== 'deny-once'
          && (item.decision !== 'allow-persistent' || (review.operationId
            ? !input.commitDetachedPolicy
            : !serviceRendererReviewedInstallCapabilities.has(item.capability) || !input.commitPolicy))
        )
        || management.revision !== review.managementRevision
        || management.activationRevision !== review.activationRevision
        || !await entry.unchanged() || !current()
        || !input.proof.authorizeLifecycle({
          context,
          requestId,
          reviewToken: operation.reviewToken,
          decision,
          proof: operation.proof,
        })
        || plans.takeReview(operation.reviewToken) !== review
      ) return reject()
      const ownerDecision: DeferredPermissionDecision = {
        ...decision,
        identity: review.ownerPlan.identity,
        binding: review.ownerPlan.binding,
      }
      assertDeferredPermissionDecision(review.ownerPlan, ownerDecision)
      decision = ownerDecision
      activation = decision
      if (decision.decisions.some(item => item.decision === 'allow-persistent')) {
        const prepared = await reviewedRuntimePolicy({
          homeDir: input.homeDir,
          coordinator: input.coordinator,
          plan: review.ownerPlan,
          decision,
          current,
          ...(review.operationId ? {} : { requireWebGraph: true as const }),
        })
        policy = prepared.policy
        activation = prepared.activation
      }
      receipts = await beginLifecycleDecisionJournal({
        homeDir: input.homeDir,
        coordinator: input.coordinator,
        journal: input.journal,
        plan: review.ownerPlan,
        decision,
        client: 'web',
        requestId,
        current,
      })
      if (!current() || !await entry.unchanged()) return reject()
      activationGrant = await issueReviewedActivationGrants({
        homeDir: input.homeDir,
        coordinator: input.coordinator,
        issuerRendererId: context.rendererId,
        target: 'web',
        grants: input.bootstrap.permissionAccess.runtimeOnceGrants,
        decision: activation,
        current,
      })
    } catch {
      activationGrant?.finish(false)
      return reject()
    }
    if (review.operationId) {
      if (!input.detachedOperations) {
        activationGrant?.finish(false)
        return reject()
      }
      try {
        const queued = await input.detachedOperations.resumeReview(review.operationId, async () => {
          try {
            const result = await input.coordinator.applyPermissionReviewV7({
              requestId,
              profileId: input.profileId,
              runtimeGeneration: input.generation,
              expectedRevision: review.activationRevision,
              decision: activation,
            })
            if (result.outcome === 'applied') {
              if (policy) await input.commitDetachedPolicy!(requestId, policy)
              activationGrant?.finish(true)
              for (const receipt of receipts) await receipt.commit()
              return 'applied'
            }
            activationGrant?.finish(false)
            return result.outcome === 'conflict' ? 'conflict' : 'rejected'
          } catch (error) {
            activationGrant?.finish(false)
            if (error instanceof LifecycleFailure && (error.outcome === 'rejected' || error.outcome === 'conflict')) {
              return error.outcome
            }
            throw error
          }
        })
        return { requestId, ok: true, value: queued }
      } catch {
        activationGrant?.finish(false)
        return reject()
      }
    }
    try {
      const result = await input.coordinator.applyPermissionReviewV7({
        requestId,
        profileId: input.profileId,
        runtimeGeneration: input.generation,
        expectedRevision: review.activationRevision,
        decision: activation,
      })
      if (result.outcome === 'applied') {
        if (policy) await input.commitPolicy!(context, requestId, policy)
        activationGrant?.finish(
          true,
          policy?.records,
          runtimeGrantPolicyRevision(
            input.bootstrap.permissionAccess.snapshot(context),
          ),
        )
        for (const receipt of receipts) await receipt.commit()
      } else activationGrant?.finish(false)
      const projection = await input.bootstrap.managementRequest(
        context,
        { kind: 'query' },
        async () => await input.service.query(),
      ) as PluginManagementSnapshot
      if (result.outcome === 'applied') {
        return {
          requestId,
          ok: true,
          value: { status: 'applied', request: review.intent, snapshot: projection, pendingActivation: false },
        }
      }
      return {
        requestId,
        ok: true,
        value: {
          status: 'rejected',
          request: review.intent,
          snapshot: projection,
          error: result.error ?? { code: 'operation-unavailable', message: 'The plugin operation was not applied.' },
        },
      }
    } catch (error) {
      activationGrant?.finish(false)
      if (error instanceof LifecycleFailure && (error.outcome === 'rejected' || error.outcome === 'conflict')) {
        return { requestId, ok: false, error: error.message }
      }
      // The owner fences an uncertain lifecycle result instead of retrying it.
      throw error
    }
  }
}
