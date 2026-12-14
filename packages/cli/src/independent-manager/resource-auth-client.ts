import {
  invalidateManagerServiceWorkerRegistration,
  managerDocumentWorker,
  registerManagerServiceWorker,
} from './manager-document-worker.js'
import { isManagerBrowserOrigin } from './manager-browser-origin.js'

const workerScript = '/manager-resource-worker.js'
const sessionTokenPattern = /^[a-f0-9]{64}$/u
// A retry can replace the resource session without replacing its document.
const documentSequences = new WeakMap<Window, number>()

export interface ManagerResourceAuthClient {
  /** Register the fixed same-origin worker and bind this browser document. */
  start(): Promise<boolean>
  /** Read the binding; undefined means the worker did not give a valid answer. */
  isBound(): Promise<boolean | undefined>
  /** True only when the active controlling worker confirmed #cxg-<32hex> bundle generation support. */
  supportsBundleGeneration?(): boolean
  /** True only when the active controlling worker confirmed authenticated /api/renderer/host/* chunk support. */
  supportsHostChunks?(): boolean
  /** True only when the active controlling worker confirmed compressed & immutable /api/renderer/graphs/* support. */
  supportsGraphCaching?(): boolean
  /** Promote a newer waiting worker when the active controller lacks required capabilities, then rebind. */
  upgradeController?(): Promise<boolean>
  /** Rebind after worker memory is lost, only after rechecking the server session. */
  recover(): Promise<boolean>
  /** Hot-swap to a freshly established renderer session token without tearing down the document. */
  rebind?(nextToken: string): Promise<boolean>
  /** Erase the local token and abort worker requests; the caller must also revoke server authority. */
  revokeLocal(): Promise<boolean>
}

function withTimeout<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('manager-resource-worker-unavailable')), milliseconds)
    operation.then(value => {
      clearTimeout(timer)
      resolve(value)
    }, error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function currentController(container: ServiceWorkerContainer, expectedUrl: string): Promise<ServiceWorker> {
  const verify = (worker: ServiceWorker): ServiceWorker => {
    if (worker.scriptURL !== expectedUrl) throw new Error('manager-resource-worker-unavailable')
    return worker
  }
  if (container.controller) return verify(container.controller)
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      container.removeEventListener('controllerchange', changed)
      reject(new Error('manager-resource-worker-unavailable'))
    }, 5_000)
    const changed = () => {
      if (!container.controller) return
      clearTimeout(timer)
      container.removeEventListener('controllerchange', changed)
      try {
        resolve(verify(container.controller))
      } catch (error) {
        reject(error)
      }
    }
    container.addEventListener('controllerchange', changed)
    changed()
  })
}

async function waitForWorkerInstalled(worker: ServiceWorker, milliseconds: number): Promise<void> {
  if (worker.state === 'installed' || worker.state === 'activated' || worker.state === 'redundant') return
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      worker.removeEventListener('statechange', changed)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('manager-resource-worker-unavailable'))
    }, milliseconds)
    const changed = () => {
      if (worker.state !== 'installed' && worker.state !== 'activated' && worker.state !== 'redundant') return
      cleanup()
      resolve()
    }
    worker.addEventListener('statechange', changed)
    changed()
  })
}

async function waitForControllerUpgrade(
  container: ServiceWorkerContainer,
  expectedUrl: string,
  previous: ServiceWorker | null,
  waiting: ServiceWorker,
  milliseconds: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      container.removeEventListener('controllerchange', changed)
      waiting.removeEventListener('statechange', waitingState)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('manager-resource-worker-unavailable'))
    }, milliseconds)
    const changed = () => {
      if (!container.controller || container.controller === previous) return
      cleanup()
      if (container.controller.scriptURL === expectedUrl) resolve()
      else reject(new Error('manager-resource-worker-unavailable'))
    }
    const waitingState = () => {
      if (waiting.state !== 'redundant') return
      if (container.controller && container.controller !== previous) {
        changed()
        return
      }
      cleanup()
      reject(new Error('manager-resource-worker-unavailable'))
    }
    container.addEventListener('controllerchange', changed)
    waiting.addEventListener('statechange', waitingState)
    changed()
    waitingState()
  })
}

async function send(
  container: ServiceWorkerContainer,
  expectedUrl: string,
  message: { readonly version: 1; readonly sequence: number; readonly kind: 'bind'; readonly token: string } | {
    readonly version: 1
    readonly sequence: number
    readonly kind: 'unbind'
  } | { readonly version: 1; readonly kind: 'check' },
): Promise<{
  readonly ok: boolean
  readonly bundleGeneration: boolean
  readonly hostChunks: boolean
  readonly graphCaching: boolean
}> {
  const worker = await currentController(container, expectedUrl)
  const channel = new MessageChannel()
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.port1.close()
      reject(new Error('manager-resource-worker-unavailable'))
    }, 3_000)
    channel.port1.onmessage = event => {
      clearTimeout(timer)
      channel.port1.close()
      if (event.data?.version !== 1 || typeof event.data?.ok !== 'boolean') {
        reject(new Error('manager-resource-worker-unavailable'))
        return
      }
      resolve({
        ok: event.data.ok,
        bundleGeneration: event.data.bundleGeneration === true,
        hostChunks: event.data.hostChunks === true,
        graphCaching: event.data.graphCaching === true,
      })
    }
    try {
      worker.postMessage(message, [channel.port2])
    } catch {
      clearTimeout(timer)
      channel.port1.close()
      reject(new Error('manager-resource-worker-unavailable'))
    }
  })
}

/**
 * One instance per browser document. The token remains in memory and is sent
 * only to the fixed same-origin worker; it must not be placed in an import URL.
 */
export function createManagerResourceAuthClient(input: {
  readonly window: Window
  readonly sessionToken: string
  /** Must verify current server-side authority, including on explicit recovery. */
  readonly isSessionCurrent: () => boolean | Promise<boolean>
}): ManagerResourceAuthClient {
  if (!sessionTokenPattern.test(input.sessionToken) || typeof input.isSessionCurrent !== 'function') {
    throw new Error('manager-resource-session-invalid')
  }
  const origin = new URL(input.window.location.href)
  if (!isManagerBrowserOrigin(origin.origin)) {
    throw new Error('manager-resource-origin-invalid')
  }
  const container = input.window.navigator.serviceWorker
  const useDocumentWorker = container?.controller?.scriptURL === new URL(managerDocumentWorker, origin.origin).href
  const script = useDocumentWorker ? managerDocumentWorker : workerScript
  const scope = useDocumentWorker ? '/manager/' : '/'
  const expectedUrl = new URL(script, origin.origin).href
  let token: string | undefined = input.sessionToken
  let disposed = false
  let bundleGenerationSupported = false
  let hostChunksSupported = false
  let graphCachingSupported = false
  const nextSequence = () => {
    const sequence = documentSequences.get(input.window) ?? 0
    if (sequence >= Number.MAX_SAFE_INTEGER) throw new Error('manager-resource-session-exhausted')
    const next = sequence + 1
    documentSequences.set(input.window, next)
    return next
  }
  const bind = async (): Promise<boolean> => {
    try {
      if (disposed || !container || !await input.isSessionCurrent() || disposed || !token) return false
      const reply = await send(container, expectedUrl, { version: 1, kind: 'bind', token, sequence: nextSequence() })
      return !disposed && reply.ok
    } catch {
      return false
    }
  }
  return Object.freeze({
    async start(): Promise<boolean> {
      if (disposed || !container) return false
      try {
        await withTimeout(registerManagerServiceWorker(input.window, script, scope), 5_000)
        const registration = await withTimeout(container.ready, 5_000)
        // A hard reload may deliberately bypass the active worker for this
        // document. Ask only the fixed same-origin worker to claim its scope;
        // binding below still requires a current authenticated server session.
        if (!container.controller) {
          const active = registration.active
          if (!active || active.scriptURL !== expectedUrl || registration.scope !== new URL(scope, origin).href) {
            return false
          }
          active.postMessage({ version: 1, kind: 'claim' })
        }
        return await bind()
      } catch {
        return false
      }
    },
    async isBound(): Promise<boolean | undefined> {
      if (disposed || !container) return undefined
      try {
        const reply = await send(container, expectedUrl, { version: 1, kind: 'check' })
        if (reply.bundleGeneration) bundleGenerationSupported = true
        hostChunksSupported = reply.hostChunks
        graphCachingSupported = reply.graphCaching
        return disposed ? undefined : reply.ok
      } catch {
        return undefined
      }
    },
    supportsBundleGeneration(): boolean {
      return !disposed && bundleGenerationSupported
    },
    supportsHostChunks(): boolean {
      return !disposed && hostChunksSupported
    },
    supportsGraphCaching(): boolean {
      return !disposed && graphCachingSupported
    },
    async upgradeController(): Promise<boolean> {
      if (disposed || !container) return false
      if (hostChunksSupported && graphCachingSupported) return true
      try {
        invalidateManagerServiceWorkerRegistration(input.window, script, scope)
        const registration = await withTimeout(
          registerManagerServiceWorker(input.window, script, scope, { force: true }),
          10_000,
        )
        if (disposed) return false
        if (typeof registration.update === 'function') {
          await withTimeout(registration.update(), 10_000).catch(() => undefined)
        }
        if (disposed) return false
        if (registration.installing) {
          await waitForWorkerInstalled(registration.installing, 10_000)
        }
        if (disposed) return false
        const waiting = registration.waiting
        if (waiting) {
          if (waiting.scriptURL !== expectedUrl) return false
          const previous = container.controller ?? null
          const upgraded = waitForControllerUpgrade(container, expectedUrl, previous, waiting, 10_000)
          waiting.postMessage({ version: 1, kind: 'upgrade' })
          await upgraded
        } else if (container.controller?.scriptURL !== expectedUrl) {
          return false
        }
        if (disposed) return false
        if (!await bind() || disposed) return false
        const reply = await send(container, expectedUrl, { version: 1, kind: 'check' })
        if (reply.bundleGeneration) bundleGenerationSupported = true
        hostChunksSupported = reply.hostChunks
        graphCachingSupported = reply.graphCaching
        return !disposed && reply.ok && hostChunksSupported
      } catch {
        return false
      }
    },
    async recover(): Promise<boolean> {
      return await bind()
    },
    async rebind(nextToken: string): Promise<boolean> {
      if (disposed || !container || !sessionTokenPattern.test(nextToken)) return false
      token = nextToken
      try {
        const reply = await send(container, expectedUrl, {
          version: 1,
          kind: 'bind',
          token: nextToken,
          sequence: nextSequence(),
        })
        return !disposed && reply.ok
      } catch {
        return false
      }
    },
    async revokeLocal(): Promise<boolean> {
      if (disposed) return false
      disposed = true
      token = undefined
      if (!container) return false
      try {
        const reply = await send(container, expectedUrl, { version: 1, kind: 'unbind', sequence: nextSequence() })
        return reply.ok
      } catch {
        return false
      }
    },
  })
}
