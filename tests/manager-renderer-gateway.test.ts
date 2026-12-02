import { expect, it, vi } from 'vitest'
import { createManagerRendererGatewayAuthenticator } from '../packages/cli/src/cli/manager-renderer-gateway.js'
import { effectiveConfigFingerprint, type SupervisorState } from '../packages/cli/src/cli/supervisor-state.js'

it('authenticates the owner independently of the selected Manager deployment', async () => {
  const ownerFingerprint = effectiveConfigFingerprint({ appId: 'codex', generation: 'owner-1' })
  let state: SupervisorState = {
    schemaVersion: 1,
    appId: 'manager',
    profileId: 'fixture',
    phase: 'ready',
    pid: 42,
    processStartedAt: 'fixture-start',
    instanceToken: 'a'.repeat(64),
    createdAt: 'fixture',
    version: 'fixture',
    effectiveConfig: effectiveConfigFingerprint({ appId: 'codex', generation: 'owner-1', deployment: 'revision' }),
    managerOwnerFingerprint: ownerFingerprint,
  }
  const proof = { pid: state.pid, processStartedAt: state.processStartedAt, instanceToken: state.instanceToken }
  const authenticate = createManagerRendererGatewayAuthenticator({
    homeDir: '/fixture',
    profileId: 'fixture',
    ownerAppId: 'codex',
    ownerGeneration: 'owner-1',
    readState: async () => ({ status: 'valid', state }),
    identify: async () => 'alive',
    ping: async () => true,
  })
  expect(await authenticate(proof)).toBe(true)
  state = { ...state, managerOwnerFingerprint: 'b'.repeat(64) }
  expect(await authenticate(proof)).toBe(false)
  state = { ...state, effectiveConfig: ownerFingerprint }
  expect(await authenticate(proof)).toBe(false)
  state = { ...state, effectiveConfig: ownerFingerprint, managerOwnerFingerprint: undefined }
  expect(await authenticate(proof)).toBe(true)
})

it('reuses only a verified in-process identity while rechecking gateway state and control', async () => {
  const fingerprint = effectiveConfigFingerprint({ appId: 'codex', generation: 'owner-1' })
  let state: SupervisorState = {
    schemaVersion: 1,
    appId: 'manager',
    profileId: 'fixture',
    phase: 'ready',
    pid: process.pid,
    processStartedAt: 'fixture-start',
    instanceToken: 'a'.repeat(64),
    createdAt: 'fixture',
    version: 'fixture',
    effectiveConfig: fingerprint,
  }
  const proof = { pid: state.pid, processStartedAt: state.processStartedAt, instanceToken: state.instanceToken }
  const identify = vi.fn(async () => 'alive' as const)
  const ping = vi.fn(async () => true)
  const authenticate = createManagerRendererGatewayAuthenticator({
    homeDir: '/fixture',
    profileId: 'fixture',
    ownerAppId: 'codex',
    ownerGeneration: 'owner-1',
    readState: async () => ({ status: 'valid', state }),
    identify,
    ping,
  })
  expect(await authenticate(proof)).toBe(true)
  expect(await authenticate(proof)).toBe(true)
  expect(identify).toHaveBeenCalledTimes(1)
  expect(ping).toHaveBeenCalledTimes(2)
  state = { ...state, instanceToken: 'b'.repeat(64) }
  expect(await authenticate(proof)).toBe(false)
  expect(ping).toHaveBeenCalledTimes(2)
  const replacement = { ...proof, instanceToken: state.instanceToken }
  ping.mockResolvedValueOnce(false)
  expect(await authenticate(replacement)).toBe(false)
  expect(await authenticate(replacement)).toBe(true)
  expect(identify).toHaveBeenCalledTimes(1)
  // Even with a cached self identity, an owner change while the control
  // socket is being checked must invalidate the in-flight request.
  ping.mockImplementationOnce(async () => {
    state = { ...state, instanceToken: 'c'.repeat(64) }
    return true
  })
  expect(await authenticate(replacement)).toBe(false)
})

it('shares an in-flight self check, retries an unknown result, and never caches other processes', async () => {
  const fingerprint = effectiveConfigFingerprint({ appId: 'codex', generation: 'owner-1' })
  let state: SupervisorState = {
    schemaVersion: 1,
    appId: 'manager',
    profileId: 'fixture',
    phase: 'ready',
    pid: process.pid,
    processStartedAt: 'fixture-start',
    instanceToken: 'a'.repeat(64),
    createdAt: 'fixture',
    version: 'fixture',
    effectiveConfig: fingerprint,
  }
  let finish!: (value: 'unknown') => void
  const pending = new Promise<'unknown'>(resolve => finish = resolve)
  const identify = vi.fn<(_pid: number, _startedAt: string) => Promise<'alive' | 'unknown'>>()
    .mockReturnValueOnce(pending)
    .mockResolvedValue('alive')
  const authenticate = createManagerRendererGatewayAuthenticator({
    homeDir: '/fixture',
    profileId: 'fixture',
    ownerAppId: 'codex',
    ownerGeneration: 'owner-1',
    readState: async () => ({ status: 'valid', state }),
    identify,
    ping: async () => true,
  })
  const proof = { pid: state.pid, processStartedAt: state.processStartedAt, instanceToken: state.instanceToken }
  const first = authenticate(proof)
  const second = authenticate(proof)
  await vi.waitFor(() => expect(identify).toHaveBeenCalledTimes(1))
  finish('unknown')
  expect(await Promise.all([first, second])).toEqual([false, false])
  expect(await authenticate(proof)).toBe(true)
  expect(identify).toHaveBeenCalledTimes(2)
  state = { ...state, pid: process.pid + 100_000 }
  const external = { ...proof, pid: state.pid }
  expect(await authenticate(external)).toBe(true)
  expect(await authenticate(external)).toBe(true)
  expect(identify).toHaveBeenCalledTimes(6)
})
