import { expect, it, vi } from 'vitest'
import { forwardWithExecutionLease } from '../packages/cli/assets/launcher/native-execution-forward.mjs'
import { harness } from './fixtures/native-intermediary-harness.js'

it('marks a dispatched write uncertain rather than abandoning its lease', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
  }
  const send = vi.fn(async () => {
    throw new Error('write failed')
  })
  await expect(forwardWithExecutionLease(chat, send, async (tracking: {
    track(id: string, capture: string): Promise<void>
    send(value: unknown): Promise<void>
  }) => {
    await tracking.track('request', 'capture')
    await tracking.send({ method: 'turn/start' })
  })).rejects.toThrow('write failed')
  expect(chat.uncertain).toHaveBeenCalledWith('request')
  expect(chat.abandon).not.toHaveBeenCalled()
})

it('abandons a prepared execution if admission rejects before the native write', async () => {
  const h = await harness()
  const abandon = vi.fn(async () => {})
  const complete = vi.fn(async () => {})
  h.server.bindChatExecution({
    prepare: async (_method: string, params: unknown) => ({ params, captureId: 'capture-fixture' }),
    abandon,
    complete,
  } as never)
  try {
    h.send({
      id: 'rejected-before-write',
      method: 'turn/start',
      params: { threadId: 'thread', config: { 'cordisx.operation_token': 'rejected-operation-token' } },
    })
    expect(JSON.parse(await h.read())).toMatchObject({ id: 'rejected-before-write', error: { code: -32000 } })
    await vi.waitFor(() => expect(abandon).toHaveBeenCalledWith('capture-fixture'))
    expect(complete).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})
