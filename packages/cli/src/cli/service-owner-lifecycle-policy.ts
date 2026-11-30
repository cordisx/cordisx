import { persistPermissionPoliciesIfUnchanged } from '../launcher/permission-rpc.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import type { ManagerOriginFence } from './manager-origin-fence.js'
import { ownerAdapterInstalledPermissionTarget } from './owner-adapter-permission-target.js'
import type { ServiceOwnerPermissionConsumers } from './service-owner-permission-consumers.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ReviewedRuntimePolicy } from './service-renderer-reviewed-runtime-policy.js'

/** Commit an already authenticated Web review after its lifecycle transaction. */
export function createServiceOwnerLifecyclePolicy(input: {
  readonly homeDir: string
  readonly configPath: string
  readonly profileId: string
  readonly generation: string
  readonly signal: AbortSignal
  readonly ownerCurrent: () => boolean
  readonly lifecycle: OwnerRendererLifecycle
  readonly bootstrap: ServiceRendererBootstrap
  readonly consumers: ServiceOwnerPermissionConsumers
  readonly loadPolicies: () => Promise<readonly CordisXPersistedPermissionPolicyRecord[]>
  readonly fence: () => Promise<ManagerOriginFence>
}) {
  return async (requestId: string, policy: ReviewedRuntimePolicy): Promise<void> => {
    const first = policy.records[0]
    if (!first || !input.ownerCurrent() || input.signal.aborted) throw new Error('owner-reviewed-policy-unavailable')
    const releasePolicy = await input.bootstrap.permissionAccess.acquireAdapterPermissionFence()
    const origin = await input.fence().catch(async error => {
      await releasePolicy()
      throw error
    })
    let consumers: ReturnType<ServiceOwnerPermissionConsumers['reserve']> | undefined
    try {
      const ownerLive = () => !input.signal.aborted && input.ownerCurrent()
      const context = {
        rendererId: origin.rendererId,
        signal: input.signal,
        secret: '',
        live: ownerLive,
        current: () => ownerLive(),
      }
      const target = await ownerAdapterInstalledPermissionTarget({
        homeDir: input.homeDir,
        profileId: input.profileId,
        generation: input.generation,
        pluginId: first.key.identity.pluginId,
        context,
        lifecycle: input.lifecycle,
      })
      const targetMatches = () =>
        ownerLive() && target.isCurrent() && target.digest === policy.digest
        && target.moduleGeneration === policy.moduleGeneration && attachmentEqual(target.artifact, policy.artifact)
        && attachmentEqual(target.ownerIdentity, { id: first.key.identity.pluginId, source: first.key.identity.source })
      const matches = () => origin.isCurrent() && targetMatches()
      if (!matches() || !attachmentEqual(target.resolve(policy.records), policy.records)) {
        throw new Error('owner-reviewed-policy-unavailable')
      }
      const expected = await input.loadPolicies()
      consumers = input.consumers.reserve(origin, {
        identity: target.ownerIdentity,
        moduleGeneration: target.moduleGeneration,
        kind: target.kind,
        artifact: target.artifact,
        lifecycleReview: true,
        isCurrent: targetMatches,
      })
      await consumers.prepare()
      const barrier = await input.bootstrap.permissionAccess.reserve(
        origin,
        {
          rendererId: origin.rendererId,
          profileId: input.profileId,
          ownerGeneration: input.generation,
          signal: input.signal,
          admitted: true,
        },
        requestId,
        expected,
        policy.records,
        consumers,
        target,
        true,
      )
      try {
        if (!matches() || !await barrier.isCurrent()) throw new Error('owner-reviewed-policy-unavailable')
        const result = await barrier.run(async () =>
          await persistPermissionPoliciesIfUnchanged({
            configPath: input.configPath,
            profileId: input.profileId,
            expected,
            assertCurrent: async () => {
              if (!matches() || !await barrier.isCurrent()) throw new Error('owner-reviewed-policy-unavailable')
            },
          }, policy.records)
        )
        if (!attachmentEqual(result.records, policy.records) || !await barrier.complete(result.policies)) {
          throw new Error('owner-reviewed-policy-unavailable')
        }
      } catch (error) {
        await Promise.resolve(barrier.fence()).catch(() => undefined)
        throw error
      }
    } catch (error) {
      consumers?.fence()
      origin.fence()
      throw error
    } finally {
      await releasePolicy()
    }
  }
}
