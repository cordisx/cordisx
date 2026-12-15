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
const TRUSTED_TASK_EVENTS = new Set(['submit', 'click', 'keydown'])

/** A write requires a trusted interaction or submission inside the mounted Host form with the exact visible draft. */
export function consumeChannelTaskDefaultsSubmit(handle: object, event: Event | undefined, action: Save): boolean {
  try {
    const panel = panels.get(handle)
    if (
      !panel || !channelTaskDefaultsPanelCurrent(handle) || !event || !TRUSTED_TASK_EVENTS.has(event.type)
      || !event.isTrusted || used.has(event)
    ) {
      return false
    }
    const candidates = event.composedPath()
    if (event.target && !candidates.includes(event.target)) candidates.unshift(event.target)
    for (const target of candidates) {
      const entry = forms.get(target)
      if (!entry) continue
      const view = entry.form.ownerDocument.defaultView
      if (
        entry.handle !== handle || !view || !(event instanceof view.Event) || !entry.form.isConnected
        || !panel.root.contains(entry.form) || JSON.stringify(entry.read()) !== JSON.stringify(action)
      ) return false
      used.add(event)
      return true
    }
    return false
  } catch {
    return false
  }
}
