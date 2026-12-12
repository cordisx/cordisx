import { nativeMainDocumentUrl } from '../native-main-document.js'

export interface NativeAppServerRpc {
  request?(payload: Record<string, unknown>): Promise<unknown> | unknown
  respond?(payload: Record<string, unknown>): Promise<unknown> | unknown
  abandon?(hostId: string, requestId: string): unknown
}

export interface NativeAppServicesHolder {
  readonly appServices?: { appServer?: NativeAppServerRpc }
  readonly setAppServices?: unknown
}

export type NativeModuleLoader = (url: string) => Promise<Record<string, unknown>>

type OutgoingRequestListener = (payload: unknown) => void

interface InstalledProxy {
  readonly services: { appServer?: NativeAppServerRpc }
  readonly original: NativeAppServerRpc
  readonly proxy: NativeAppServerRpc
}

const RAW_APP_SERVER_SYMBOL = Symbol.for('cordisx.rawNativeAppServerRpc')
const RSPACK_ASSET_PATH = /^\/assets\/[A-Za-z0-9_-]+\.[a-f0-9]{8,64}\.js$/u
const UNIMPLEMENTED_MCP_REQUEST_PATTERN = /["']mcp-request["']\s+is not implemented in Electron/u
const DEFAULT_WAIT_TIMEOUT_MS = 5_000
const DEFAULT_WAIT_INTERVAL_MS = 25
const DEFAULT_OBSERVER_RETRY_MS = 50

let cachedScriptKey: string | undefined
let cachedHolder: NativeAppServicesHolder | undefined
let inFlightPrime: Promise<NativeAppServicesHolder | undefined> | undefined
const outgoingListeners = new Set<OutgoingRequestListener>()
let installedProxy: InstalledProxy | undefined
let observerRetryTimer: ReturnType<typeof setTimeout> | undefined

const isObjectLike = (value: unknown): value is Record<PropertyKey, unknown> =>
  value !== null && (typeof value === 'object' || typeof value === 'function')

/** Detect Electron main-process rejection after Codex Desktop moved MCP RPC off message-from-view. */
export function isElectronMcpRequestUnimplementedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return UNIMPLEMENTED_MCP_REQUEST_PATTERN.test(message)
}

/** Dispose a Cap'n Web / explicit-resource-management RPC return handle when present. */
export function disposeNativeRpcHandle(value: unknown): void {
  if (!isObjectLike(value)) return
  const disposeSymbol = (Symbol as { readonly dispose?: symbol }).dispose
  if (disposeSymbol === undefined) return
  try {
    const dispose = value[disposeSymbol]
    if (typeof dispose === 'function') Reflect.apply(dispose, value, [])
  } catch { /* RPC cleanup must not mask delivered results or failures. */ }
}

export function unwrapNativeAppServerRpc(rpc: NativeAppServerRpc | undefined): NativeAppServerRpc | undefined {
  if (!isObjectLike(rpc)) return undefined
  const raw = rpc[RAW_APP_SERVER_SYMBOL]
  return isObjectLike(raw) ? raw as NativeAppServerRpc : rpc
}

function collectCandidateRuntimeUrls(): string[] {
  const page = globalThis as typeof globalThis & {
    readonly codexWindowType?: unknown
    readonly document?: Document
    readonly location?: Location
    readonly performance?: Performance
  }
  const href = page.location?.href ?? ''
  if (page.codexWindowType !== 'electron' || !nativeMainDocumentUrl(href)) return []
  const urls = new Set<string>()
  const consider = (raw: string | null | undefined): void => {
    if (!raw) return
    try {
      const url = new URL(raw, href)
      if (
        url.protocol === 'app:' && url.hostname === '-' && !url.username && !url.password && !url.search
        && !url.hash && RSPACK_ASSET_PATH.test(url.pathname)
      ) {
        urls.add(url.href)
      }
    } catch { /* ignore malformed URLs */ }
  }
  if (page.document !== undefined) {
    for (const script of page.document.querySelectorAll('script[src]')) {
      consider(script.getAttribute('src'))
    }
  }
  if (typeof page.performance?.getEntriesByType === 'function') {
    for (const entry of page.performance.getEntriesByType('resource')) {
      consider(entry.name)
    }
  }
  return [...urls]
}

function findAppServicesHolderInModule(exports: unknown): NativeAppServicesHolder | undefined {
  if (!isObjectLike(exports)) return undefined
  const webpackRequire = exports.__webpack_require__
  if (typeof webpackRequire !== 'function') return undefined
  const cache = (webpackRequire as { readonly c?: unknown }).c
  if (cache === null || typeof cache !== 'object') return undefined
  for (const entry of Object.values(cache as Record<string, { readonly exports?: unknown } | undefined>)) {
    const candidate = entry?.exports
    if (
      candidate !== null && typeof candidate === 'object'
      && Object.prototype.hasOwnProperty.call(candidate, 'appServices')
      && Object.prototype.hasOwnProperty.call(candidate, 'setAppServices')
    ) {
      return candidate as NativeAppServicesHolder
    }
  }
  return undefined
}

async function resolveHolder(
  load: NativeModuleLoader = url => import(/* @vite-ignore */ url),
): Promise<NativeAppServicesHolder | undefined> {
  const urls = collectCandidateRuntimeUrls()
  if (urls.length === 0) {
    cachedScriptKey = undefined
    cachedHolder = undefined
    return undefined
  }
  const scriptKey = urls.join('\0')
  if (cachedHolder !== undefined && cachedScriptKey === scriptKey) return cachedHolder
  if (inFlightPrime !== undefined && cachedScriptKey === scriptKey) return await inFlightPrime
  cachedScriptKey = scriptKey
  const task = (async (): Promise<NativeAppServicesHolder | undefined> => {
    for (const url of urls) {
      try {
        const exports = await load(url)
        const holder = findAppServicesHolderInModule(exports)
        if (holder !== undefined) {
          if (cachedScriptKey === scriptKey) cachedHolder = holder
          return holder
        }
      } catch { /* skip non-runtime or unreadable asset modules */ }
    }
    return undefined
  })().finally(() => {
    if (inFlightPrime === task) inFlightPrime = undefined
  })
  inFlightPrime = task
  return await task
}

function currentAppServerFromHolder(holder: NativeAppServicesHolder | undefined): NativeAppServerRpc | undefined {
  const rpc = unwrapNativeAppServerRpc(holder?.appServices?.appServer)
  return typeof rpc?.request === 'function' ? rpc : undefined
}

/** Synchronously return the cached native appServer RPC handle when already primed. */
export function getCachedNativeAppServerRpc(): NativeAppServerRpc | undefined {
  const page = globalThis as typeof globalThis & {
    readonly codexWindowType?: unknown
    readonly location?: Location
  }
  if (page.codexWindowType !== 'electron' || !nativeMainDocumentUrl(page.location?.href ?? '')) return undefined
  return currentAppServerFromHolder(cachedHolder)
}

/** Prime Rspack appServices resolution once for the active native Electron document. */
export async function primeNativeAppServerRpc(
  load?: NativeModuleLoader,
): Promise<NativeAppServerRpc | undefined> {
  const holder = await resolveHolder(load)
  const rpc = currentAppServerFromHolder(holder)
  if (rpc !== undefined && outgoingListeners.size > 0) installOutgoingProxy(holder)
  return rpc
}

/** Wait briefly during cold boot for Codex Desktop's setAppServices() to populate appServer. */
export async function waitForNativeAppServerRpc(options?: {
  readonly isDisposed?: () => boolean
  readonly timeoutMs?: number
  readonly intervalMs?: number
  readonly load?: NativeModuleLoader
}): Promise<NativeAppServerRpc | undefined> {
  const isDisposed = options?.isDisposed ?? (() => false)
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  const intervalMs = options?.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS
  if (isDisposed()) return undefined
  const immediate = await primeNativeAppServerRpc(options?.load)
  if (immediate !== undefined || isDisposed()) return immediate
  if (cachedHolder === undefined && collectCandidateRuntimeUrls().length === 0) return undefined
  const deadline = Date.now() + timeoutMs
  while (!isDisposed() && Date.now() < deadline) {
    await new Promise<void>(resolve => setTimeout(resolve, intervalMs))
    if (isDisposed()) return undefined
    const holder = cachedHolder ?? await resolveHolder(options?.load)
    const rpc = currentAppServerFromHolder(holder)
    if (rpc !== undefined) {
      if (outgoingListeners.size > 0) installOutgoingProxy(holder)
      return rpc
    }
  }
  return undefined
}

function restoreOutgoingProxy(): void {
  if (installedProxy === undefined) return
  const current = installedProxy
  installedProxy = undefined
  try {
    if (current.services.appServer === current.proxy) {
      current.services.appServer = current.original
    }
  } catch { /* ignore if host replaced or froze services */ }
}

function installOutgoingProxy(holder: NativeAppServicesHolder | undefined): boolean {
  const services = holder?.appServices
  if (services === null || typeof services !== 'object' || !Object.isExtensible(services)) return false
  const descriptor = Object.getOwnPropertyDescriptor(services, 'appServer')
  if (descriptor === undefined || descriptor.writable !== true || descriptor.configurable !== true) return false
  const current = services.appServer
  if (!isObjectLike(current)) return false
  if (installedProxy !== undefined && installedProxy.services === services && installedProxy.proxy === current) {
    return true
  }
  const raw = unwrapNativeAppServerRpc(current)
  if (raw === undefined || typeof raw.request !== 'function') return false
  if (installedProxy !== undefined && installedProxy.services !== services) restoreOutgoingProxy()
  const proxy = new Proxy(raw, {
    get(target, prop) {
      if (prop === RAW_APP_SERVER_SYMBOL) return target
      const value = Reflect.get(target, prop, target)
      if (prop === 'request' && typeof value === 'function') {
        return function(...args: unknown[]) {
          for (const listener of [...outgoingListeners]) {
            try {
              listener(args[0])
            } catch { /* observer failures must never interrupt native app-server calls */ }
          }
          return Reflect.apply(value, target, args)
        }
      }
      return value
    },
  })
  services.appServer = proxy
  installedProxy = { services, original: raw, proxy }
  return true
}

function clearObserverRetry(): void {
  if (observerRetryTimer === undefined) return
  clearTimeout(observerRetryTimer)
  observerRetryTimer = undefined
}

/** Observe Codex Desktop's own appServices.appServer.request() calls on builds without message-from-view MCP IPC. */
export function observeNativeAppServerRequests(
  listener: OutgoingRequestListener,
  options?: {
    readonly load?: NativeModuleLoader
    readonly retryTimeoutMs?: number
    readonly retryIntervalMs?: number
  },
): () => void {
  outgoingListeners.add(listener)
  let active = true
  const ensureInstalled = async (): Promise<void> => {
    if (cachedHolder !== undefined && installOutgoingProxy(cachedHolder)) return
    if (cachedHolder === undefined && collectCandidateRuntimeUrls().length === 0) return
    const holder = await resolveHolder(options?.load)
    if (!active || outgoingListeners.size === 0) return
    if (installOutgoingProxy(holder)) return
    const deadline = Date.now() + (options?.retryTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    const intervalMs = options?.retryIntervalMs ?? DEFAULT_OBSERVER_RETRY_MS
    const schedule = (): void => {
      if (!active || outgoingListeners.size === 0 || Date.now() >= deadline) return
      clearObserverRetry()
      observerRetryTimer = setTimeout(() => {
        observerRetryTimer = undefined
        if (!active || outgoingListeners.size === 0) return
        void resolveHolder(options?.load).then(nextHolder => {
          if (!active || outgoingListeners.size === 0) return
          if (!installOutgoingProxy(nextHolder)) schedule()
        })
      }, intervalMs)
    }
    schedule()
  }
  if (cachedHolder === undefined || !installOutgoingProxy(cachedHolder)) {
    void ensureInstalled()
  }
  return () => {
    active = false
    outgoingListeners.delete(listener)
    if (outgoingListeners.size === 0) {
      clearObserverRetry()
      restoreOutgoingProxy()
    }
  }
}

/** Test-only reset to clear cached Rspack module holders and installed observer proxies. */
export function resetNativeAppServerRpcCacheForTests(): void {
  outgoingListeners.clear()
  clearObserverRetry()
  restoreOutgoingProxy()
  cachedScriptKey = undefined
  cachedHolder = undefined
  inFlightPrime = undefined
}
