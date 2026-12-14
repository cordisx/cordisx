import { prepareManagerDocumentWorker, registerManagerServiceWorker } from './manager-document-worker.js'
import { isManagerDocumentAddress } from './manager-document-address.js'
import { startStandaloneManager } from './standalone-client.js'
import { publishSessionPrincipal, readEmbeddedSessionPrincipal } from './standalone-session-principal.js'
import { createStandaloneStartup } from './standalone-startup.js'
import { applyManagerThemePreference, readManagerUiPreferences } from '../renderer/manager/model/ui-preferences.js'
import { createStandaloneReconnectBanner } from './standalone-reconnect-banner.js'
import type { TerminalDisconnectReason } from './reconnect-classifier.js'
import type { StandaloneStartupFailure } from '../renderer/manager/standalone-startup-contract.js'

const openedOnManagerPath = location.pathname.startsWith('/manager/')

// Migrate locators issued by the earlier preview before React selects its first page.
const legacy = location.pathname === '/' && !location.search && location.hash.startsWith('#/manager/')
  ? location.hash.slice(1)
  : undefined
if (legacy && isManagerDocumentAddress(legacy)) history.replaceState(null, '', legacy)

// Publish any server-embedded session principal (e.g. anonymous guest share)
// and apply saved UI theme preference synchronously BEFORE rendering the
// startup shell so guests never flash owner Settings chrome or wrong theme.
const embeddedPrincipal = readEmbeddedSessionPrincipal(window)
if (embeddedPrincipal !== undefined) publishSessionPrincipal(window, embeddedPrincipal)
try {
  applyManagerThemePreference(document, readManagerUiPreferences(window.localStorage).theme)
} catch { /* localStorage may be restricted; system color-scheme fallback remains active. */ }

// Show Host chrome immediately; the owner still controls every business operation.
let startup = createStandaloneStartup(document)
let stopped = false
let retryCount = 0
const recoveryKey = 'cordisx-manager-auto-reconnect'
const rememberRecovery = (value: boolean) => {
  try {
    if (value) window.sessionStorage.setItem(recoveryKey, '1')
    else window.sessionStorage.removeItem(recoveryKey)
  } catch { /* Recovery can still make its initial attempt without session storage. */ }
}
let recovering = (() => {
  try {
    return window.sessionStorage.getItem(recoveryKey) === '1'
  } catch {
    return false
  }
})()
let activeManager: ReturnType<typeof startStandaloneManager> | undefined
const reconnectBanner = createStandaloneReconnectBanner(document, {
  onRetryNow: () => activeManager?.retryNow?.(),
})
window.addEventListener('pagehide', () => {
  stopped = true
  reconnectBanner.dispose()
}, { once: true })
const showUnavailable = (reason?: StandaloneStartupFailure) => {
  reconnectBanner.update('hidden')
  delete document.documentElement.dataset.cordisxManagerReady
  if (startup.disposed) startup = createStandaloneStartup(document)
  startup.unavailable(reason)
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
}

function handleTerminalDisconnect(reason: TerminalDisconnectReason): void {
  if (stopped) return
  reconnectBanner.dispose()
  rememberRecovery(false)
  if (reason === 'share-revoked' || reason === 'share-expired' || reason === 'share-forbidden') {
    showUnavailable(reason)
    return
  }
  const principal = (window as Window & { __cordisxSessionPrincipalV1?: { accountId?: string } })
    .__cordisxSessionPrincipalV1
  const shouldRedirectToLogin = !isLoopbackHost(location.hostname)
    || (principal?.accountId !== undefined && principal.accountId !== 'local-owner')
  if (
    shouldRedirectToLogin
    && (reason === 'auth-required' || reason === 'auth-revoked'
      || reason === 'account-disabled' || reason === 'logged-out')
  ) {
    const target = reason === 'account-disabled'
      ? '/login?status=disabled'
      : reason === 'logged-out'
      ? '/login?status=logged-out'
      : '/login'
    try {
      location.replace(target)
      return
    } catch {
      // Fall back to clean terminal screen if navigation is blocked.
    }
  }
  showUnavailable(
    reason === 'account-disabled' || reason === 'logged-out' || reason === 'forced-offline'
      ? reason
      : 'forced-offline',
  )
}

function reloadWhenAvailable(): void {
  if (stopped) return
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5_000)
  void Promise.resolve().then(() =>
    window.fetch('/', { method: 'GET', cache: 'no-store', credentials: 'omit', signal: controller.signal })
  ).then(response => {
    if (!response.ok) throw new Error('manager-unavailable')
    if (stopped) return
    try {
      location.reload()
    } catch {
      rememberRecovery(false)
      showUnavailable('refresh')
    }
  }).catch(() => {
    if (stopped) return
    retryCount = Math.min(retryCount + 1, 6)
    setTimeout(reloadWhenAvailable, retryCount <= 5 ? 500 : 5_000)
  }).finally(() => clearTimeout(timeout))
}

function start(options: { readonly freshBundleGeneration?: boolean } = {}): void {
  let failed = false
  let manager!: ReturnType<typeof startStandaloneManager>
  const unavailable = (
    reason?:
      | StandaloneStartupFailure
      | 'dev-reload'
      | 'open-refused'
      | 'open-interrupted'
      | 'bootstrap-interrupted'
      | 'resume-interrupted'
      | 'owner-quiesced',
  ) => {
    failed = true
    const inTabDevReload = reason === 'dev-reload'
    const resume = reason === 'owner-quiesced' || reason === 'refresh' || inTabDevReload
    if (resume) {
      recovering = true
      retryCount = 0
      rememberRecovery(true)
      delete document.documentElement.dataset.cordisxManagerReady
    }
    // A restored tab can begin while the service is still restarting.
    if (reason === 'resume-interrupted') {
      recovering = true
      rememberRecovery(true)
    }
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
          if (inTabDevReload) {
            if (startup.disposed) startup = createStandaloneStartup(document)
            start({ freshBundleGeneration: true })
            return
          }
          if (resume) {
            // A new document receives the new owner bundle instead of reusing
            // the browser's cached one-shot module from the previous session.
            // Keep this document alive while the service is still offline.
            reloadWhenAvailable()
            return
          }
          if (startup.disposed) startup = createStandaloneStartup(document)
          const delay = recovering ? retryCount <= 5 ? 500 : 5_000 : 0
          setTimeout(() => {
            if (!stopped) start(options)
          }, delay)
        })
      })
      return
    }
    rememberRecovery(false)
    showUnavailable(
      retryable || resume
        ? 'refresh'
        : reason,
    )
  }
  manager = startStandaloneManager({
    window,
    autoReconnect: true,
    ...(options.freshBundleGeneration ? { freshBundleGeneration: true } : {}),
    onShellProjection: projection => startup.hydrateShellProjection?.(projection),
    onConnectionStateChange: state => {
      if (stopped) return
      reconnectBanner.update(state === 'connected' ? 'hidden' : state)
    },
    onTerminalDisconnect: handleTerminalDisconnect,
    onUpgradeReloadRequired: () => {
      if (stopped) return
      rememberRecovery(true)
      try {
        location.reload()
      } catch {
        rememberRecovery(false)
        showUnavailable('refresh')
      }
    },
    onUnavailable: unavailable,
  })
  activeManager = manager
  void manager.ready.then(ready => {
    if (!ready || failed || stopped) return
    try {
      if (startup.connected()) {
        recovering = false
        retryCount = 0
        rememberRecovery(false)
        document.documentElement.dataset.cordisxManagerReady = 'true'
        return
      }
    } catch { /* A failed handoff must not expose a partially admitted Manager. */ }
    showUnavailable()
    void manager.close()
  })
}

if (!isManagerDocumentAddress(location.pathname + location.search)) {
  showUnavailable()
} else if (openedOnManagerPath && navigator.serviceWorker) {
  void prepareManagerDocumentWorker(window).then(state => {
    if (state === 'ready' && !stopped) start()
  }).catch(() => {
    document.documentElement.dataset.cordisxManagerFailure = 'document-worker'
    showUnavailable()
  })
} else {
  if (window.isSecureContext && navigator.serviceWorker) {
    void registerManagerServiceWorker(window, '/manager-resource-worker.js', '/').catch(() => undefined)
  }
  start()
}
