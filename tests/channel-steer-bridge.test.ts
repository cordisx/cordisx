import { describe, expect, it, vi } from 'vitest'
import { dispatchNativeBridgeRequest } from '../packages/cli/assets/launcher/native-bridge-methods.mjs'

describe('native insertion bridge', () => {
  it.each([true, false])('distinguishes a bound route rejection from an unknown write result (%s)', async known => {
    const write = vi.fn(async () => {})
    const nativeCall = vi.fn(async (_method, _params, _lease, _reserve, _source, beforeWrite) => {
      expect(await beforeWrite()).toBe(true)
      throw known
        ? Object.assign(new Error('route changed'), { code: 'NATIVE_ROUTE_CHANGED', nativeNotWritten: true })
        : new Error('write outcome unknown')
    })
    const ports = {
      object: value => value,
      logicalWriteFence: { owns: () => true },
      uncertainSwitches: new Map(),
      configuredOverrides: value => value,
      nativeCall,
      write,
      control: {},
      controlCall: async () => false,
      delegationEvidence: { claimSameOwner: async () => async () => true },
      stop: () => {},
    }
    dispatchNativeBridgeRequest({
      type: 'native-delegated-turn',
      id: 'request',
      method: 'turn/start',
      params: { threadId: 'session' },
    }, ports)
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    expect(write.mock.calls[0]![1]).toEqual(
      known
        ? { id: 'request', ok: true, value: { cordisxSendRejected: 'CX-SEND-PROVIDER' } }
        : { id: 'request', ok: false },
    )
  })
  it.each(['uncertain', 'switching', 'recovering'])('does not steer while provider state is %s', async state => {
    const write = vi.fn(async () => {})
    const nativeCall = vi.fn(async () => ({}))
    const ports = {
      object: value => value,
      logicalWriteFence: { owns: () => true },
      uncertainSwitches: new Map(state === 'uncertain' ? [['session', undefined]] : []),
      switching: new Set(state === 'switching' ? ['session'] : []),
      recoveringTurns: new Set(state === 'recovering' ? ['session'] : []),
      configuredOverrides: value => value,
      nativeCall,
      write,
      control: {},
      stop: () => {},
    }
    expect(dispatchNativeBridgeRequest({
      type: 'native-request',
      id: 'request',
      method: 'turn/steer',
      params: { threadId: 'session', expectedTurnId: 'turn-one' },
    }, ports)).toBe(true)
    expect(write).toHaveBeenCalledOnce()
    expect(nativeCall).not.toHaveBeenCalled()
  })
  it.each([
    [{ code: -32600, message: 'no active turn to steer' }, true],
    [{ code: -32600, message: 'expected active turn id `turn-one` but found `turn-two`' }, true],
    [{ code: -32600, message: 'some other native error' }, false],
    [undefined, false],
  ])('only classifies an explicit no-effect native response %#', async (nativeError, rejected) => {
    const write = vi.fn(async () => {})
    const error = Object.assign(new Error('failure'), nativeError ? { nativeError } : {})
    const ports = {
      object: value => value,
      logicalWriteFence: { owns: () => true },
      uncertainSwitches: new Map(),
      configuredOverrides: value => value,
      nativeCall: async () => {
        throw error
      },
      write,
      control: {},
      stop: () => {},
    }
    expect(dispatchNativeBridgeRequest({
      type: 'native-request',
      id: 'request',
      method: 'turn/steer',
      params: { threadId: 'session', expectedTurnId: 'turn-one' },
    }, ports)).toBe(true)
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    expect(write.mock.calls[0]![1]).toEqual(
      rejected
        ? { id: 'request', ok: true, value: { cordisxSteerRejected: true } }
        : { id: 'request', ok: false },
    )
  })
  it('reports an unsupported optional session method without claiming a mutation occurred', async () => {
    const write = vi.fn(async () => {})
    const ports = {
      object: value => value,
      logicalWriteFence: { owns: () => true },
      uncertainSwitches: new Map(),
      configuredOverrides: value => value,
      nativeCall: async () => {
        throw Object.assign(new Error('unsupported'), { nativeError: { code: -32601 } })
      },
      write,
      control: {},
      stop: () => {},
    }
    dispatchNativeBridgeRequest({
      type: 'native-request',
      id: 'request',
      method: 'thread/goal/set',
      params: { threadId: 'session' },
    }, ports)
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    expect(write.mock.calls[0]![1]).toEqual({ id: 'request', ok: true, value: { cordisxMethodUnavailable: true } })
  })
})
