import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import {
  createNativeExecutionCaptureRegistry,
  createNativeExecutionPeerCaptures,
} from '../packages/cli/src/launcher/native-execution-peer-captures.js'

it.each([
  { fence: true, pin: false, expected: 'execution-abandon' },
  { fence: true, pin: true, expected: 'execution-uncertain' },
  { fence: false, pin: false, expected: 'execution-uncertain' },
])('waits for the bound process to exit before retiring its $expected capture', async scenario => {
  const child = spawn('/bin/sleep', ['30'])
  const close = once(child, 'exit')
  const call = vi.fn(async (value: Record<string, unknown>) => {
    if (value.type === 'execution-prepare') return { captureId: 'synthetic-capture' }
    if (value.type === 'execution-queue-pin') return true
    return undefined
  })
  const peer = createNativeExecutionPeerCaptures(call)
  try {
    await peer.bind(child.pid!, scenario.fence)
    await peer.execute({ type: 'execution-prepare' }, async (_result, mark) => {
      mark()
    })
    if (scenario.pin) {
      await peer.execute({ type: 'execution-queue-pin', captureId: 'synthetic-capture' }, async (_result, mark) => {
        mark()
      })
    }
    peer.disconnect()
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(call.mock.calls.filter(([value]) => value.type === scenario.expected))
      .toHaveLength(scenario.fence && !scenario.pin ? 1 : 0)
    child.kill('SIGTERM')
    await close
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith({
        type: scenario.expected,
        captureId: 'synthetic-capture',
      }), { timeout: 5_000 })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await close
  }
})

it('retains the original start identity across unknown status and PID reuse', async () => {
  let state: 'unknown' | 'dead' = 'unknown'
  const identity = {
    start: vi.fn(async () => 'original-start'),
    status: vi.fn(async (_pid: number, _start: string) => state),
  }
  const call = vi.fn(async (value: Record<string, unknown>) =>
    value.type === 'execution-prepare'
      ? { captureId: 'synthetic-capture' }
      : value.type === 'execution-queue-pin'
      ? true
      : undefined
  )
  const peer = createNativeExecutionPeerCaptures(call, identity)
  await peer.bind(12345, true)
  await peer.execute({ type: 'execution-prepare' }, async (_result, mark) => {
    mark()
  })
  await peer.execute({ type: 'execution-queue-pin', captureId: 'synthetic-capture' }, async (_result, mark) => mark())
  peer.disconnect()
  await new Promise(resolve => setTimeout(resolve, 250))
  expect(call).not.toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'synthetic-capture' })
  expect(identity.status).toHaveBeenCalledWith(12345, 'original-start')
  state = 'dead' // The original identity is gone, including when the PID belongs to a newer process.
  await vi.waitFor(() =>
    expect(call).toHaveBeenCalledWith({
      type: 'execution-uncertain',
      captureId: 'synthetic-capture',
    }), { timeout: 5_000 })
})

it('does not reclassify a completed capture when its peer later exits', async () => {
  const child = spawn('/bin/sleep', ['30']), exited = once(child, 'exit')
  const call = vi.fn(async (value: Record<string, unknown>) =>
    value.type === 'execution-prepare' ? { captureId: 'synthetic-capture' } : true
  )
  const peer = createNativeExecutionPeerCaptures(call)
  try {
    await peer.bind(child.pid!, true)
    await peer.execute({ type: 'execution-prepare' }, async (_result, mark) => {
      mark()
    })
    await peer.execute({ type: 'execution-queue-pin', captureId: 'synthetic-capture' }, async (_result, mark) => {
      mark()
    })
    await peer.execute({ type: 'execution-complete', captureId: 'synthetic-capture' }, async (_result, mark) => {
      mark()
    })
    peer.disconnect()
    child.kill('SIGTERM')
    await exited
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(call).not.toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'synthetic-capture' })
    expect(call).not.toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'synthetic-capture' })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }
})

it('does not release a detached pin through a new connection from the same live process', async () => {
  const registry = createNativeExecutionCaptureRegistry()
  let status: 'alive' | 'dead' = 'alive'
  const identity = { start: vi.fn(async () => 'same-start'), status: vi.fn(async () => status) }
  const call = vi.fn(async (value: Record<string, unknown>) =>
    value.type === 'execution-prepare' ? { captureId: 'pinned' } : true
  )
  const old = createNativeExecutionPeerCaptures(call, identity, registry)
  const next = createNativeExecutionPeerCaptures(call, identity, registry)
  await old.bind(1234, true)
  await old.execute({ type: 'execution-prepare' }, async (_value, mark) => mark())
  await old.execute({ type: 'execution-queue-pin', captureId: 'pinned' }, async (_value, mark) => mark())
  old.disconnect()
  await next.bind(1234, true)
  await expect(next.execute({ type: 'execution-queue-pin', captureId: 'pinned' }, async () => {})).rejects.toThrow()
  await expect(next.execute({ type: 'execution-abandon', captureId: 'pinned' }, async () => {})).rejects.toThrow()
  await expect(next.execute({ type: 'execution-queue-unpin', captureId: 'pinned' }, async () => {})).rejects.toThrow()
  await expect(next.execute({ type: 'execution-uncertain', captureId: 'pinned' }, async () => {})).rejects.toThrow()
  expect(call.mock.calls.filter(([value]) => value.type === 'execution-queue-pin')).toHaveLength(1)
  expect(call.mock.calls.filter(([value]) => value.type === 'execution-uncertain')).toHaveLength(0)
  next.disconnect()
  status = 'dead'
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'pinned' }), {
    timeout: 3_000,
  })
})

it('does not hand a detached pin to another PID or reused PID', async () => {
  const registry = createNativeExecutionCaptureRegistry()
  let started = 'old-start'
  let status: 'alive' | 'dead' = 'alive'
  const identity = { start: vi.fn(async () => started), status: vi.fn(async () => status) }
  const call = vi.fn(async (value: Record<string, unknown>) =>
    value.type === 'execution-prepare' ? { captureId: 'pinned' } : true
  )
  const old = createNativeExecutionPeerCaptures(call, identity, registry)
  await old.bind(1234, true)
  await old.execute({ type: 'execution-prepare' }, async (_value, mark) => mark())
  await old.execute({ type: 'execution-queue-pin', captureId: 'pinned' }, async (_value, mark) => mark())
  old.disconnect()
  const other = createNativeExecutionPeerCaptures(call, identity, registry)
  await other.bind(5678, true)
  await expect(other.execute({ type: 'execution-uncertain', captureId: 'pinned' }, async () => {})).rejects.toThrow()
  started = 'reused-start'
  const reused = createNativeExecutionPeerCaptures(call, identity, registry)
  await reused.bind(1234, true)
  await expect(reused.execute({ type: 'execution-uncertain', captureId: 'pinned' }, async () => {})).rejects.toThrow()
  expect(call.mock.calls.filter(([value]) => value.type === 'execution-uncertain')).toHaveLength(0)
  other.disconnect()
  reused.disconnect()
  status = 'dead'
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'pinned' }), {
    timeout: 3_000,
  })
})

it.each([false, true])(
  'handles disconnect while a pin response is in flight (reply attempted: %s)',
  async replyAttempted => {
    const registry = createNativeExecutionCaptureRegistry()
    let state: 'alive' | 'dead' = 'alive'
    const identity = { start: vi.fn(async () => 'start'), status: vi.fn(async () => state) }
    const pin = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const call = vi.fn(async (value: Record<string, unknown>) => {
      if (value.type === 'execution-prepare') return { captureId: 'pending' }
      if (value.type === 'execution-queue-pin') {
        entered.resolve()
        await pin.promise
        return true
      }
      return true
    })
    const peer = createNativeExecutionPeerCaptures(call, identity, registry)
    await peer.bind(1234, true)
    await peer.execute({ type: 'execution-prepare' }, async (_value, mark) => mark())
    const pending = peer.execute({ type: 'execution-queue-pin', captureId: 'pending' }, async (_value, mark) => {
      if (replyAttempted) mark()
      throw new Error('synthetic disconnect')
    }).catch(() => undefined)
    await entered.promise
    peer.disconnect()
    pin.resolve()
    await pending
    if (replyAttempted) {
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(call).not.toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'pending' })
      state = 'dead'
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'pending' }), {
        timeout: 3_000,
      })
    } else {
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'pending' }))
      expect(call).not.toHaveBeenCalledWith({ type: 'execution-uncertain', captureId: 'pending' })
    }
  },
)

it('retires another undispatched capture while one pin call is still waiting', async () => {
  const registry = createNativeExecutionCaptureRegistry()
  const identity = { start: vi.fn(async () => 'start'), status: vi.fn(async () => 'alive' as const) }
  const pin = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
  let index = 0
  const call = vi.fn(async (value: Record<string, unknown>) => {
    if (value.type === 'execution-prepare') return { captureId: `synthetic-${++index}` }
    if (value.type === 'execution-queue-pin') {
      entered.resolve()
      await pin.promise
      return true
    }
    return true
  })
  const peer = createNativeExecutionPeerCaptures(call, identity, registry)
  await peer.bind(1234, true)
  await peer.execute({ type: 'execution-prepare' }, async (_value, mark) => mark())
  await peer.execute({ type: 'execution-prepare' }, async (_value, mark) => mark())
  const pending = peer.execute({ type: 'execution-queue-pin', captureId: 'synthetic-1' }, async () => {
    throw new Error('synthetic disconnected reply')
  }).catch(() => undefined)
  await entered.promise
  peer.disconnect()
  try {
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'synthetic-2' }), {
      timeout: 2_500,
    })
    expect(call).not.toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'synthetic-1' })
  } finally {
    pin.resolve()
    await pending
  }
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'synthetic-1' }), {
    timeout: 2_500,
  })
})
