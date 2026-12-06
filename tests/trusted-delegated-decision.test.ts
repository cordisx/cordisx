import { expect, it } from 'vitest'
import {
  createTrustedDelegatedDecisions,
  type DelegatedDecisionScope,
} from '../packages/cli/src/launcher/trusted-delegated-decision.js'

const scope: DelegatedDecisionScope = {
  source: 'source',
  turn: 'turn',
  call: 'call',
  target: 'target',
  operationId: 'operation',
  provider: 'provider',
  model: 'model',
  providerRevision: 'revision',
  inputDigest: 'a'.repeat(64),
}

it('accepts one exact Host-verified decision and rejects replays and changed scope', () => {
  let issue!: (scope: DelegatedDecisionScope, lifetime: number) => string | undefined
  const verifier = createTrustedDelegatedDecisions(value => {
    issue = value
  })
  const token = issue(scope, 1000)
  expect(token).toMatch(/^[a-f0-9]{64}$/u)
  expect(verifier.claim(token, scope)).toBe(true)
  expect(verifier.claim(token, scope)).toBe(false)
  for (
    const key of [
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
  ) {
    const next = issue(scope, 1000)
    expect(verifier.claim(next, { ...scope, [key]: key === 'inputDigest' ? 'b'.repeat(64) : 'changed' })).toBe(false)
    expect(verifier.claim(next, scope)).toBe(false)
  }
})

it('expires, bounds, and clears receipts without trusting a caller-supplied boolean', () => {
  let issue!: (scope: DelegatedDecisionScope, lifetime: number) => string | undefined
  let time = 1000
  const verifier = createTrustedDelegatedDecisions(value => {
    issue = value
  }, () => time)
  expect(issue({ ...scope, inputDigest: 'not-a-digest' }, 1000)).toBeUndefined()
  expect(issue(scope, 60_001)).toBeUndefined()
  const expired = issue(scope, 1000)
  time += 1000
  expect(verifier.claim(expired, scope)).toBe(false)
  const closed = issue(scope, 1000)
  verifier.close()
  expect(verifier.claim(closed, scope)).toBe(false)
  expect(issue(scope, 1000)).toBeUndefined()
  expect(verifier.claim(true, scope)).toBe(false)
})
