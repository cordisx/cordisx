import { expect, it, vi } from 'vitest'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'
import { composer } from './fixtures/native-model-provider-composer.js'

it('keeps a send while a same-thread baseline refresh has not yet registered its selection read', async () => {
  let hold = false
  let pending: Record<string, unknown> | undefined
  const h = await harness(
    request => {
      if (hold && request.method === 'thread/read') {
        pending = request
        return true
      }
    },
    undefined,
    undefined,
    true,
  )
  try {
    const current = await h.channel.selectionRead.mock.results.at(-1)!.value
    h.channel.selectionRead.mockResolvedValue(current)
    h.channel.submissionPrepare.mockResolvedValue({
      status: 'allow-original',
      operationToken: 'allowed-operation-token',
    })
    ;(h.trigger as any).__reactFiber$test.return.memoizedProps.model = 'stale-native-model'
    hold = true
    h.dom.window.dispatchEvent(new h.dom.window.Event('focus'))
    await vi.waitFor(() => expect(pending).toBeDefined())
    expect(h.transport.getSnapshot().available).toBe(false)
    const submit = (globalThis as any).__cordisxNativeSubmitHook
    const result = submit({
      target: 'local',
      thread: 'thread-1',
      response: false,
      followUp: 'local',
      followUpThread: 'thread-1',
      defaultAction: 'steer',
      promptOverride: false,
    })
    await settle()
    const preparedBeforeRead = h.channel.submissionPrepare.mock.calls.length
    hold = false
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: pending!.id,
        result: { thread: { id: 'thread-1', status: { type: 'idle' }, modelProvider: 'provider-a' } },
      },
    })
    await settle()
    expect(preparedBeforeRead).toBe(0)
    expect(await result).toEqual({ allow: true, operationToken: 'allowed-operation-token' })
    expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it.each(['failed', 'active', 'navigation', 'model-change', 'effort-change', 'fast-change'] as const)(
  'does not prepare the captured send when early baseline resolves as %s',
  async outcome => {
    let hold = false
    let pending: Record<string, unknown> | undefined
    const h = await harness(
      request => {
        if (hold && request.method === 'thread/read') {
          pending = request
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      const current = await h.channel.selectionRead.mock.results.at(-1)!.value
      h.channel.selectionRead.mockResolvedValue(current)
      h.channel.submissionPrepare.mockResolvedValue({
        status: 'allow-original',
        operationToken: 'allowed-operation-token',
      })
      ;(h.trigger as any).__reactFiber$test.return.memoizedProps.model = 'stale-native-model'
      hold = true
      h.dom.window.dispatchEvent(new h.dom.window.Event('focus'))
      await vi.waitFor(() => expect(pending).toBeDefined())
      const result = (globalThis as any).__cordisxNativeSubmitHook({
        target: 'local',
        thread: 'thread-1',
        response: false,
        followUp: 'local',
        followUpThread: 'thread-1',
        defaultAction: 'steer',
        promptOverride: false,
      })
      if (outcome === 'navigation') composer(h.dom.window.document, 'thread-2')
      if (outcome === 'model-change') {
        ;(h.trigger as any).__reactFiber$test.return.memoizedProps.model = 'explicit-new-model'
      }
      if (outcome === 'effort-change') {
        ;(h.trigger as any).__reactFiber$test.return.memoizedProps.reasoningEffort = 'low'
      }
      if (outcome === 'fast-change') {
        ;(h.trigger as any).__reactFiber$test.return.memoizedProps.selectedServiceTier = 'priority'
      }
      hold = false
      message(h.dom.window, {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: pending!.id,
          ...(outcome === 'failed'
            ? { error: { code: -1, message: 'synthetic read failed' } }
            : {
              result: {
                thread: {
                  id: 'thread-1',
                  status: { type: outcome === 'active' ? 'active' : 'idle' },
                  modelProvider: 'provider-a',
                },
              },
            }),
        },
      })
      await settle()
      expect(await result).toEqual({ allow: false })
      expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  },
)

it('continues with the newer baseline when a superseded read fails', async () => {
  let hold = false
  const reads: Record<string, unknown>[] = []
  const h = await harness(
    request => {
      if (hold && request.method === 'thread/read') {
        reads.push(request)
        return true
      }
    },
    undefined,
    undefined,
    true,
  )
  try {
    const current = await h.channel.selectionRead.mock.results.at(-1)!.value
    h.channel.selectionRead.mockResolvedValue(current)
    h.channel.submissionPrepare.mockResolvedValue({
      status: 'allow-original',
      operationToken: 'allowed-operation-token',
    })
    ;(h.trigger as any).__reactFiber$test.return.memoizedProps.model = 'stale-native-model'
    hold = true
    h.dom.window.dispatchEvent(new h.dom.window.Event('focus'))
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    void (h.transport as any).refreshComposer()
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    const result = (globalThis as any).__cordisxNativeSubmitHook({
      target: 'local',
      thread: 'thread-1',
      response: false,
      followUp: 'local',
      followUpThread: 'thread-1',
      defaultAction: 'steer',
      promptOverride: false,
    })
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: reads[0]!.id,
        error: { code: -1, message: 'synthetic read error' },
      },
    })
    await settle()
    expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
    hold = false
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: reads[1]!.id,
        result: { thread: { id: 'thread-1', status: { type: 'idle' }, modelProvider: 'provider-a' } },
      },
    })
    await settle()
    expect(await result).toEqual({ allow: true, operationToken: 'allowed-operation-token' })
    expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})
