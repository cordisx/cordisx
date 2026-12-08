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
import type { ChannelManagerActionResult } from '../../launcher/channel-manager-api.js'
import { continuationReviewPresenter } from './continuation-review-presenter.js'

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
  error: { code: 'adapter-unavailable' as const, message: 'The current Host continuation review is unavailable.' },
})

/** Scope one renderer receipt cache to the Host-verified plugin generation, never to plugin-supplied identity. */
export function ownerContinuation(input: {
  pluginId: string
  generation: string
  current: () => boolean
  signal: AbortSignal
  read: Read
  submit: (
    action: PlatformContinuationReviewAction,
    handle: object,
    click: Event,
  ) => Promise<ChannelManagerActionResult>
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
          ret = receipts.get(request.disclosureDigest),
          present = continuationReviewPresenter()
        const categories = ret?.disclosure.mode === 'linked' ? ret.disclosure.historyCategories : undefined
        if (
          !ret || !present || ret.disclosure.mode !== 'linked' || !sameRef(ret.disclosure.source, request.source)
          || request.target.providerId !== ret.disclosure.target.providerId
          || request.target.modelId !== ret.disclosure.target.modelId
          || request.settings?.reasoningEffort !== ret.disclosure.settings?.reasoningEffort
          || request.historyCategories.some(c => !categories?.includes(c))
        ) return unavailable()
        receipts.delete(request.disclosureDigest)
        const action = normalizePlatformContinuationReview({
          ...ret.owner,
          kind: 'start-session-continuation-v1',
          request,
        })
        let attempted = false
        const unknown = (): CordisXPlatformResult<CordisXPlatformContinuationResultV1> => ({
          ok: true as const,
          value: {
            contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
            state: 'unknown' as const,
            operationId: request.operationId,
          },
        })
        try {
          const result = await present({
            action,
            disclosure: ret.disclosure,
            signal: input.signal,
            submit: async (handle, click) => {
              if (attempted) return unknown()
              if (!input.current()) return unavailable()
              attempted = true
              const reply = await input.submit(action, handle, click)
              const r = reply.continuationResult
              if (!r || reply.status !== 'applied' || !input.current()) return unknown()
              return r.ok && (!validPlatformContinuationResult(r.value) || r.value.operationId !== request.operationId)
                ? unknown()
                : r
            },
          })
          if (!attempted) {
            return {
              ok: true as const,
              value: {
                contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
                state: 'rejected' as const,
                operationId: request.operationId,
                code: 'REVIEW_CANCELLED',
              },
            }
          }
          return result
        } catch {
          return attempted ? unknown() : unavailable()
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
