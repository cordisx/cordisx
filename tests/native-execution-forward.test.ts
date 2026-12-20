import { expect, it, vi } from 'vitest'
import { forwardWithExecutionLease } from '../packages/cli/assets/launcher/native-execution-forward.mjs'
import { executionSnapshot } from '../packages/cli/assets/launcher/native-execution-write.mjs'
import { nativeExecutionForwardError } from '../packages/cli/assets/launcher/native-provider-errors.mjs'
import { harness } from './fixtures/native-intermediary-harness.js'

it('retains only execution settings when recording a before-write snapshot', () => {
  expect(executionSnapshot({
    input: [{ type: 'text', text: 'synthetic-private-content' }],
    sandbox: 'read-only',
    config: { api_key: 'synthetic-secret', model_reasoning_effort: 'high' },
  })).toEqual({ sandbox: 'read-only', config: { model_reasoning_effort: 'high' } })
})

it('returns a stable pre-dispatch code when execution settings become unconfirmed before writing', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {}),
    pinQueue: vi.fn(async () => true),
    prepare: vi.fn(async () => {
      throw new Error('EXECUTION_STATE_UNCONFIRMED')
    }),
  }
  const written = vi.fn()
  let failure: unknown
  try {
    await forwardWithExecutionLease(
      chat,
      async (_message: unknown, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
        await beforeWrite()
        written()
      },
      async (tracking: any) => {
        await tracking.track('request', 'old-capture')
        await tracking.send({ id: 'request', method: 'turn/start', params: { threadId: 'thread', input: [] } })
      },
    )
  } catch (error) {
    failure = error
  }
  expect(nativeExecutionForwardError(failure)).toMatchObject({ data: { code: 'CX-SEND-EXECUTION-STATE' } })
  expect(written).not.toHaveBeenCalled()
  expect(chat.uncertain).not.toHaveBeenCalled()
})

it('preserves the final native input across a changed setting and before-write reprepare', async () => {
  const image = 'data:image/png;base64,c3ludGhldGlj'
  const input = [{ type: 'text', text: 'synthetic', text_elements: [] }, { type: 'image', url: image }]
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({
      params: { ...params, sandboxPolicy: { type: 'readOnly' } },
      captureId: 'new-capture',
    })),
    pinQueue: vi.fn(async () => true),
    unpinQueue: vi.fn(async () => {}),
  }
  const sent = vi.fn()
  await forwardWithExecutionLease(
    chat,
    async (message: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      expect(await beforeWrite()).toBe(true)
      sent(structuredClone(message))
    },
    async (tracking: any) => {
      await tracking.track('request', 'old-capture')
      await tracking.send(JSON.stringify({
        id: 'request',
        method: 'turn/start',
        params: {
          threadId: 'thread',
          model: 'fixture',
          input,
          sandboxPolicy: { type: 'dangerFullAccess' },
        },
      }))
    },
  )
  expect(sent).toHaveBeenCalledOnce()
  expect(sent.mock.calls[0]![0].params.input).toEqual(input)
  expect(sent.mock.calls[0]![0].params.sandboxPolicy).toEqual({ type: 'readOnly' })
  expect(chat.uncertain).not.toHaveBeenCalled()
})

it('reprepares a stale execution snapshot before writing and never repeats the native write', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {}),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({ params, captureId: 'new-capture' })),
    pinQueue: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
  }
  const sent = vi.fn()
  await forwardWithExecutionLease(
    chat,
    async (message: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      expect(await beforeWrite()).toBe(true)
      sent(message)
    },
    async (tracking: any) => {
      await tracking.track('request', 'old-capture')
      await tracking.send({ id: 'request', method: 'turn/start', params: { threadId: 'thread', input: [] } })
    },
  )
  expect(chat.prepare).toHaveBeenCalledTimes(2)
  expect(chat.pinQueue).toHaveBeenCalledTimes(2)
  expect(sent).toHaveBeenCalledOnce()
  expect(chat.uncertain).not.toHaveBeenCalled()
})

it('rejects a changed route before writing and abandons the prepared capture', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    pinQueue: vi.fn(async () => true),
    unpinQueue: vi.fn(async () => {}),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({
      params: { ...params, model: 'changed' },
      captureId: 'new-capture',
    })),
  }
  const sent = vi.fn()
  await expect(
    forwardWithExecutionLease(
      chat,
      async (message: unknown, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
        await beforeWrite()
        sent(message)
      },
      async (tracking: any) => {
        await tracking.track('request', 'old-capture')
        await tracking.send({
          id: 'request',
          method: 'turn/start',
          params: { threadId: 'thread', model: 'original', input: [] },
        })
      },
    ),
  ).rejects.toMatchObject({ code: 'EXECUTION_SETTINGS_NOT_WRITTEN' })
  expect(sent).not.toHaveBeenCalled()
  expect(chat.uncertain).not.toHaveBeenCalled()
  expect(chat.abandon).toHaveBeenCalledWith('request')
})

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

it('abandons a capture when the transport proves it rejected the bound frame before native write', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
  }
  await expect(forwardWithExecutionLease(
    chat,
    async () => {
      throw Object.assign(new Error('route changed'), { nativeNotWritten: true })
    },
    async (tracking: any) => {
      await tracking.track('request', 'capture')
      await tracking.send({ method: 'turn/steer' })
    },
  )).rejects.toThrow('route changed')
  expect(chat.abandon).toHaveBeenCalledWith('request')
  expect(chat.uncertain).not.toHaveBeenCalled()
})

it('releases the short write pin and keeps a failed native write uncertain without retry', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {}),
    pinQueue: vi.fn(async () => true),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({ params, captureId: 'new-capture' })),
  }
  const writes = vi.fn()
  await expect(
    forwardWithExecutionLease(
      chat,
      async (_message: unknown, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
        expect(await beforeWrite()).toBe(true)
        writes()
        throw new Error('synthetic native write failure')
      },
      async (tracking: any) => {
        await tracking.track('request', 'old-capture')
        await tracking.send({ id: 'request', method: 'turn/start', params: { threadId: 'thread', input: [] } })
      },
    ),
  ).rejects.toThrow('synthetic native write failure')
  expect(writes).toHaveBeenCalledOnce()
  expect(chat.unpinQueue).toHaveBeenCalledOnce()
  expect(chat.uncertain).toHaveBeenCalledOnce()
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

it('rechecks creation settings before writing a new thread when the owner changes', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({
      params: { sandbox: 'read-only', ...params },
      captureId: 'latest-capture',
    })),
    pinQueue: vi.fn(async () => true),
    unpinQueue: vi.fn(async () => {}),
  }
  const sent = vi.fn()
  await forwardWithExecutionLease(
    chat,
    async (message: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      expect(await beforeWrite()).toBe(true)
      sent(structuredClone(message))
    },
    async (tracking: any) => {
      await tracking.track('request', 'old-capture', { model: 'fixture' }, {
        model: 'fixture',
        sandbox: 'danger-full-access',
      })
      await tracking.send({
        id: 'request',
        method: 'thread/start',
        params: { model: 'fixture', sandbox: 'danger-full-access' },
      })
    },
  )
  expect(chat.prepare).toHaveBeenCalledOnce()
  expect(sent).toHaveBeenCalledOnce()
  expect(sent.mock.calls[0]![0].params.sandbox).toBe('read-only')
})

it.each(['original', 'later'] as const)(
  'preserves a concrete %s native creation choice while refreshing Host defaults',
  async origin => {
    const chat = {
      track: vi.fn(),
      abandon: vi.fn(async () => {}),
      abandonCapture: vi.fn(async () => {}),
      uncertain: vi.fn(async () => {}),
      pinQueue: vi.fn(async () => true),
      unpinQueue: vi.fn(async () => {}),
      prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({
        params: { sandbox: 'read-only', ...params },
        captureId: 'new-capture',
      })),
    }
    const original = origin === 'original' ? { model: 'fixture', sandbox: 'danger-full-access' } : { model: 'fixture' }
    const previous = origin === 'original' ? original : { model: 'fixture', sandbox: 'read-only' }
    let output: any
    await forwardWithExecutionLease(
      chat,
      async (message: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
        expect(await beforeWrite()).toBe(true)
        output = structuredClone(message)
      },
      async (tracking: any) => {
        await tracking.track('request', 'old-capture', original, previous)
        await tracking.send({
          id: 'request',
          method: 'thread/start',
          params: { model: 'fixture', sandbox: 'danger-full-access' },
        })
      },
    )
    expect(output.params.sandbox).toBe('danger-full-access')
  },
)

it('reprepares resume settings before the single native write and retains opaque parameters', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({
      params: { ...params, approvalPolicy: 'on-request' },
      captureId: 'new-capture',
    })),
    pinQueue: vi.fn(async () => true),
    unpinQueue: vi.fn(async () => {}),
  }
  const native = vi.fn()
  const original = { threadId: 'fixture', approvalPolicy: 'never', config: { other: 'synthetic' } }
  await forwardWithExecutionLease(
    chat,
    async (value: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      expect(await beforeWrite()).toBe(true)
      native(structuredClone(value))
    },
    async (tracking: any) => {
      await tracking.track('resume', 'old-capture', original, original)
      await tracking.send({ id: 'resume', method: 'thread/resume', params: original })
    },
  )
  expect(chat.prepare).toHaveBeenCalledWith('thread/resume', original)
  expect(chat.pinQueue).toHaveBeenCalledOnce()
  expect(chat.unpinQueue).toHaveBeenCalledOnce()
  expect(native).toHaveBeenCalledOnce()
  expect(native.mock.calls[0]![0]).toMatchObject({
    id: 'resume',
    params: {
      threadId: 'fixture',
      approvalPolicy: 'on-request',
      config: { other: 'synthetic' },
    },
  })
  expect(chat.uncertain).not.toHaveBeenCalled()
})

it('does not replay a resume whose native write outcome is unknown', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {}),
    pinQueue: vi.fn(async () => true),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({ params, captureId: 'new' })),
  }
  const write = vi.fn(
    async (_value: unknown, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      await beforeWrite()
      throw new Error('synthetic write result unknown')
    },
  )
  await expect(forwardWithExecutionLease(chat, write, async (tracking: any) => {
    await tracking.track('resume', 'old')
    await tracking.send({ id: 'resume', method: 'thread/resume', params: { threadId: 'fixture' } })
  })).rejects.toThrow('synthetic write result unknown')
  expect(write).toHaveBeenCalledOnce()
  expect(chat.uncertain).toHaveBeenCalledOnce()
  expect(chat.unpinQueue).toHaveBeenCalledOnce()
})

it('fails open before write when prepareExecutionWrite hits transient owner unavailability', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {}),
    pinQueue: vi.fn(async () => true),
    prepare: vi.fn(async () => {
      throw new Error('EXECUTION_OWNER_UNAVAILABLE')
    }),
  }
  const sent = vi.fn()
  await forwardWithExecutionLease(
    chat,
    async (message: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      expect(await beforeWrite()).toBe(true)
      sent(structuredClone(message))
    },
    async (tracking: any) => {
      await tracking.track('request', 'old-capture')
      await tracking.send({
        id: 'request',
        method: 'turn/start',
        params: { threadId: 'thread', input: [{ type: 'text', text: 'synthetic' }] },
      })
    },
  )
  expect(sent).toHaveBeenCalledOnce()
  expect(sent.mock.calls[0]![0].params.input).toEqual([{ type: 'text', text: 'synthetic' }])
  expect(chat.abandon).toHaveBeenCalledWith('request')
  expect(chat.uncertain).not.toHaveBeenCalled()
})

it('fails open before write when prepare returns no captureId and when unpinQueue fails after write', async () => {
  const chat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {
      throw new Error('Native control unavailable')
    }),
    pinQueue: vi.fn(async () => false),
    prepare: vi.fn(async (_method: string, params: Record<string, unknown>) => ({ params })),
  }
  const sent = vi.fn()
  await forwardWithExecutionLease(
    chat,
    async (message: any, _lease: unknown, _source: unknown, beforeWrite: () => Promise<boolean>) => {
      expect(await beforeWrite()).toBe(true)
      sent(structuredClone(message))
    },
    async (tracking: any) => {
      await tracking.track('request', 'old-capture')
      await tracking.send({ id: 'request', method: 'turn/start', params: { threadId: 'thread', input: [] } })
    },
  )
  expect(sent).toHaveBeenCalledOnce()
  expect(chat.pinQueue).not.toHaveBeenCalled()

  const pinFailChat = {
    track: vi.fn(),
    abandon: vi.fn(async () => {}),
    abandonCapture: vi.fn(async () => {}),
    uncertain: vi.fn(async () => {}),
    unpinQueue: vi.fn(async () => {
      throw new Error('Native control unavailable')
    }),
    pinQueue: vi.fn(async () => {
      throw new Error('Native control unavailable')
    }),
  }
  await forwardWithExecutionLease(
    pinFailChat,
    async () => {},
    async (tracking: any) => {
      await tracking.track('queue-req', 'queue-capture')
      expect(await tracking.pinQueue()).toBe(true)
      await tracking.unpinQueue()
    },
  )
  expect(pinFailChat.abandon).toHaveBeenCalledWith('queue-req')
})
