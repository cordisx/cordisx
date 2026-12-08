import type { CordisXPlatformSessionRef } from '../platform-contracts.js'
import type { ChannelManagerActionResult } from '../launcher/channel-manager-api.js'
import { normalizeSessionExecutionReview, type SessionExecutionReviewAction } from '../session-execution-review.js'
import { registerRuntimeApprovalButton, registerSessionReviewPanel } from './runtime-approval-review.js'

export interface SessionExecutionDialogRequest {
  readonly session: CordisXPlatformSessionRef
  readonly observationId: string
  readonly trigger: HTMLElement
  readonly onApplied?: () => void | Promise<void>
}
type RecoveryAction = Extract<SessionExecutionReviewAction, { readonly kind: 'recover-session-execution-v1' }>
type RecoveryRunner = (action: RecoveryAction, handle: object, event: Event) => Promise<ChannelManagerActionResult>
type ObservationSync = (trigger: HTMLElement, session: CordisXPlatformSessionRef, observationId: string) => void
type Outlet = {
  readonly open: (request: SessionExecutionDialogRequest) => void
  readonly recover?: RecoveryRunner
  readonly syncObservation?: ObservationSync
}
const outlets = new WeakMap<Document, Outlet>()

/** Only the Host's controlled Manager shell installs an outlet. Teardown cannot close a newer generation. */
export function registerSessionExecutionReviewOutlet(
  document: Document,
  open: (request: SessionExecutionDialogRequest) => void,
  recover?: RecoveryRunner,
  syncObservation?: ObservationSync,
) {
  const outlet: Outlet = {
    open,
    ...(recover ? { recover } : {}),
    ...(syncObservation ? { syncObservation } : {}),
  }
  outlets.set(document, outlet)
  return () => {
    if (outlets.get(document) === outlet) outlets.delete(document)
  }
}

/** The public trigger can request this dialog; it supplies neither controls nor content for its review. */
export function requestSessionExecutionReview(
  trigger: HTMLElement,
  session: CordisXPlatformSessionRef,
  observationId: string,
  onApplied?: () => void | Promise<void>,
): boolean {
  const outlet = outlets.get(trigger.ownerDocument)
  if (!outlet || !trigger.isConnected) return false
  try {
    const checked = normalizeSessionExecutionReview({ kind: 'get-session-execution-v1', session, observationId })
    if (checked.kind !== 'get-session-execution-v1') return false
    outlet.open({
      session: checked.session,
      observationId: checked.observationId,
      trigger,
      ...(onApplied ? { onApplied } : {}),
    })
    return true
  } catch {
    return false
  }
}

/** Notify an open review menu that the trigger read back a newer observation for the same session. */
export function syncSessionExecutionObservation(
  trigger: HTMLElement,
  session: CordisXPlatformSessionRef,
  observationId: string,
): void {
  const outlet = outlets.get(trigger.ownerDocument)
  if (!outlet?.syncObservation || !trigger.isConnected) return
  try {
    const checked = normalizeSessionExecutionReview({ kind: 'get-session-execution-v1', session, observationId })
    if (checked.kind !== 'get-session-execution-v1') return
    outlet.syncObservation(trigger, checked.session, checked.observationId)
  } catch { /* ignore malformed observation ids */ }
}

/** Bind one Host-owned recovery button to one exact session and its real user click. */
export function bindSessionExecutionRecovery(
  button: HTMLButtonElement,
  session: CordisXPlatformSessionRef,
): { run(event: Event): Promise<ChannelManagerActionResult>; close(): void } | undefined {
  if (!button.isConnected || !outlets.get(button.ownerDocument)?.recover) return undefined
  let checked: SessionExecutionReviewAction
  try {
    checked = normalizeSessionExecutionReview({ kind: 'recover-session-execution-v1', session })
  } catch {
    return undefined
  }
  if (checked.kind !== 'recover-session-execution-v1') return undefined
  const action = checked
  const controller = new AbortController()
  const panel = registerSessionReviewPanel(
    button,
    controller.signal,
    candidate =>
      candidate.kind === action.kind && candidate.session.providerId === action.session.providerId
      && candidate.session.remoteSessionId === action.session.remoteSessionId,
  )
  const unbind = registerRuntimeApprovalButton(panel.handle, button, action)
  return {
    async run(event) {
      const outlet = outlets.get(button.ownerDocument)
      if (controller.signal.aborted || !button.isConnected || !outlet?.recover) {
        throw new Error('SESSION_EXECUTION_RECOVERY_UNAVAILABLE')
      }
      return await outlet.recover(action, panel.handle, event)
    },
    close() {
      controller.abort()
      unbind()
      panel.close()
    },
  }
}
