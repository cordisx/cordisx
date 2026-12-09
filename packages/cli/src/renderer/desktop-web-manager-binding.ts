export const DESKTOP_WEB_MANAGER_BINDING = '__cordisxDesktopWebManagerRequestV1'
export const DESKTOP_WEB_MANAGER_RECEIVER = '__cordisxDesktopWebManagerReceiveV1'

export type DesktopWebManagerResolution =
  | {
    readonly status: 'ready'
    readonly webOrigin: string
    readonly url: string
    readonly path: string
  }
  | {
    readonly status: 'unavailable'
    readonly path: string
    readonly reason: string
    readonly webOrigin?: string
  }

export interface DesktopWebManagerBinding {
  resolve(path?: string): Promise<DesktopWebManagerResolution>
  openExternal?(path?: string): Promise<{ readonly opened: boolean; readonly url: string }>
  dispose?(): void
}

declare global {
  interface Window {
    __cordisxDesktopWebManagerRequestV1?: (payload: string) => void
    __cordisxDesktopWebManagerReceiveV1?: (payload: string) => void
  }
}

export class BrowserDesktopWebManagerBinding implements DesktopWebManagerBinding {
  private readonly pending = new Map<string, {
    readonly resolve: (value: unknown) => void
    readonly reject: (error: Error) => void
    readonly timer: ReturnType<typeof setTimeout>
  }>()
  private disposed = false

  constructor(
    private readonly view: Window,
    private readonly token: string,
    private readonly profileId: string,
  ) {
    this.view[DESKTOP_WEB_MANAGER_RECEIVER] = payload => this.receive(payload)
  }

  resolve(path = '/manager/plugins'): Promise<DesktopWebManagerResolution> {
    return this.send({ kind: 'resolve', path })
  }

  openExternal(path = '/manager/plugins'): Promise<{ readonly opened: boolean; readonly url: string }> {
    return this.send({ kind: 'open-external', path })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.view[DESKTOP_WEB_MANAGER_RECEIVER] !== undefined) {
      delete this.view[DESKTOP_WEB_MANAGER_RECEIVER]
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('desktop web manager bridge is disposed'))
    }
    this.pending.clear()
  }

  private send<Value>(
    operation: { readonly kind: 'resolve' | 'open-external'; readonly path: string },
  ): Promise<Value> {
    if (this.disposed) return Promise.reject(new Error('desktop web manager bridge is disposed'))
    const binding = this.view[DESKTOP_WEB_MANAGER_BINDING]
    if (typeof binding !== 'function') {
      return Promise.reject(new Error('desktop web manager bridge is unavailable'))
    }
    const requestId = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `webmgr-${Date.now()}-${Math.random().toString(36).slice(2)}`
    return new Promise<Value>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('desktop web manager request timed out'))
      }, 15_000)
      this.pending.set(requestId, { resolve: value => resolve(value as Value), reject, timer })
      try {
        binding(JSON.stringify({
          version: 1,
          requestId,
          token: this.token,
          profileId: this.profileId,
          operation,
        }))
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private receive(payload: string): void {
    let response: Record<string, unknown>
    try {
      response = JSON.parse(payload) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof response.requestId !== 'string') return
    const entry = this.pending.get(response.requestId)
    if (entry === undefined) return
    this.pending.delete(response.requestId)
    clearTimeout(entry.timer)
    if (response.ok === true) entry.resolve(response.value)
    else {
      entry.reject(
        new Error(typeof response.error === 'string' ? response.error : 'desktop web manager request failed'),
      )
    }
  }
}

const managementScopes = new WeakMap<object, { readonly token: string; readonly profileId: string }>()

export function registerDesktopWebManagerScope(
  binding: object,
  scope: { readonly token: string; readonly profileId: string },
): void {
  managementScopes.set(binding, scope)
}

export function createBrowserDesktopWebManagerBinding(
  view: Window | null | undefined,
  scopeOrManagement?: { readonly token: string; readonly profileId: string } | object | undefined,
): DesktopWebManagerBinding | undefined {
  if (!view || !scopeOrManagement || typeof view[DESKTOP_WEB_MANAGER_BINDING] !== 'function') return undefined
  const scope = 'token' in scopeOrManagement && 'profileId' in scopeOrManagement
      && typeof (scopeOrManagement as { readonly token?: unknown }).token === 'string'
      && typeof (scopeOrManagement as { readonly profileId?: unknown }).profileId === 'string'
    ? scopeOrManagement as { readonly token: string; readonly profileId: string }
    : managementScopes.get(scopeOrManagement)
  if (!scope) return undefined
  return new BrowserDesktopWebManagerBinding(view, scope.token, scope.profileId)
}
