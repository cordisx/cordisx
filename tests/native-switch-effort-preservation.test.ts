import { expect, it, vi } from 'vitest'
import { switchNativeThread } from '../packages/cli/assets/launcher/native-thread-switch.mjs'

it.each(['high', 'low'])(
  'preserves persisted %s while reattaching the identical native pair',
  async reasoningEffort => {
    const nativeCall = vi.fn(async (method, params) => {
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'thread',
            modelProvider: 'aiden',
            model: 'gpt-6.1-sol',
            reasoningEffort,
            status: { type: 'idle' },
          },
        }
      }
      if (method === 'thread/resume') {
        return { thread: { id: 'thread', status: { type: 'idle' } }, modelProvider: 'aiden', model: 'gpt-6.1-sol' }
      }
    })
    expect(
      await switchNativeThread({ threadId: 'thread', providerId: 'aiden', model: 'gpt-6.1-sol', config: {} }, {
        nativeCall,
        controlCall: vi.fn(),
        current: () => true,
      }),
    ).toEqual({ ok: true })
    expect(nativeCall).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ reasoningEffort }))
  },
)

it('does not borrow old-model effort for a different model', async () => {
  const nativeCall = vi.fn(async (method, params) =>
    method === 'thread/read'
      ? { thread: { id: 'thread', modelProvider: 'aiden', model: 'gpt-6.1-sol', reasoningEffort: 'high' } }
      : { thread: { id: 'thread', status: { type: 'idle' } }, modelProvider: 'aiden', model: 'gpt-6-astra' }
  )
  await switchNativeThread({ threadId: 'thread', providerId: 'aiden', model: 'gpt-6-astra', config: {} }, {
    nativeCall,
    controlCall: vi.fn(),
    current: () => true,
  })
  expect(nativeCall.mock.calls.find(([method]) => method === 'thread/resume')![1]).not.toHaveProperty('reasoningEffort')
})
