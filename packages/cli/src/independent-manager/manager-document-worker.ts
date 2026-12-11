export const managerDocumentWorker = '/manager/manager-resource-worker.js'
const reloadMarker = 'cordisx.manager.document-worker-reload.v1'
const workerRegistrations = new WeakMap<Window, Map<string, Promise<ServiceWorkerRegistration>>>()

function workerRegistrationKey(script: string, scope: string): string {
  return `${scope}\0${script}`
}

/**
 * Deduplicate same-document serviceWorker.register() calls across document
 * bootstrap and resource auth binding. Failed attempts are evicted immediately.
 */
export function registerManagerServiceWorker(
  browser: Window,
  script: string,
  scope: string,
  options: { readonly force?: boolean } = {},
): Promise<ServiceWorkerRegistration> {
  const container = browser.navigator.serviceWorker
  if (!container) return Promise.reject(Error('manager-document-worker-unavailable'))
  let byKey = workerRegistrations.get(browser)
  if (!byKey) {
    byKey = new Map()
    workerRegistrations.set(browser, byKey)
  }
  const key = workerRegistrationKey(script, scope)
  if (!options.force) {
    const existing = byKey.get(key)
    if (existing) return existing
  }
  const pending = Promise.resolve().then(() => container.register(script, { scope, updateViaCache: 'none' }))
  byKey.set(key, pending)
  void pending.catch(() => {
    if (byKey?.get(key) === pending) byKey.delete(key)
  })
  return pending
}

export function invalidateManagerServiceWorkerRegistration(browser: Window, script: string, scope: string): void {
  workerRegistrations.get(browser)?.delete(workerRegistrationKey(script, scope))
}

async function activated(registration: ServiceWorkerRegistration): Promise<ServiceWorker> {
  const worker = registration.installing ?? registration.waiting ?? registration.active
  if (!worker) throw Error('manager-document-worker-unavailable')
  if (registration.active?.state === 'activated') return registration.active
  return await new Promise((resolve, reject) => {
    const finish = () => {
      if (worker.state !== 'activated' && worker.state !== 'redundant') return
      clearTimeout(timer)
      worker.removeEventListener('statechange', finish)
      if (worker.state === 'activated') resolve(worker)
      else reject(Error('manager-document-worker-unavailable'))
    }
    const timer = setTimeout(() => {
      worker.removeEventListener('statechange', finish)
      reject(Error('manager-document-worker-timeout'))
    }, 8000)
    worker.addEventListener('statechange', finish)
    finish()
  })
}

/** Before opening an owner session, let a new navigation adopt its document worker.
 * Live clients keep their current controller until their own next navigation. */
export async function prepareManagerDocumentWorker(browser: Window): Promise<'ready' | 'reloading'> {
  const container = browser.navigator.serviceWorker
  if (!container) throw Error('manager-document-worker-unavailable')
  const expected = new URL(managerDocumentWorker, browser.location.origin).href
  const scope = new URL('/manager/', browser.location.origin).href
  const registration = await registerManagerServiceWorker(browser, managerDocumentWorker, '/manager/')
  if (registration.scope !== scope) {
    invalidateManagerServiceWorkerRegistration(browser, managerDocumentWorker, '/manager/')
    throw Error('manager-document-worker-scope')
  }
  const active = await activated(registration)
  if (active.scriptURL !== expected) {
    invalidateManagerServiceWorkerRegistration(browser, managerDocumentWorker, '/manager/')
    throw Error('manager-document-worker-identity')
  }
  // A newer worker may be waiting for this document. Either generation of the
  // dedicated script can serve public Manager paths, with its own session grant.
  if (container.controller?.scriptURL === expected) {
    // Inside an embedded Desktop modal iframe, a pre-upgrade active worker may
    // reject nested frame binding while the updated worker sits in waiting.
    if (
      browser.top !== undefined && browser.top !== browser && registration.waiting !== null
      && browser.sessionStorage.getItem(reloadMarker) !== '1'
    ) {
      invalidateManagerServiceWorkerRegistration(browser, managerDocumentWorker, '/manager/')
      await registration.unregister?.().catch(() => undefined)
      browser.sessionStorage.setItem(reloadMarker, '1')
      browser.location.reload()
      return 'reloading'
    }
    browser.sessionStorage.removeItem(reloadMarker)
    return 'ready'
  }
  invalidateManagerServiceWorkerRegistration(browser, managerDocumentWorker, '/manager/')
  if (browser.sessionStorage.getItem(reloadMarker) === '1') throw Error('manager-document-worker-unavailable')
  browser.sessionStorage.setItem(reloadMarker, '1')
  browser.location.reload()
  return 'reloading'
}
