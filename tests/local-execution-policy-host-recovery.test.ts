import { expect, it, vi } from 'vitest'
import type {
  CordisXPlatformResult,
  CordisXSessionProjection,
  CordisXTaskControlOutcome,
} from '../packages/cli/src/platform-contracts.js'
import { recoverLocalExecutionPolicy } from '../packages/cli/src/providers/local-execution-policy-recovery.js'
import { normalizeRuntimeApprovalAction, runtimeReviewWrite } from '../packages/cli/src/runtime-approval-proof.js'

const session = { providerId: 'synthetic-provider', remoteSessionId: 'synthetic-session' }
const policy = {
  contract: 'cordisx.platform-execution-policy/v1',
  schemaVersion: 1,
  access: 'observed',
  scope: 'read-only',
  approval: 'on-request',
} as const
const dormant = {
  ref: session,
  state: 'active',
  connectionState: 'resume-required',
  executionPolicyRecovery: 'resume-to-observe-v1',
  turns: [],
} as unknown as CordisXSessionProjection
const observed = {
  ...dormant,
  connectionState: undefined,
  executionPolicyRecovery: undefined,
  executionPolicy: policy,
} as CordisXSessionProjection
const success = (value: CordisXSessionProjection): CordisXPlatformResult<CordisXSessionProjection> => ({
  ok: true,
  value,
})
const resumed = {
  ok: true,
  value: { action: 'continue', session: { ref: session } },
} as unknown as CordisXPlatformResult<CordisXTaskControlOutcome>

it('recovers only the displayed exact session once and returns the observed policy', async () => {
  const read = vi.fn().mockResolvedValueOnce(success(dormant)).mockResolvedValueOnce(success(observed))
  const resume = vi.fn(async (beforeEffect: () => boolean) => {
    expect(beforeEffect()).toBe(true)
    return resumed
  })
  const result = await recoverLocalExecutionPolicy({
    session,
    current: () => true,
    actor: new AbortController().signal,
    read,
    resume,
  })
  expect(result).toEqual({ status: 'recovered', session, policy })
  expect(resume).toHaveBeenCalledOnce()
  expect(read).toHaveBeenCalledTimes(2)
})

it('uses an existing observation without resuming', async () => {
  const resume = vi.fn()
  expect(
    await recoverLocalExecutionPolicy({
      session,
      current: () => true,
      actor: new AbortController().signal,
      read: async () => success(observed),
      resume,
    }),
  ).toEqual({ status: 'recovered', session, policy })
  expect(resume).not.toHaveBeenCalled()
})

it.each([
  { ...dormant, ref: { ...session, remoteSessionId: 'other' } },
  { ...dormant, state: 'archived' },
  { ...dormant, executionPolicyRecovery: undefined },
  { ...dormant, connectionState: 'connected' },
  { ...dormant, turns: [{ state: 'in-progress' }] },
  { ...dormant, turns: [{ state: 'unknown' }] },
])('does not resume an ineligible or different session', async candidate => {
  const resume = vi.fn()
  const result = await recoverLocalExecutionPolicy({
    session,
    current: () => true,
    actor: new AbortController().signal,
    read: async () => success(candidate as CordisXSessionProjection),
    resume,
  })
  expect(result).toEqual({ status: 'unavailable' })
  expect(resume).not.toHaveBeenCalled()
})

it('does not retry an unknown dispatched result', async () => {
  const resume = vi.fn(async (beforeEffect: () => boolean) => {
    expect(beforeEffect()).toBe(true)
    throw Error('synthetic failure')
  })
  const result = await recoverLocalExecutionPolicy({
    session,
    current: () => true,
    actor: new AbortController().signal,
    read: async () => success(dormant),
    resume,
  })
  expect(result).toEqual({ status: 'unconfirmed' })
  expect(resume).toHaveBeenCalledOnce()
})

it('treats recovery as an exact Host-reviewed write, not a general task-control grant', () => {
  const action = normalizeRuntimeApprovalAction({ kind: 'recover-session-execution-v1', session })
  expect(runtimeReviewWrite(action)).toBe(true)
  expect(action).toEqual({ kind: 'recover-session-execution-v1', session })
  expect(() => normalizeRuntimeApprovalAction({ kind: 'recover-session-execution-v1', session, action: 'delete' }))
    .toThrow()
})
