import type { CordisXPlatformSessionRef } from '../platform-contracts.js'
import { normalizeSessionExecutionReview } from '../session-execution-review.js'

export interface SessionExecutionDialogRequest {
  readonly session: CordisXPlatformSessionRef
  readonly observationId: string
  readonly trigger: HTMLElement
}
const outlets = new WeakMap<Document, (request: SessionExecutionDialogRequest) => void>()

/** Only the Host's controlled Manager shell installs an outlet. Teardown cannot close a newer generation. */
export function registerSessionExecutionReviewOutlet(
  document: Document,
  open: (request: SessionExecutionDialogRequest) => void,
) {
  outlets.set(document, open)
  return () => {
    if (outlets.get(document) === open) outlets.delete(document)
  }
}

/** The public trigger can request this dialog; it supplies neither controls nor content for its review. */
export function requestSessionExecutionReview(
  trigger: HTMLElement,
  session: CordisXPlatformSessionRef,
  observationId: string,
): boolean {
  const open = outlets.get(trigger.ownerDocument)
  if (!open || !trigger.isConnected) return false
  try {
    const checked = normalizeSessionExecutionReview({ kind: 'get-session-execution-v1', session, observationId })
    open({ session: checked.session, observationId: checked.observationId, trigger })
    return true
  } catch {
    return false
  }
}
