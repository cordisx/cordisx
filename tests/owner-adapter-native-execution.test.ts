import { describe, expect, it, vi } from 'vitest'
import { createOwnerAdapterNativeExecution } from '../packages/cli/src/cli/owner-adapter-native-execution.js'
import type { OwnerAdapterManagementContext } from '../packages/cli/src/cli/owner-adapter-sessions.js'

function context(rendererId: string, controller = new AbortController()): OwnerAdapterManagementContext {
  return {
    rendererId,
    signal: controller.signal,
    secret: 'fixture',
    current: () => !controller.signal.aborted,
    live: () => !controller.signal.aborted,
  }
}

describe('attached native execution authority', () => {
  it('binds a capture to the originating adapter and forwards only execution fields', async () => {
    const executionControl = vi.fn(async (value: Record<string, unknown>) =>
      value.type === 'execution-prepare' ? { fields: { sandbox: 'read-only' }, captureId: 'capture' } : undefined
    )
    const owner = { executionControl }
    const call = createOwnerAdapterNativeExecution({ owner: () => owner })
    const first = context('first'), second = context('second')
    expect(
      await call({
        type: 'execution-prepare',
        method: 'turn/start',
        params: { threadId: 'fixture', input: [{ text: 'private message' }], sandboxPolicy: { type: 'readOnly' } },
      }, first),
    ).toEqual({ fields: { sandbox: 'read-only' }, captureId: 'capture' })
    expect(JSON.stringify(executionControl.mock.calls)).not.toContain('private message')
    await expect(call({ type: 'execution-complete', captureId: 'capture', accepted: true }, second)).rejects.toThrow(
      'EXECUTION_CAPTURE_UNAVAILABLE',
    )
    await call({
      type: 'execution-complete',
      captureId: 'capture',
      accepted: true,
      result: { turn: { id: 'turn', output: 'private result' }, thread: { id: 'fixture', turns: ['private'] } },
    }, first)
    expect(executionControl).toHaveBeenLastCalledWith({
      type: 'execution-complete',
      captureId: 'capture',
      accepted: true,
      result: { turn: { id: 'turn' }, thread: { id: 'fixture' } },
    })
    await expect(call({ type: 'execution-complete', captureId: 'capture', accepted: true }, first)).rejects.toThrow(
      'EXECUTION_CAPTURE_UNAVAILABLE',
    )
  })

  it('records an uncertain result when the authenticated adapter disconnects with a capture', async () => {
    const executionControl = vi.fn(async (value: Record<string, unknown>) =>
      value.type === 'execution-prepare' ? { fields: {}, captureId: 'capture' } : undefined
    )
    const owner = { executionControl }, controller = new AbortController()
    const call = createOwnerAdapterNativeExecution({ owner: () => owner })
    await call(
      { type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } },
      context('first', controller),
    )
    controller.abort()
    await vi.waitFor(() =>
      expect(executionControl).toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'capture' })
    )
  })

  it('never completes an old capture on a replacement service generation', async () => {
    const oldControl = vi.fn(async (value: Record<string, unknown>) =>
      value.type === 'execution-prepare' ? { fields: {}, captureId: 'capture' } : undefined
    )
    const nextControl = vi.fn(async () => undefined)
    const old = { executionControl: oldControl }, next = { executionControl: nextControl }
    let owner = old
    const controller = new AbortController()
    const call = createOwnerAdapterNativeExecution({ owner: () => owner })
    const first = context('first', controller)
    await call({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }, first)
    owner = next
    await expect(call({ type: 'execution-complete', captureId: 'capture', accepted: true }, first)).rejects.toThrow(
      'EXECUTION_CAPTURE_UNAVAILABLE',
    )
    expect(nextControl).not.toHaveBeenCalled()
    expect(oldControl).toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'capture' })
    controller.abort()
    await vi.waitFor(() =>
      expect(oldControl).toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'capture' })
    )
  })

  it('reconnects the same authenticated adapter to a replacement owner after all captures settle', async () => {
    const oldControl = vi.fn(async () => undefined)
    const nextControl = vi.fn(async (value: Record<string, unknown>) =>
      value.type === 'execution-prepare' ? { fields: {}, captureId: 'new-capture' } : undefined
    )
    let owner = { executionControl: oldControl }
    const call = createOwnerAdapterNativeExecution({ owner: () => owner })
    const first = context('first')
    await call({ type: 'execution-observed', threadId: 'fixture', settings: {} }, first)
    owner = { executionControl: nextControl }
    await expect(call({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }, first))
      .resolves.toEqual({ fields: {}, captureId: 'new-capture' })
    await call({ type: 'execution-complete', captureId: 'new-capture', accepted: true }, first)
    expect(nextControl).toHaveBeenCalledTimes(2)
  })

  it('records an old uncertain capture once before concurrent requests use the replacement owner', async () => {
    const oldControl = vi.fn(async (value: Record<string, unknown>) =>
      value.type === 'execution-prepare' ? { fields: {}, captureId: 'old-capture' } : undefined
    )
    const nextControl = vi.fn(async () => ({ fields: {} }))
    let owner = { executionControl: oldControl }
    const call = createOwnerAdapterNativeExecution({ owner: () => owner })
    const first = context('first')
    await call({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'old' } }, first)
    owner = { executionControl: nextControl }
    await Promise.all([
      call({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'new-a' } }, first),
      call({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'new-b' } }, first),
    ])
    expect(oldControl.mock.calls.filter(([value]) => value.type === 'execution-uncertain')).toHaveLength(1)
    expect(nextControl).toHaveBeenCalledTimes(2)
  })
})
