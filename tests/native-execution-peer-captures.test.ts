import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createNativeExecutionPeerCaptures } from '../packages/cli/src/launcher/native-execution-peer-captures.js'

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
    expect(call.mock.calls.filter(([value]) => value.type === scenario.expected)).toHaveLength(0)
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
    value.type === 'execution-prepare' ? { captureId: 'synthetic-capture' } : undefined
  )
  const peer = createNativeExecutionPeerCaptures(call, identity)
  await peer.bind(12345, true)
  await peer.execute({ type: 'execution-prepare' }, async (_result, mark) => {
    mark()
  })
  peer.disconnect()
  await new Promise(resolve => setTimeout(resolve, 250))
  expect(call).not.toHaveBeenCalledWith({ type: 'execution-abandon', captureId: 'synthetic-capture' })
  expect(identity.status).toHaveBeenCalledWith(12345, 'original-start')
  state = 'dead' // The original identity is gone, including when the PID belongs to a newer process.
  await vi.waitFor(() =>
    expect(call).toHaveBeenCalledWith({
      type: 'execution-abandon',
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
