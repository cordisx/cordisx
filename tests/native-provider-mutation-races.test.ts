import { expect, it, vi } from 'vitest'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'

it.each(['provider', 'model', 'effort', 'fast'] as const)(
  'waits for an actual %s mutation before preparing a send',
  async kind => {
    let request: Record<string, unknown> | undefined
    const h = await harness(
      value => {
        if (value.method === 'thread/settings/update') {
          request = value
          return true
        }
      },
      undefined,
      undefined,
      false,
    )
    try {
      h.channel.submissionPrepare.mockResolvedValue({
        status: 'allow-original',
        operationToken: 'allowed-operation-token',
      })
      let finish!: () => void
      let selection: Promise<unknown>
      if (kind === 'provider') {
        const originalSelect = h.channel.selectionSelect.getMockImplementation()!
        h.channel.selectionSelect.mockImplementationOnce(input =>
          new Promise(resolve => {
            finish = () => {
              void Promise.resolve(originalSelect(input)).then(resolve)
            }
          })
        )
        selection = h.transport.select({ providerId: 'provider-b', model: 'model-b' })
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      } else if (kind === 'fast') {
        const props = (h.trigger as any).__reactFiber$test.return.memoizedProps
        props.models[0].displayName = 'Model A'
        props.models[0].additionalSpeedTiers = ['fast']
        props.models[0].serviceTiers = [{ id: 'priority', name: 'Fast' }]
        props.modelOptions[0].model = props.models[0]
        h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
        await settle()
        selection = h.transport.selectFastMode(true)
        await vi.waitFor(() => expect(request).toBeDefined())
      } else {
        const originalSelectModel = h.selectModel.getMockImplementation()!
        h.selectModel.mockImplementationOnce(() =>
          new Promise(resolve => {
            finish = () => {
              void Promise.resolve(originalSelectModel(
                kind === 'model' ? 'model-b' : 'model-a',
                kind === 'effort' ? 'low' : undefined,
              )).then(resolve)
            }
          })
        )
        selection = kind === 'model'
          ? h.transport.select({ providerId: 'provider-a', model: 'model-b' })
          : h.transport.selectReasoningEffort('low')
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      }
      const submit = (globalThis as any).__cordisxNativeSubmitHook({
        target: 'local',
        thread: 'thread-1',
        response: false,
        followUp: 'local',
        followUpThread: 'thread-1',
        defaultAction: 'steer',
        promptOverride: false,
      })
      let settled = false
      void submit.then(() => {
        settled = true
      })
      await settle()
      const settledWhileSelecting = settled
      const preparedWhileSelecting = h.channel.submissionPrepare.mock.calls.length
      if (kind === 'fast') {
        message(h.dom.window, { type: 'mcp-response', hostId: 'local', message: { id: request!.id, result: {} } })
      } else finish()
      await selection
      const result = await submit
      expect(settledWhileSelecting).toBe(false)
      expect(preparedWhileSelecting).toBe(0)
      expect(result).toEqual({ allow: true, operationToken: 'allowed-operation-token' })
      expect(h.channel.submissionPrepare).toHaveBeenCalledTimes(1)
      if (kind === 'model') expect(h.transport.getSnapshot().model).toBe('model-b')
      if (kind === 'effort') expect(h.transport.getSnapshot().reasoningEffort).toBe('low')
      if (kind === 'fast') expect(h.transport.getSnapshot().serviceTier).toBe('priority')
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  },
)
