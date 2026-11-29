import type { ChannelTaskDefaultsAction } from '../channel-task-defaults-proof.js'

type Save = Extract<ChannelTaskDefaultsAction, { kind: 'save' }>
const panels = new WeakMap<object, { readonly root: HTMLElement; readonly signal: AbortSignal }>()
const forms = new WeakMap<
  EventTarget,
  { readonly handle: object; readonly form: HTMLFormElement; readonly read: () => Save | undefined }
>()
const used = new WeakSet<Event>()

export function registerChannelTaskDefaultsPanel(root: HTMLElement, signal: AbortSignal) {
  const handle = Object.freeze({})
  panels.set(handle, { root, signal })
  return { handle, close: () => panels.delete(handle) }
}
export function channelTaskDefaultsPanelCurrent(handle: object): boolean {
  const panel = panels.get(handle)
  return panel !== undefined && panel.root.isConnected && !panel.signal.aborted
}
export function registerChannelTaskDefaultsForm(handle: object, form: HTMLFormElement, read: () => Save | undefined) {
  const entry = { handle, form, read }
  forms.set(form, entry)
  return () => {
    if (forms.get(form) === entry) forms.delete(form)
  }
}
/** A write requires the trusted submission of the mounted Host form with the exact visible draft. */
export function consumeChannelTaskDefaultsSubmit(handle: object, event: Event | undefined, action: Save): boolean {
  try {
    const panel = panels.get(handle)
    if (
      !panel || !channelTaskDefaultsPanelCurrent(handle) || !event || event.type !== 'submit' || !event.isTrusted
      || used.has(event)
    ) {
      return false
    }
    const entry = event.target && forms.get(event.target)
    const view = entry?.form.ownerDocument.defaultView
    if (
      !entry || entry.handle !== handle || !view || !(event instanceof view.Event) || !entry.form.isConnected
      || !panel.root.contains(entry.form) || JSON.stringify(entry.read()) !== JSON.stringify(action)
    ) return false
    used.add(event)
    return true
  } catch {
    return false
  }
}
