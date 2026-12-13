import type { CordisXSessionPrincipalV1 } from '../cli/manager-auth-principal.js'

export type PrincipalWindow = Window & {
  __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

export function publishSessionPrincipal(browser: PrincipalWindow, value: unknown): void {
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
  try {
    const el = browser.document?.getElementById?.('cordisx-session-principal')
    if (!el || !el.textContent) return undefined
    return JSON.parse(el.textContent) as unknown
  } catch {
    return undefined
  }
}
