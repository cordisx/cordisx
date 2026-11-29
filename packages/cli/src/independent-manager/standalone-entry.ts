import { startStandaloneManager } from './standalone-client.js'
import { createStandaloneStartup } from './standalone-startup.js'
import type { StandaloneStartupFailure } from '../renderer/manager/standalone-startup-contract.js'

// Show Host chrome immediately; the owner still controls every business operation.
let startup = createStandaloneStartup(document)
let stopped = false
let retryCount = 0
let recovering = false
window.addEventListener('pagehide', () => stopped = true, { once: true })
const showUnavailable = (reason?: StandaloneStartupFailure) => {
  delete document.documentElement.dataset.cordisxManagerReady
  if (startup.disposed) startup = createStandaloneStartup(document)
  startup.unavailable(reason)
}

function start(): void {
  let failed = false
  let manager!: ReturnType<typeof startStandaloneManager>
  const unavailable = (
    reason?:
      | StandaloneStartupFailure
      | 'open-refused'
      | 'open-interrupted'
      | 'bootstrap-interrupted'
      | 'resume-interrupted'
      | 'owner-quiesced',
  ) => {
    failed = true
    const resume = reason === 'owner-quiesced' || reason === 'refresh'
    if (resume) {
      recovering = true
      retryCount = 0
      delete document.documentElement.dataset.cordisxManagerReady
    }
    // A restored tab can begin while the service is still restarting.
    if (reason === 'resume-interrupted') recovering = true
    const retryable = reason === 'open-refused' || reason === 'open-interrupted'
      || reason === 'bootstrap-interrupted' || reason === 'resume-interrupted'
    if (
      !stopped && (resume || retryable && (recovering || retryCount < 1) && !startup.disposed)
    ) {
      if (!resume) retryCount = Math.min(retryCount + 1, 6)
      // The client starts its confirmed-retirement close after this callback.
      queueMicrotask(() => {
        if (stopped) return
        void manager.close().then(() => {
          if (stopped) return
          if (startup.disposed) startup = createStandaloneStartup(document)
          const delay = recovering ? retryCount <= 5 ? 500 : 5_000 : 0
          setTimeout(() => {
            if (!stopped) start()
          }, delay)
        })
      })
      return
    }
    showUnavailable(
      retryable || resume
        ? 'refresh'
        : reason,
    )
  }
  manager = startStandaloneManager({ window, onUnavailable: unavailable })
  void manager.ready.then(ready => {
    if (!ready || failed || stopped) return
    try {
      if (startup.connected()) {
        recovering = false
        retryCount = 0
        document.documentElement.dataset.cordisxManagerReady = 'true'
        return
      }
    } catch { /* A failed handoff must not expose a partially admitted Manager. */ }
    showUnavailable()
    void manager.close()
  })
}

if (location.pathname !== '/' || (location.search !== '' && location.search !== '?host=1')) {
  showUnavailable()
} else {
  start()
}
