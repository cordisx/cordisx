type ReviewedDefaults = { readonly settings: unknown; readonly expectedRevision: number }
const buttons = new WeakMap<
  EventTarget,
  { readonly button: HTMLElement; readonly read: () => ReviewedDefaults | undefined }
>()
const forms = new WeakMap<
  EventTarget,
  { readonly form: HTMLFormElement; readonly read: () => ReviewedDefaults | undefined }
>()
const used = new WeakSet<Event>()
const TRUSTED_FORM_EVENTS = new Set(['click', 'keydown'])

/** Only the Host-rendered execution form can register a save control. */
export function registerExecutionDefaultsButton(
  button: HTMLElement,
  read: () => ReviewedDefaults | undefined,
): () => void {
  const view = button.ownerDocument.defaultView
  if (!view || !(button instanceof view.HTMLButtonElement)) return () => {}
  const entry = { button, read }
  buttons.set(button, entry)
  return () => {
    if (buttons.get(button) === entry) buttons.delete(button)
  }
}

/** Register the Host-rendered execution form for trusted direct auto-save interactions. */
export function registerExecutionDefaultsForm(
  form: HTMLFormElement,
  read: () => ReviewedDefaults | undefined,
): () => void {
  const view = form.ownerDocument.defaultView
  if (!view || !(form instanceof view.HTMLFormElement)) return () => {}
  const entry = { form, read }
  forms.set(form, entry)
  return () => {
    if (forms.get(form) === entry) forms.delete(form)
  }
}

/** Consume one actual trusted user interaction on a currently mounted Host execution form or save control. */
export function consumeExecutionDefaultsClick(event: Event | undefined, input: Record<string, unknown>): boolean {
  try {
    if (
      !event || !event.isTrusted || used.has(event)
      || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'settings')
      || !Object.hasOwn(input, 'expectedRevision')
    ) return false
    const path = event.composedPath()
    if (event.type === 'click') {
      for (const target of path) {
        const entry = buttons.get(target)
        if (!entry) continue
        const button = entry.button as HTMLButtonElement
        const view = button.ownerDocument.defaultView
        if (!view || !(event instanceof view.Event) || !button.isConnected || button.disabled) return false
        const reviewed = entry.read()
        if (
          !reviewed || input.expectedRevision !== reviewed.expectedRevision
          || JSON.stringify(input.settings) !== JSON.stringify(reviewed.settings)
        ) return false
        used.add(event)
        return true
      }
    }
    if (!TRUSTED_FORM_EVENTS.has(event.type)) return false
    for (const target of path) {
      const entry = forms.get(target)
      if (!entry) continue
      const view = entry.form.ownerDocument.defaultView
      if (!view || !(event instanceof view.Event) || !entry.form.isConnected) return false
      const reviewed = entry.read()
      if (
        !reviewed || input.expectedRevision !== reviewed.expectedRevision
        || JSON.stringify(input.settings) !== JSON.stringify(reviewed.settings)
      ) return false
      used.add(event)
      return true
    }
  } catch { /* Unrecognized or detached events never authorize a settings write. */ }
  return false
}
