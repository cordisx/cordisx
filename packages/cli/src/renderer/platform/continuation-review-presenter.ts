import type { PlatformContinuationReviewAction } from '../../platform-continuation-review.js'
import type {
  CordisXPlatformContinuationDisclosureV1,
  CordisXPlatformContinuationResultV1,
} from '../../platform-continuation.js'
import type { CordisXPlatformResult } from '../../platform-contracts.js'

export interface ContinuationReview {
  readonly action: PlatformContinuationReviewAction
  readonly disclosure: CordisXPlatformContinuationDisclosureV1
  readonly signal: AbortSignal
  submit(handle: object, click: Event): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
}
type Presenter = (review: ContinuationReview) => Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
let presenter: Presenter | undefined

/** Installed and disposed by the Host-owned review surface. Never exported by the SDK. */
export function registerContinuationReviewPresenter(value: Presenter) {
  if (presenter) throw Error('CONTINUATION_REVIEW_ALREADY_REGISTERED')
  presenter = value
  return () => {
    if (presenter === value) presenter = undefined
  }
}
export const continuationReviewPresenter = () => presenter
