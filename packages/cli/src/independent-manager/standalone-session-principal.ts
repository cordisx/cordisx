import type { CordisXSessionPrincipalV1 } from '../cli/manager-auth-principal.js'

export type PrincipalWindow = Window & {
  __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

/** Polyfill `crypto.randomUUID` on plain-HTTP LAN origins where `isSecureContext` is false. */
export function ensureBrowserRandomUUID(browser: PrincipalWindow): void {
  const target = browser.crypto
  if (!target || typeof target.randomUUID === 'function' || typeof target.getRandomValues !== 'function') return
  const randomUUID = (): `${string}-${string}-${string}-${string}-${string}` => {
    const bytes = new Uint8Array(16)
    target.getRandomValues(bytes)
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  try {
    Object.defineProperty(target, 'randomUUID', {
      value: randomUUID,
      configurable: true,
      writable: true,
    })
  } catch {
    // Ignore if crypto object is non-extensible in restricted environments.
  }
}

export function publishSessionPrincipal(browser: PrincipalWindow, value: unknown): void {
  ensureBrowserRandomUUID(browser)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const frozen = Object.freeze({ ...(value as Record<string, unknown>) })
  try {
    Object.defineProperty(browser, '__cordisxSessionPrincipalV1', {
      value: frozen,
      writable: false,
      configurable: true,
      enumerable: true,
    })
  } catch {
    // Ignore if already sealed in test environments.
  }
}

export function readEmbeddedSessionPrincipal(browser: PrincipalWindow): unknown {
  ensureBrowserRandomUUID(browser)
  try {
    const el = browser.document?.getElementById?.('cordisx-session-principal')
    if (!el || !el.textContent) return undefined
    return JSON.parse(el.textContent) as unknown
  } catch {
    return undefined
  }
}

/** Cookie-backed resource auth shim for plain-HTTP LAN sessions where Service Workers are unavailable. */
export function createCookieBackedResourceAuth(): import('./resource-auth-client.js').ManagerResourceAuthClient {
  return {
    start: async () => true,
    isBound: async () => true,
    recover: async () => true,
    revokeLocal: async () => true,
  }
}
