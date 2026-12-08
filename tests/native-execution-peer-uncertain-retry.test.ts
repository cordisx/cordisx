import { expect, it, vi } from 'vitest'
import { createNativeExecutionPeerCaptures } from '../packages/cli/src/launcher/native-execution-peer-captures.js'

it('retains a detached pin and retries uncertainty after its owner becomes available', async () => {
  let available = false
  const identity = { start: vi.fn(async () => 'synthetic-start'), status: vi.fn(async () => 'dead' as const) }
  const call = vi.fn(async (value: Record<string, unknown>) => {
    if (value.type === 'execution-prepare') return { captureId: 'synthetic' }
    if (value.type === 'execution-queue-pin') return true
    if (value.type === 'execution-uncertain' && !available) throw new Error('synthetic owner unavailable')
    return true
  })
  const peer = createNativeExecutionPeerCaptures(call, identity)
  await peer.bind(1234, true)
  await peer.execute({ type: 'execution-prepare' }, async (_value, mark) => mark())
  await peer.execute({ type: 'execution-queue-pin', captureId: 'synthetic' }, async (_value, mark) => mark())
  peer.disconnect()
  await vi.waitFor(() =>
    expect(call.mock.calls.filter(([value]) => value.type === 'execution-uncertain')).toHaveLength(1)
  )
  expect(call.mock.calls.filter(([value]) => value.type === 'execution-abandon')).toHaveLength(0)
  available = true
  await vi.waitFor(
    () => expect(call.mock.calls.filter(([value]) => value.type === 'execution-uncertain')).toHaveLength(2),
    { timeout: 3_000 },
  )
  expect(call.mock.calls.filter(([value]) => value.type === 'execution-queue-pin')).toHaveLength(1)
})
