import type { CordisXSessionPrincipalV1 } from '../cli/manager-auth-principal.js'
import { sha256Bytes } from '../renderer/p256-sha256-verify.js'

export type PrincipalWindow = Window & {
  __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

/** Polyfill `crypto.randomUUID` and `crypto.subtle.digest('SHA-256', ...)` on plain-HTTP LAN origins where `isSecureContext` is false. */
export function ensureBrowserRandomUUID(browser: PrincipalWindow): void {
  const target = browser.crypto
  if (!target) return
  if (typeof target.randomUUID !== 'function' && typeof target.getRandomValues === 'function') {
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
  if (!target.subtle) {
    const digest = async (algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> => {
      const algName = typeof algorithm === 'string'
        ? algorithm
        : algorithm && typeof algorithm === 'object' && 'name' in algorithm && typeof algorithm.name === 'string'
        ? algorithm.name
        : ''
      if (algName.toUpperCase() !== 'SHA-256') {
        throw new Error(`Unsupported digest algorithm on insecure origin: ${algName}`)
      }
      let view: Uint8Array
      if (data instanceof Uint8Array) {
        view = data
      } else if (ArrayBuffer.isView(data)) {
        view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      } else if (data instanceof ArrayBuffer) {
        view = new Uint8Array(data)
      } else if (
        data && typeof data === 'object' && 'buffer' in data
        && (data as { buffer?: unknown }).buffer instanceof ArrayBuffer
      ) {
        const typed = data as { buffer: ArrayBuffer; byteOffset?: number; byteLength?: number }
        view = new Uint8Array(typed.buffer, typed.byteOffset ?? 0, typed.byteLength ?? typed.buffer.byteLength)
      } else if (data && typeof data === 'object' && 'byteLength' in data) {
        view = new Uint8Array(data as unknown as ArrayBuffer)
      } else {
        throw new TypeError('Invalid BufferSource for digest')
      }
      const hashed = sha256Bytes(view)
      return hashed.buffer.slice(hashed.byteOffset, hashed.byteOffset + hashed.byteLength) as ArrayBuffer
    }
    try {
      Object.defineProperty(target, 'subtle', {
        value: Object.freeze({ digest }),
        configurable: true,
        writable: true,
      })
    } catch {
      // Ignore if crypto.subtle is non-configurable in restricted environments.
    }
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
    rebind: async () => true,
    revokeLocal: async () => true,
  }
}
