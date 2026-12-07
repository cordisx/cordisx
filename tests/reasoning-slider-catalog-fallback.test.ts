import { expect, it } from 'vitest'
import { harness, settle } from './fixtures/native-model-provider-transport-harness.js'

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
