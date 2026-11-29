import type {
  CordisXPermissionAuthorizationDecisionV2,
  CordisXPermissionAuthorizationPlanV2,
} from '../permission-contracts.js'
import type { PermissionAuthorizationPromptV2 } from './platform.js'
import type { StandaloneDomReview } from './standalone-dom-review.js'

type Artifact = { readonly version: string; readonly integrity: `sha256:${string}` }
type RuntimeDecision = (
  plan: CordisXPermissionAuthorizationPlanV2,
  decision: CordisXPermissionAuthorizationDecisionV2,
  artifact: Artifact,
) => Promise<boolean | (() => void)>
type StandalonePrompt = PermissionAuthorizationPromptV2 & { bindRuntimeDecision(decision: RuntimeDecision): boolean }
const prompts = new WeakMap<object, StandalonePrompt>()

export function bindStandaloneRuntimePrompt(broker: object, prompt: StandalonePrompt): void {
  if (prompts.has(broker)) throw new Error('standalone-runtime-prompt-already-bound')
  prompts.set(broker, prompt)
}

export function standaloneRuntimePrompt(broker: object): StandalonePrompt | undefined {
  return prompts.get(broker)
}

/** A Web runtime choice is usable only after the service confirms its current artifact and graph. */
export function standalonePermissionPrompt(
  ordinary: PermissionAuthorizationPromptV2,
  review: StandaloneDomReview,
  policyReady: () => boolean = () => false,
): StandalonePrompt {
  let runtimeDecision: RuntimeDecision | undefined
  let closed = false
  const pending = new WeakMap<CordisXPermissionAuthorizationDecisionV2, () => void>()
  const active = new Map<string, symbol>()
  const requestKey = (planId: string, binding: CordisXPermissionAuthorizationPlanV2['binding']) =>
    JSON.stringify([planId, binding])
  return {
    bindRuntimeDecision: decision => {
      if (closed || runtimeDecision) return false
      runtimeDecision = decision
      return true
    },
    request: async (plan, identity, context) => {
      if (
        closed || !runtimeDecision || context?.ownerReviewEligible !== true || !context.ownerReviewArtifact
        || plan.operation !== 'runtime' || plan.identity.pluginId !== identity.id
        || plan.identity.source !== identity.source
      ) return undefined
      const key = requestKey(plan.planId, plan.binding)
      if (active.has(key)) return undefined
      const request = Symbol()
      active.set(key, request)
      try {
        const policyEligible = policyReady() && context.ownerPolicyEligible !== false
        const decision = await ordinary.request(plan, identity, { ownerReviewEligible: policyEligible })
        if (closed || active.get(key) !== request || !decision) return undefined
        if (!policyEligible && decision.decisions.some(item => item.decision.endsWith('-persistent'))) return undefined
        const accepted = await runtimeDecision(plan, decision, context.ownerReviewArtifact)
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
    requestV3: (plan, identity) => review.isReviewing() ? review.requestV3(plan, identity) : Promise.resolve(undefined),
    cancelV3: (planId, binding) => review.cancelV3(planId, binding),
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
