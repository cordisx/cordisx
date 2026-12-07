import { expect, it } from 'vitest'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'

it('accepts a native control effort when the active catalog model omits capability metadata', async () => {
  const h = await harness(undefined, () => null)
  try {
    const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
    delete props.models[0].supportedReasoningEfforts
    h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
    await settle()
    expect(await h.transport.selectReasoningEffort('low')).toBe('accepted')
    expect(h.selectModel).toHaveBeenCalledWith('model-a', 'low')
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not widen an explicit catalog list with native-only options', async () => {
  const h = await harness(undefined, () => ({ efforts: ['low'], defaultEffort: 'low' }))
  try {
    expect(await h.transport.selectReasoningEffort('high')).toBe('unavailable')
    expect(h.selectModel).not.toHaveBeenCalled()
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not borrow native choices when its model differs from the selected model', async () => {
  const h = await harness(undefined, () => null)
  try {
    const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
    props.model = 'model-b'
    delete props.models[0].supportedReasoningEfforts
    expect(await h.transport.selectReasoningEffort('low')).toBe('unavailable')
    expect(h.selectModel).not.toHaveBeenCalled()
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('stages the native effort during an active turn and carries it into the next submission', async () => {
  const h = await harness(undefined, () => null)
  try {
    const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
    delete props.models[0].supportedReasoningEfforts
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: { method: 'turn/started', params: { threadId: 'thread-1' } },
    })
    expect(await h.transport.selectReasoningEffort('low')).toBe('accepted')
    expect(h.transport.getSnapshot().nextSend).toMatchObject({
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'low',
    })
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
    })
    await settle()
    h.channel.submissionPrepare.mockResolvedValueOnce({
      status: 'allow-original',
      operationToken: 'operation-token-exact',
    })
    const send = (globalThis as any).__cordisxNativeSubmitHook
    const result = await send({
      target: 'local',
      thread: 'thread-1',
      followUp: 'local',
      followUpThread: 'thread-1',
      response: false,
      promptOverride: false,
    })
    expect(result).toMatchObject({ allow: true, reasoningEffort: 'low' })
    expect(h.selectModel).toHaveBeenCalledWith('model-a', 'low')
    expect(h.channel.submissionPrepare).toHaveBeenLastCalledWith(expect.objectContaining({
      action: expect.objectContaining({ reasoningEffort: 'low' }),
    }))
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not stage the current model effort for a different pending target', async () => {
  const h = await harness(undefined, () => null)
  try {
    const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
    delete props.models[0].supportedReasoningEfforts
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: { method: 'turn/started', params: { threadId: 'thread-1' } },
    })
    expect(await h.transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    expect(await h.transport.selectReasoningEffort('low')).toBe('unavailable')
    expect(h.transport.getSnapshot().nextSend).toMatchObject({ providerId: 'provider-b', model: 'model-b' })
    expect(h.transport.getSnapshot().nextSend?.reasoningEffort).toBeUndefined()
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})
