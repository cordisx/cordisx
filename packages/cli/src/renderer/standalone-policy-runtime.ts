import type { StandaloneDomPolicyAdoption } from '../standalone-permission-contract.js'
import type { CordisXRuntimeMetadata } from './runtime-shared.js'
import { standaloneDomReview } from './standalone-dom-review.js'
import { BrowserPermissionOnceBinding } from './permission-once-binding.js'
import { nativeRuntimePrompt } from './native-permission-prompt.js'
import { standaloneRuntimePrompt } from './standalone-runtime-prompt.js'
import {
  isAgentCreatePolicy,
  isPermissionPolicyRecordV2,
  isPermissionPolicyRecordV4,
} from '../permission-persistence.js'
import { bindStandaloneRuntimePolicyReviewer } from './standalone-runtime-policy-review.js'
import { bindStandaloneLifecycleReview } from './standalone-lifecycle-review.js'
import { isAgentRuntimePermission } from './platform/platform-permission-types.js'
import type { CordisXPermissionPolicyRecordV4 } from '../permission-contracts.js'

type PolicyBroker = {
  replaceCertifiedWebSnapshot(snapshot: import('../certified-web-snapshot.js').CertifiedWebSnapshot): void
  clearCertifiedWebSnapshot(): void
  resetCertifiedWebSession?(): void
  bindCertifiedWebRefresh(refresh: () => Promise<boolean>): void
  bindOwnerAgentRuntimeOnce(
    review: (input: {
      readonly moduleGeneration: string
      readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
      readonly record: CordisXPermissionPolicyRecordV4
      readonly taskScope?: unknown
      readonly createScope?: { readonly kind: 'host-create'; readonly reservedSessionId: string }
      readonly persistentCreateFingerprint?: `sha256:${string}`
      readonly certifiedPolicy?: true
    }) => Promise<boolean>,
  ): boolean
  adoptStandaloneDomPolicies(
    input: StandaloneDomPolicyAdoption & { readonly signal?: AbortSignal; readonly onUnknown?: () => void },
  ): Promise<boolean>
  adoptOwnerRuntimePolicies(
    input: StandaloneDomPolicyAdoption & { readonly signal?: AbortSignal; readonly onUnknown?: () => void },
  ): Promise<boolean>
  adoptOwnerHostDomPolicy(
    input: StandaloneDomPolicyAdoption & { readonly signal?: AbortSignal; readonly onUnknown?: () => void },
  ): Promise<boolean>
  adoptOwnerScopedAgentRuntimePolicy(
    input: StandaloneDomPolicyAdoption & { readonly signal?: AbortSignal; readonly onUnknown?: () => void },
  ): Promise<boolean>
}

/** Keep the owner-issued adopter out of metadata retained by the runtime. */
export function prepareStandalonePolicyRuntime(metadata: CordisXRuntimeMetadata) {
  const { standalonePolicyAdopter, standalonePermissionSigner, standaloneCertifiedAdopter, ...safeMetadata } = metadata
  if (
    (standalonePolicyAdopter !== undefined || standalonePermissionSigner !== undefined
      || standaloneCertifiedAdopter !== undefined)
    && metadata.hostKind !== 'standalone' && metadata.nativeOwnerPermissionReview !== true
  ) {
    throw new Error('Standalone policy adoption is unavailable')
  }
  const once = standalonePermissionSigner
    ? BrowserPermissionOnceBinding.connect(metadata.permissionBridgeToken)
    : undefined
  let unbindLifecycle: (() => void) | undefined
  return {
    metadata: safeMetadata,
    sign: standalonePermissionSigner?.sign,
    signExecutionDefaults: standalonePermissionSigner?.signExecutionDefaults,
    signChannelTaskDefaults: standalonePermissionSigner?.signChannelTaskDefaults,
    signRuntimeApproval: standalonePermissionSigner?.signRuntimeApproval,
    dispose: () => {
      unbindLifecycle?.()
      once?.dispose()
      standalonePermissionSigner?.close()
    },
    register(broker: PolicyBroker, signal?: AbortSignal, onUnknown?: () => void): void {
      if (standaloneCertifiedAdopter) {
        standaloneCertifiedAdopter({
          replace: snapshot => broker.replaceCertifiedWebSnapshot(snapshot),
          clear: () => broker.clearCertifiedWebSnapshot(),
          resetSession: () => broker.resetCertifiedWebSession?.(),
          bindRefresh: refresh => broker.bindCertifiedWebRefresh(refresh),
        })
      }
      if (standalonePermissionSigner) {
        if (metadata.hostKind === 'standalone' && metadata.standaloneReviewSession) {
          unbindLifecycle = bindStandaloneLifecycleReview(
            document,
            standalonePermissionSigner,
            metadata.standaloneReviewSession,
            signal,
          )
        }
        bindStandaloneRuntimePolicyReviewer(
          broker,
          (context, record, observed) => standalonePermissionSigner.noteRuntimePolicy(context, record, observed),
        )
        const review = standaloneDomReview(broker)
        if (
          !review?.bindPersistentDecision(
            (context, plan, decision) => standalonePermissionSigner.noteConfirmed(context, plan, decision),
          )
          || !review.bindPersistentReset(
            (context, observed) => standalonePermissionSigner.noteReset(context, observed),
          )
          || !review.bindOnceDecision(async (context, plan, decision) =>
            once ? await once.authorize(standalonePermissionSigner, context, plan, decision) : false
          )
        ) throw new Error('Standalone permission review is unavailable')
        if (
          metadata.nativeOwnerPermissionReview === true
          && !nativeRuntimePrompt(broker)?.bindRuntimeDecision(async (plan, decision, artifact) => {
            const choice = decision.decisions[0]?.decision
            if (choice === 'allow-persistent' || choice === 'deny-persistent') {
              return artifact
                ? standalonePermissionSigner.noteRuntimeDecision(plan, decision, artifact) ?? false
                : false
            }
            return once ? await once.authorizeRuntime(standalonePermissionSigner, plan, decision) : false
          })
        ) throw new Error('Native runtime permission review is unavailable')
        if (
          metadata.nativeOwnerPermissionReview === true
          && !nativeRuntimePrompt(broker)?.bindHostDomDecision(async (plan, decision, artifact) => {
            const choice = decision.decisions[0]?.decision
            if (choice === 'allow-persistent' || choice === 'deny-persistent') {
              return standalonePermissionSigner.noteHostDomRuntimeDecision(plan, decision, artifact) ?? false
            }
            return once ? await once.authorizeHostDom(standalonePermissionSigner, artifact, plan, decision) : false
          })
        ) throw new Error('Native Host DOM permission review is unavailable')
        if (
          metadata.nativeOwnerPermissionReview === true
          && !broker.bindOwnerAgentRuntimeOnce(async (
            {
              moduleGeneration,
              artifact,
              record,
              taskScope,
              createScope,
              persistentCreateFingerprint,
              certifiedPolicy,
            },
          ) =>
            once
              ? await once.authorizeAgentRuntime(
                standalonePermissionSigner,
                moduleGeneration,
                artifact,
                record,
                taskScope,
                createScope,
                persistentCreateFingerprint,
                certifiedPolicy ? 'certified-policy' : undefined,
              )
              : false
          )
        ) throw new Error('Native Agent permission review is unavailable')
        if (
          metadata.hostKind === 'standalone'
          && !standaloneRuntimePrompt(broker)?.bindRuntimeDecision(async (plan, decision, artifact) => {
            const choice = decision.decisions[0]?.decision
            if (choice === 'allow-persistent' || choice === 'deny-persistent') {
              return await metadata.standaloneReviewSession?.() === true
                ? standalonePermissionSigner.noteRuntimeDecision(plan, decision, artifact) ?? false
                : false
            }
            return once ? await once.authorizeWebRuntime(standalonePermissionSigner, artifact, plan, decision) : false
          })
        ) throw new Error('Standalone runtime permission review is unavailable')
        if (
          metadata.hostKind === 'standalone'
          && !standaloneRuntimePrompt(broker)?.bindHostDomDecision(async (plan, decision, artifact) => {
            const choice = decision.decisions[0]?.decision
            if (choice === 'allow-persistent' || choice === 'deny-persistent') {
              return await metadata.standaloneReviewSession?.() === true
                ? standalonePermissionSigner.noteHostDomRuntimeDecision(plan, decision, artifact) ?? false
                : false
            }
            return once ? await once.authorizeHostDom(standalonePermissionSigner, artifact, plan, decision) : false
          })
        ) throw new Error('Standalone Host DOM permission review is unavailable')
      }
      standalonePolicyAdopter?.(async input => {
        if (signal?.aborted || !input || !Array.isArray(input.updates)) return false
        const transition = {
          ...input,
          ...(signal === undefined ? {} : { signal }),
          ...(onUnknown === undefined ? {} : { onUnknown }),
        }
        const adopted = input.updates.length === 1 && isAgentCreatePolicy(input.updates[0])
          ? await broker.adoptOwnerScopedAgentRuntimePolicy(transition)
          : input.updates.length > 0 && input.updates.every(isPermissionPolicyRecordV2)
          ? await broker.adoptOwnerRuntimePolicies(transition)
          : input.updates.length > 0 && input.updates.every(isPermissionPolicyRecordV4)
          ? input.updates.length === 1 && isAgentRuntimePermission(input.updates[0]!.key.capability)
            ? await broker.adoptOwnerScopedAgentRuntimePolicy(transition)
            : await broker.adoptOwnerHostDomPolicy(transition)
          : await broker.adoptStandaloneDomPolicies(transition)
        return adopted && !signal?.aborted
      })
    },
  }
}
