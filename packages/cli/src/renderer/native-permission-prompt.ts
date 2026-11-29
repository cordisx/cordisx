import type { PermissionAuthorizationPromptV2 } from './platform.js'
import type { StandaloneDomReview } from './standalone-dom-review.js'
import type {
  CordisXPermissionAuthorizationDecisionV2,
  CordisXPermissionAuthorizationPlanV2,
} from '../permission-contracts.js'

type RuntimeDecision = (
  plan: CordisXPermissionAuthorizationPlanV2,
  decision: CordisXPermissionAuthorizationDecisionV2,
  artifact: { readonly version: string; readonly integrity: `sha256:${string}` } | undefined,
) => Promise<boolean | (() => void)>
type NativePrompt = PermissionAuthorizationPromptV2 & { bindRuntimeDecision(decision: RuntimeDecision): boolean }
const prompts = new WeakMap<object, NativePrompt>()

export function bindNativeRuntimePrompt(broker: object, prompt: NativePrompt): void {
  if (prompts.has(broker)) throw new Error('native-runtime-prompt-already-bound')
  prompts.set(broker, prompt)
}

export function nativeRuntimePrompt(broker: object): NativePrompt | undefined {
  return prompts.get(broker)
}

/** Keep ordinary native prompts available while routing Manager review through the owner proof. */
export function nativePermissionPrompt(
  ordinary: PermissionAuthorizationPromptV2,
  review: StandaloneDomReview,
): NativePrompt {
  let runtimeDecision: RuntimeDecision | undefined
  const pending = new WeakMap<CordisXPermissionAuthorizationDecisionV2, () => void>()
  const active = new Map<string, symbol>()
  let closed = false
  const requestKey = (planId: string, binding: CordisXPermissionAuthorizationPlanV2['binding']) =>
    JSON.stringify([planId, binding])
  return {
    bindRuntimeDecision: decision => {
      if (runtimeDecision) return false
      runtimeDecision = decision
      return true
    },
    request: async (plan, identity, context) => {
      if (closed || plan.identity.pluginId !== identity.id || plan.identity.source !== identity.source) return undefined
      const key = requestKey(plan.planId, plan.binding)
      if (active.has(key)) return undefined
      const request = Symbol()
      active.set(key, request)
      try {
        const decision = await ordinary.request(plan, identity, context)
        if (closed || active.get(key) !== request || !decision) return undefined
        if (plan.operation !== 'runtime' || context?.ownerReviewEligible === false) return decision
        if (
          context?.ownerPolicyEligible === false
          && decision.decisions.some(item => item.decision.endsWith('-persistent'))
        ) {
          return undefined
        }
        if (!runtimeDecision) return undefined
        const accepted = await runtimeDecision(plan, decision, context?.ownerReviewArtifact)
        if (closed || active.get(key) !== request) {
          if (typeof accepted === 'function') accepted()
          return undefined
        }
        if (!accepted) return undefined
        if (typeof accepted === 'function') pending.set(decision, accepted)
        return decision
      } finally {
        if (active.get(key) === request) active.delete(key)
      }
    },
    cancelV2: (planId, binding) => {
      active.delete(requestKey(planId, binding))
      ordinary.cancelV2?.(planId, binding)
    },
    releaseRuntimeDecision: decision => {
      pending.get(decision)?.()
      pending.delete(decision)
    },
    requestV3: (plan, identity) =>
      review.isReviewing()
        ? review.requestV3(plan, identity)
        : ordinary.requestV3?.(plan, identity) ?? Promise.resolve(undefined),
    cancelV3: (planId, binding) => {
      review.cancelV3(planId, binding)
      ordinary.cancelV3?.(planId, binding)
    },
    requestV4: (plan, identity) => ordinary.requestV4?.(plan, identity) ?? Promise.resolve(undefined),
    cancelV4: (planId, binding) => ordinary.cancelV4?.(planId, binding),
    requestVisualV5: (plan, identity) => ordinary.requestVisualV5?.(plan, identity) ?? Promise.resolve(undefined),
    cancelVisualV5: (planId, binding) => ordinary.cancelVisualV5?.(planId, binding),
    requestUsageV6: (plan, identity) => ordinary.requestUsageV6?.(plan, identity) ?? Promise.resolve(undefined),
    cancelUsageV6: (planId, binding) => ordinary.cancelUsageV6?.(planId, binding),
    isDomLeaseVisible: (identity, pointId, generation) => review.isDomLeaseVisible(identity, pointId, generation),
    dispose: () => {
      closed = true
      active.clear()
      runtimeDecision = undefined
      review.dispose()
      ordinary.dispose?.()
    },
  }
}
