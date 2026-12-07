/** Isolate event consumers so one listener cannot break the native connection. */
export function createNativeSessionListeners() {
  const listeners = new Set<(event: Record<string, unknown>) => void>()
  return {
    dispatch(event: Record<string, unknown>) {
      for (const listener of listeners) {
        try {
          listener(event)
        } catch {}
      }
    },
    subscribe(listener: (event: Record<string, unknown>) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    clear: () => listeners.clear(),
  }
}

/** Dispatch native session and continuation events within the authenticated peer scope. */
export function dispatchNativePeerEvent(
  value: Record<string, unknown>,
  authenticated: boolean,
  validMethod: (value: unknown) => value is string,
  listeners: ReturnType<typeof createNativeSessionListeners>,
  turns: { observe(method: string, params: unknown): void } | undefined,
  continuation: Set<(method: string, params: unknown) => void>,
): boolean {
  if (value.type === 'native-session-event' || value.type === 'native-session-request-event') {
    if (!authenticated) throw new Error('Control unavailable')
    listeners.dispatch(value)
    return true
  }
  if (value.type !== 'continuation-event') return false
  if (!authenticated || !validMethod(value.method)) throw new Error('Control unavailable')
  turns?.observe(value.method, value.params)
  for (const listener of continuation) {
    try {
      listener(value.method, value.params)
    } catch {}
  }
  return true
}
