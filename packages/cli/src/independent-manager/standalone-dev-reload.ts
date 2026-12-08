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
  let events: EventSource | undefined
  let enabled = false
  let triggered = false
  const markBusy = () => void input.reportSafety?.(false).catch(() => undefined)
  const notifyState = () => {
    try {
      const EventConstructor = (input.window as unknown as { readonly Event?: typeof Event }).Event ?? Event
      input.window.dispatchEvent(new EventConstructor('cordisx:standalone-dev-reload-changed'))
    } catch { /* Non-DOM test windows may not construct Event. */ }
  }
  const hasDraft = () => {
    const document = input.window.document
    const active = document.activeElement
    if (active?.matches('input, textarea, [contenteditable="true"], [role="textbox"]')) return true
    return [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')].some(element => {
      if (element.tagName === 'TEXTAREA') return (element as HTMLTextAreaElement).value.trim() !== ''
      return (element.textContent ?? '').trim() !== ''
    })
  }
  const maybeReload = async () => {
    if (input.signal.aborted || triggered) return false
    const safe = input.canReload() && !hasDraft()
    await input.reportSafety?.(safe).catch(() => undefined)
    if (pending && safe && !input.signal.aborted && !triggered && input.canReload() && !hasDraft()) {
      triggered = true
      input.reload()
      return true
    }
    return false
  }
  const onIdleCandidate = () => {
    if (pending && !triggered) void maybeReload()
  }
  const acceptRevision = (value: unknown) => {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) return
    if (revision === undefined) {
      revision = value
      input.window.document.documentElement.dataset.cordisxStandaloneDevRevision = value
    } else if (revision !== value) {
      pending = value
    }
  }
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer)
    events?.close()
    events = undefined
    delete input.window.document.documentElement.dataset.cordisxStandaloneDevReload
    delete input.window.document.documentElement.dataset.cordisxStandaloneDevRevision
    notifyState()
    input.window.document.removeEventListener('beforeinput', markBusy)
    input.window.document.removeEventListener('focusin', markBusy)
    input.window.document.removeEventListener('focusout', onIdleCandidate)
    input.window.document.removeEventListener('input', onIdleCandidate)
  }
  input.signal.addEventListener('abort', stop, { once: true })
  const openEvents = () => {
    if (events || input.signal.aborted) return
    const Source = (input.window as unknown as { readonly EventSource?: typeof EventSource }).EventSource
    if (typeof Source !== 'function') return
    try {
      const source = new Source('/api/dev/events')
      events = source
      source.addEventListener('revision', event => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data as string) as { revision?: unknown }
          acceptRevision(parsed.revision)
          if (pending) void maybeReload()
        } catch { /* ignore malformed event payloads */ }
      })
    } catch { /* EventSource unavailable; polling remains active */ }
  }
  const poll = async () => {
    if (input.signal.aborted || triggered) return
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
          input.window.document.addEventListener('focusout', onIdleCandidate)
          input.window.document.addEventListener('input', onIdleCandidate)
          openEvents()
        }
        const value = await response.json() as { revision?: unknown }
        acceptRevision(value.revision)
      }
      if (await maybeReload()) return
    } catch { /* Keep the current page and retry when the local watcher recovers. */ }
    if (!input.signal.aborted && !triggered) timer = setTimeout(() => void poll(), 1_000)
  }
  void poll()
}
