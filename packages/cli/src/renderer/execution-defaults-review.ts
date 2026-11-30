type ReviewedDefaults = { readonly settings: unknown; readonly expectedRevision: number }
const buttons = new WeakMap<
  EventTarget,
  { readonly button: HTMLElement; readonly read: () => ReviewedDefaults | undefined }
>()
const used = new WeakSet<Event>()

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

/** Consume one actual click on a currently mounted Host save control. */
export function consumeExecutionDefaultsClick(event: Event | undefined, input: Record<string, unknown>): boolean {
  try {
    if (
      !event || event.type !== 'click' || !event.isTrusted || used.has(event)
      || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'settings')
      || !Object.hasOwn(input, 'expectedRevision')
    ) return false
    for (const target of event.composedPath()) {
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
  } catch { /* Unrecognized or detached events never authorize a settings write. */ }
  return false
}
