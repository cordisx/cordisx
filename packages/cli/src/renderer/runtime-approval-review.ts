import type { RuntimeApprovalAction } from '../runtime-approval-proof.js'

type Answer = Extract<RuntimeApprovalAction, { kind: 'answer' }>
const panels = new WeakMap<object, { readonly root: HTMLElement; readonly signal: AbortSignal }>()
const buttons = new WeakMap<
  EventTarget,
  { readonly handle: object; readonly button: HTMLButtonElement; readonly action: Answer }
>()
const used = new WeakSet<Event>()

/** Only the Host-mounted approval panel retains this opaque read handle. */
export function registerRuntimeApprovalPanel(
  root: HTMLElement,
  signal: AbortSignal,
): { handle: object; close(): void } {
  const handle = Object.freeze({})
  panels.set(handle, { root, signal })
  return {
    handle,
    close: () => {
      panels.delete(handle)
    },
  }
}

export function registerRuntimeApprovalButton(handle: object, button: HTMLElement, action: Answer): () => void {
  const view = button.ownerDocument.defaultView
  if (!view || !(button instanceof view.HTMLButtonElement)) return () => {}
  const entry = { handle, button, action }
  buttons.set(button, entry)
  return () => {
    if (buttons.get(button) === entry) buttons.delete(button)
  }
}

export function runtimeApprovalPanelCurrent(handle: object): boolean {
  const entry = panels.get(handle)
  return entry !== undefined && entry.root.isConnected && !entry.signal.aborted
}

/** A decision must be the real click on the exact still-mounted Host control. */
export function consumeRuntimeApprovalClick(handle: object, event: Event | undefined, action: Answer): boolean {
  try {
    const panel = panels.get(handle)
    if (
      !panel || !runtimeApprovalPanelCurrent(handle) || !event || event.type !== 'click' || !event.isTrusted
      || used.has(event)
    ) {
      return false
    }
    for (const target of event.composedPath()) {
      const entry = buttons.get(target)
      if (!entry || entry.handle !== handle) continue
      const view = entry.button.ownerDocument.defaultView
      if (
        !view || !(event instanceof view.Event) || !entry.button.isConnected || entry.button.disabled
        || !panel.root.contains(entry.button) || JSON.stringify(entry.action) !== JSON.stringify(action)
      ) return false
      used.add(event)
      return true
    }
  } catch { /* Detached or unrecognized controls cannot authorize a decision. */ }
  return false
}
