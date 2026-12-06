import { randomBytes } from 'node:crypto'

/** Exact scope must come from a Host-verified user decision, never tool arguments alone. */
export type DelegatedDecisionScope = Readonly<{
  source: string
  turn: string
  call: string
  target: string
  operationId: string
  provider: string
  model: string
  providerRevision: string
  inputDigest: string
}>

type Entry = { readonly scope: DelegatedDecisionScope; readonly expiresAt: number }
type RecordDecision = (scope: DelegatedDecisionScope, lifetimeMs: number) => string | undefined
const keys = [
  'source',
  'turn',
  'call',
  'target',
  'operationId',
  'provider',
  'model',
  'providerRevision',
  'inputDigest',
] as const
const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 512
const valid = (value: DelegatedDecisionScope) =>
  keys.every(key => text(value[key])) && /^[a-f0-9]{64}$/u.test(value.inputDigest)
  && value.source !== value.target

/**
 * The issuer callback must be given only to a Host component that can independently
 * verify the user's exact decision. This module does not interpret conversation text,
 * trust agent-provided flags, persist receipts, or expose an MCP endpoint.
 */
export function createTrustedDelegatedDecisions(
  bindVerifiedIssuer: (recordVerifiedDecision: RecordDecision) => void,
  now: () => number = Date.now,
) {
  const entries = new Map<string, Entry>()
  let closed = false
  const prune = () => {
    const current = now()
    for (const [token, entry] of entries) if (entry.expiresAt <= current) entries.delete(token)
  }
  bindVerifiedIssuer((scope, lifetimeMs) => {
    prune()
    if (closed || !valid(scope) || !Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > 60_000) return
    if (entries.size >= 128) return
    const token = randomBytes(32).toString('hex')
    entries.set(token, { scope: { ...scope }, expiresAt: now() + lifetimeMs })
    return token
  })
  return {
    /**
     * An attempted claim consumes the receipt, including when the current scope changed.
     * The caller must independently re-read the target and provider immediately before
     * claiming and hold the existing dispatch fence through the native write.
     */
    claim(token: unknown, scope: DelegatedDecisionScope): boolean {
      prune()
      if (typeof token !== 'string') return false
      const entry = entries.get(token)
      if (!entry) return false
      entries.delete(token)
      return valid(scope) && keys.every(key => scope[key] === entry.scope[key])
    },
    close() {
      closed = true
      entries.clear()
    },
  }
}
