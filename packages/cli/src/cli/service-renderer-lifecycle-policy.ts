import { persistPermissionPoliciesIfUnchanged } from '../launcher/permission-rpc.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { ServiceRendererLifecycle } from '../launcher/service-renderer-lifecycle.js'
import {
  fenceManagerOrigin,
  type ManagerOriginAdditionalFence,
  type ManagerOriginFence,
} from './manager-origin-fence.js'
import type { ManagerRendererChannelContext, ManagerRendererSessions } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererParticipants } from './service-renderer-participant.js'
import type { ServiceRendererPermissionConsumerFence } from './service-renderer-permission-handoff.js'
import type { ServiceRendererPermissionEvidence } from './service-renderer-permission-access.js'
import type { ReviewedRuntimePolicy } from './service-renderer-reviewed-runtime-policy.js'

/** Publish a verified installation choice only after the candidate became active. */
export function createServiceRendererLifecyclePolicy(input: {
  readonly profileId: string
  readonly configPath: string
  readonly bootstrap: ServiceRendererBootstrap
  readonly participants: ServiceRendererParticipants
  readonly lifecycle: ServiceRendererLifecycle
  readonly sessions: () => ManagerRendererSessions
  readonly reserveAdditionalPeers?: () => Promise<ManagerOriginAdditionalFence>
  readonly reserveOtherConsumers: (
    origin: ManagerOriginFence,
    evidence: ServiceRendererPermissionEvidence,
  ) => Promise<ServiceRendererPermissionConsumerFence>
}) {
  return async (context: ManagerRendererChannelContext, requestId: string, policy: ReviewedRuntimePolicy) => {
    const access = input.bootstrap.permissionAccess
    const expected = access.snapshot(context)
    const first = policy.records[0]
    if (!first) throw new Error('renderer-reviewed-model-policy-unavailable')
    const pluginId = first.key.identity.pluginId
    const origin = await fenceManagerOrigin({
      sessions: input.sessions(),
      participants: input.participants,
      lifecycle: input.lifecycle,
      allowAdditionalManagers: true,
      ...(input.reserveAdditionalPeers === undefined ? {} : { reserveAdditionalPeers: input.reserveAdditionalPeers }),
    })
    let consumers: ServiceRendererPermissionConsumerFence | undefined
    try {
      const evidence = access.evidence(context, pluginId)
      const matches = () =>
        access.isCurrentEvidence(evidence) && evidence.kind === 'installed'
        && evidence.digest === policy.digest && evidence.moduleGeneration === policy.moduleGeneration
        && attachmentEqual(evidence.artifact, policy.artifact)
        && attachmentEqual(evidence.ownerIdentity, { id: pluginId, source: first.key.identity.source })
      if (!matches()) throw new Error('renderer-reviewed-model-policy-unavailable')
      const projected = access.project(policy.records, context, pluginId)
      if (!attachmentEqual(access.resolve(projected, context), policy.records)) {
        throw new Error('renderer-reviewed-model-policy-unavailable')
      }
      consumers = await input.reserveOtherConsumers(origin, evidence)
      const barrier = await access.reserve(
        origin,
        context,
        requestId,
        expected,
        policy.records,
        consumers,
        undefined,
        true,
      )
      try {
        if (!matches() || !await barrier.isCurrent()) throw new Error('renderer-reviewed-model-policy-unavailable')
        const result = await barrier.run(async () =>
          await persistPermissionPoliciesIfUnchanged({
            configPath: input.configPath,
            profileId: input.profileId,
            expected,
            assertCurrent: async () => {
              if (!matches() || !await barrier.isCurrent()) {
                throw new Error('renderer-reviewed-model-policy-unavailable')
              }
            },
          }, policy.records)
        )
        if (!attachmentEqual(result.records, policy.records) || !await barrier.complete(result.policies)) {
          throw new Error('renderer-reviewed-model-policy-unavailable')
        }
      } catch (error) {
        await Promise.resolve(barrier.fence()).catch(() => undefined)
        throw error
      }
    } catch (error) {
      consumers?.fence()
      origin.fence()
      throw error
    }
  }
}
