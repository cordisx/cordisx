import { persistPermissionPoliciesIfUnchanged } from '../launcher/permission-rpc.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { ManagerOriginFence } from './manager-origin-fence.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import { ownerAdapterInstalledPermissionTarget } from './owner-adapter-permission-target.js'
import type { ServiceOwnerPermissionConsumers } from './service-owner-permission-consumers.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ReviewedRuntimePolicy } from './service-renderer-reviewed-runtime-policy.js'

/** Publish a native installation choice to the same owner policy and client fleet. */
export function createOwnerAdapterLifecyclePolicy(input: {
  readonly homeDir: string
  readonly configPath: string
  readonly profileId: string
  readonly generation: string
  readonly lifecycle: OwnerRendererLifecycle
  readonly loadPolicies: () => Promise<readonly CordisXPersistedPermissionPolicyRecord[]>
  readonly runtime: () => {
    readonly bootstrap: ServiceRendererBootstrap
    readonly consumers: ServiceOwnerPermissionConsumers
    readonly fence: (rendererId: string) => Promise<ManagerOriginFence>
  } | undefined
}) {
  return async (context: OwnerAdapterManagementContext, requestId: string, policy: ReviewedRuntimePolicy) => {
    const first = policy.records[0]
    const runtime = input.runtime()
    if (!runtime || !first || !context.live()) throw new Error('adapter-reviewed-model-policy-unavailable')
    const target = await ownerAdapterInstalledPermissionTarget({
      homeDir: input.homeDir,
      profileId: input.profileId,
      generation: input.generation,
      pluginId: first.key.identity.pluginId,
      context,
      lifecycle: input.lifecycle,
    })
    const matches = () =>
      target.isCurrent() && target.digest === policy.digest
      && target.moduleGeneration === policy.moduleGeneration && attachmentEqual(target.artifact, policy.artifact)
      && attachmentEqual(target.ownerIdentity, {
        id: first.key.identity.pluginId,
        source: first.key.identity.source,
      })
    if (!matches() || !attachmentEqual(target.resolve(policy.records), policy.records)) {
      throw new Error('adapter-reviewed-model-policy-unavailable')
    }
    const expected = await input.loadPolicies()
    const origin = await runtime.fence(context.rendererId)
    let consumers: ReturnType<ServiceOwnerPermissionConsumers['reserve']> | undefined
    try {
      consumers = runtime.consumers.reserve(origin, {
        identity: target.ownerIdentity,
        moduleGeneration: target.moduleGeneration,
        kind: target.kind,
        artifact: target.artifact,
        lifecycleReview: true,
        isCurrent: matches,
      })
      await consumers.prepare()
      const renderer = {
        profileId: input.profileId,
        ownerGeneration: input.generation,
        rendererId: context.rendererId,
        signal: context.signal,
        admitted: true,
      }
      const barrier = await runtime.bootstrap.permissionAccess.reserve(
        origin,
        renderer,
        requestId,
        expected,
        policy.records,
        consumers,
        target,
        true,
      )
      try {
        if (!matches() || !await barrier.isCurrent()) throw new Error('adapter-reviewed-model-policy-unavailable')
        const result = await barrier.run(async () =>
          await persistPermissionPoliciesIfUnchanged({
            configPath: input.configPath,
            profileId: input.profileId,
            expected,
            assertCurrent: async () => {
              if (!matches() || !await barrier.isCurrent()) throw new Error('adapter-reviewed-model-policy-unavailable')
            },
          }, policy.records)
        )
        if (!attachmentEqual(result.records, policy.records) || !await barrier.complete(result.policies)) {
          throw new Error('adapter-reviewed-model-policy-unavailable')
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
