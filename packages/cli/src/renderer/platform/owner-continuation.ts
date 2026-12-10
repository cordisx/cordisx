import type {
  CordisXPlatformContinuationDisclosureV1,
  CordisXPlatformContinuationResultV1,
  CordisXPlatformConversationContinuationV1,
} from '../../platform-continuation.js'
import {
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
  validPlatformContinuationDisclosure,
  validPlatformContinuationPreviewRequest,
  validPlatformContinuationReconcileInput,
  validPlatformContinuationRequest,
  validPlatformContinuationResult,
} from '../../platform-continuation.js'
import type { CordisXPlatformResult } from '../../platform-contracts.js'
import {
  normalizePlatformContinuationReview,
  type PlatformContinuationReviewAction,
} from '../../platform-continuation-review.js'

type Owner = Omit<PlatformContinuationReviewAction, 'request' | 'kind'>
type Preview = { owner: Owner; disclosure: CordisXPlatformContinuationDisclosureV1 }
type Read = <T>(
  operation: 'continuation-preview' | 'continuation-reconcile',
  input: unknown,
) => Promise<CordisXPlatformResult<T>>

const sameRef = (
  a: { providerId: string; remoteSessionId: string },
  b: { providerId: string; remoteSessionId: string },
) => a.providerId === b.providerId && a.remoteSessionId === b.remoteSessionId
const unavailable = () => ({
  ok: false as const,
  error: { code: 'adapter-unavailable' as const, message: 'The current Host continuation is unavailable.' },
})

/** Scope one renderer receipt cache to the Host-verified plugin generation, never to plugin-supplied identity. */
export function ownerContinuation(input: {
  pluginId: string
  generation: string
  current: () => boolean
  signal: AbortSignal
  read: Read
  start: (
    action: PlatformContinuationReviewAction,
  ) => Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
}): CordisXPlatformConversationContinuationV1 {
  const receipts = new Map<string, Preview>()
  input.signal.addEventListener('abort', () => receipts.clear(), { once: true })
  return Object.freeze(
    {
      async preview(value) {
        if (
          !input.current() || !validPlatformContinuationPreviewRequest(value) || value.mode !== 'linked'
        ) return unavailable()
        const ret = await input.read<Preview>('continuation-preview', value)
        if (!ret.ok) return ret
        const p = ret.value, d = p?.disclosure
        if (
          !input.current() || !validPlatformContinuationDisclosure(d) || d.mode !== 'linked'
          || !sameRef(d.source, value.source) || d.target.modelId !== value.target.modelId
          || d.target.providerId !== value.target.providerId
          || d.settings?.reasoningEffort !== value.settings?.reasoningEffort
          || p.owner?.moduleGeneration !== input.generation || p.owner.pluginId !== input.pluginId
        ) return unavailable()
        if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!)
        receipts.set(d.disclosureDigest, structuredClone(p))
        return { ok: true as const, value: structuredClone(d) }
      },
      async start(value) {
        if (!validPlatformContinuationRequest(value) || value.mode !== 'linked' || !input.current()) {
          return unavailable()
        }
        const request = structuredClone(value),
          ret = receipts.get(request.disclosureDigest)
        const categories = ret?.disclosure.mode === 'linked' ? ret.disclosure.historyCategories : undefined
        if (
          !ret || ret.disclosure.mode !== 'linked' || !sameRef(ret.disclosure.source, request.source)
          || request.target.providerId !== ret.disclosure.target.providerId
          || request.target.modelId !== ret.disclosure.target.modelId
          || request.settings?.reasoningEffort !== ret.disclosure.settings?.reasoningEffort
          || request.historyCategories.some(c => !categories?.includes(c))
        ) return unavailable()
        receipts.delete(request.disclosureDigest)
        let action: PlatformContinuationReviewAction
        try {
          action = normalizePlatformContinuationReview({
            ...ret.owner,
            kind: 'start-session-continuation-v1',
            request,
          })
        } catch {
          return unavailable()
        }
        if (!input.current()) return unavailable()
        const unknown = (): CordisXPlatformResult<CordisXPlatformContinuationResultV1> => ({
          ok: true as const,
          value: {
            contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
            state: 'unknown' as const,
            operationId: request.operationId,
          },
        })
        try {
          const r = await input.start(action)
          if (!r || !input.current()) return unknown()
          if (!r.ok) return r.error.code === 'adapter-failure' ? unknown() : r
          return !validPlatformContinuationResult(r.value) || r.value.operationId !== request.operationId
            ? unknown()
            : r
        } catch {
          return unknown()
        }
      },
      async reconcile(value) {
        if (!input.current() || !validPlatformContinuationReconcileInput(value)) return unavailable()
        const ret = await input.read<CordisXPlatformContinuationResultV1>('continuation-reconcile', value)
        return !ret.ok
          ? ret
          : input.current() && validPlatformContinuationResult(ret.value) && ret.value.operationId === value.operationId
          ? ret
          : unavailable()
      },
    } satisfies CordisXPlatformConversationContinuationV1,
  )
}
