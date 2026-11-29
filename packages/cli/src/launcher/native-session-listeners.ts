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
