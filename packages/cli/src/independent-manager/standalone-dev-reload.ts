/** Local-only development refresh. A published revision is applied only when
 * the renderer has no pending writes, lifecycle transaction or visible draft. */
export function startStandaloneDevReload(input: {
  readonly window: Window
  readonly signal: AbortSignal
  readonly canReload: () => boolean
  readonly reportSafety?: (safe: boolean) => Promise<void>
  readonly reload: () => void
}): void {
  let revision: string | undefined
  let pending: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let enabled = false
  const markBusy = () => void input.reportSafety?.(false).catch(() => undefined)
  const notifyState = () => {
    try {
      const EventConstructor = (input.window as unknown as { readonly Event?: typeof Event }).Event ?? Event
      input.window.dispatchEvent(new EventConstructor('cordisx:standalone-dev-reload-changed'))
    } catch { /* Non-DOM test windows may not construct Event. */ }
  }
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer)
    delete input.window.document.documentElement.dataset.cordisxStandaloneDevReload
    notifyState()
    input.window.document.removeEventListener('beforeinput', markBusy)
    input.window.document.removeEventListener('focusin', markBusy)
  }
  input.signal.addEventListener('abort', stop, { once: true })
  const hasDraft = () => {
    const document = input.window.document
    const active = document.activeElement
    if (active?.matches('input, textarea, [contenteditable="true"], [role="textbox"]')) return true
    return [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')].some(element => {
      if (element.tagName === 'TEXTAREA') return (element as HTMLTextAreaElement).value.trim() !== ''
      return (element.textContent ?? '').trim() !== ''
    })
  }
  const poll = async () => {
    if (input.signal.aborted) return
    try {
      const response = await input.window.fetch('/api/dev/revision', {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: input.signal,
      })
      // An ordinary service has no development endpoint. Do not poll it.
      if (response.status === 404) {
        input.window.document.documentElement.dataset.cordisxStandaloneDevReload = 'false'
        notifyState()
        return
      }
      if (response.ok) {
        if (!enabled) {
          enabled = true
          input.window.document.documentElement.dataset.cordisxStandaloneDevReload = 'true'
          notifyState()
          input.window.document.addEventListener('beforeinput', markBusy)
          input.window.document.addEventListener('focusin', markBusy)
        }
        const value = await response.json() as { revision?: unknown }
        if (typeof value.revision === 'string' && /^[a-f0-9]{64}$/u.test(value.revision)) {
          if (revision === undefined) revision = value.revision
          else if (revision !== value.revision) pending = value.revision
        }
      }
      const safe = input.canReload() && !hasDraft()
      await input.reportSafety?.(safe)
      if (pending && safe && input.canReload() && !hasDraft()) {
        input.reload()
        return
      }
    } catch { /* Keep the current page and retry when the local watcher recovers. */ }
    if (!input.signal.aborted) timer = setTimeout(() => void poll(), 1_000)
  }
  void poll()
}
