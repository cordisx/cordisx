import { describe, expect, it } from 'vitest'
import { composer } from './fixtures/native-model-provider-composer.js'
import {
  collaborationMode,
  firstTurnRuntime,
  firstTurnToken,
  nativeModelChangeState,
} from './fixtures/native-model-change-baseline.js'
import type { NativeProviderSelectionProjection } from '../packages/cli/src/renderer/native-provider-selection-client.js'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'

describe('native model provider startup and submission', () => {
  it('preserves native provider-switch rejection in the visible transport while keeping the original model', async () => {
    const { dom, transport, channel, selectModel } = await harness()
    try {
      const current = transport.getSnapshot()
      channel.selectionSelect.mockResolvedValueOnce({
        status: 'reject',
        reason: 'provider-switch-unsupported',
        available: true,
        revision: 100,
        effective: { providerId: current.modelProvider!, model: current.model! },
        pending: {
          providerId: 'provider-b',
          model: 'model-b',
          generation: 1,
          blockedReason: 'provider-switch-unsupported',
        },
      })
      selectModel.mockClear()
      expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('unavailable')
      expect(transport.getSnapshot()).toMatchObject({
        modelProvider: current.modelProvider,
        model: current.model,
        submissionError: 'provider-switch-unsupported',
        pendingProviderId: 'provider-b',
      })
      expect(selectModel).not.toHaveBeenCalled()
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })
  it('admits a home send without borrowing the retained hidden thread scope', async () => {
    const { dom, transport, channel } = await harness()
    const retained = dom.window.document.querySelector<HTMLElement>('[data-codex-composer-root]')!
    composer(dom.window.document, null)
    retained.style.display = 'none'
    dom.window.document.body.append(retained)
    channel.submissionPrepare.mockImplementation(async ({ scope, action }) =>
      scope.threadId === action.threadId
        ? { status: 'pass-through' }
        : { status: 'reject', reason: 'scope-mismatch' }
    )
    await settle()
    const hook = (globalThis as any).__cordisxNativeSubmitHook
    try {
      await expect(hook({
        target: 'local',
        response: false,
        promptOverride: false,
      })).resolves.toEqual({ allow: true })
      expect(channel.submissionPrepare).toHaveBeenLastCalledWith({
        scope: expect.not.objectContaining({ threadId: expect.any(String) }),
        action: expect.objectContaining({ intent: 'ordinary-send' }),
      })
      expect(transport.getSnapshot().threadId).toBeUndefined()
      expect(retained.querySelector('[data-above-composer-conversation-id]')).not.toBeNull()
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })

  it('keeps first-turn baseline synchronization silent and a later user switch observable', async () => {
    const { dom, transport, channel, selectModel, trigger } = await harness()
    const run = firstTurnRuntime(async () => ({ conversationResponse: { model: 'deepseek-v4-flash' } }))
    const request = await run.first({
      input: 'hello',
      collaborationMode: collaborationMode('gpt-5.6-sol'),
      config: { 'cordisx.operation_token': firstTurnToken },
    })
    const state = nativeModelChangeState('gpt-5.6-sol')
    state.beginTurn(request.collaborationMode.settings.model)
    selectModel.mockImplementation(async (model, effort) => {
      state.applySettings(model)
      const props = (trigger as any).__reactFiber$test.return.memoizedProps
      props.model = model
      props.reasoningEffort = effort ?? 'none'
    })
    let projection: NativeProviderSelectionProjection = {
      available: true,
      revision: 10,
      effective: { providerId: 'deepseek', model: 'deepseek-v4-flash' },
    }
    channel.selectionRead.mockImplementation(async () => projection)
    channel.selectionSelect.mockImplementation(async target => {
      projection = {
        available: true,
        revision: projection.revision + 1,
        effective: { providerId: target.providerId, model: target.model },
      }
      return { ...projection, status: 'accepted', effective: projection.effective! }
    })
    for (let i = 0; i < 2; i++) {
      message(dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
      })
      await settle()
    }
    expect(selectModel).toHaveBeenCalledTimes(1)
    expect(state.beginTurn()).toEqual([])
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    expect(state.beginTurn()).toEqual([{
      type: 'modelChanged',
      fromModel: 'deepseek-v4-flash',
      toModel: 'model-b',
    }])
    transport.dispose()
    dom.window.close()
  })
  it.each(['thread/read', 'config/read'])(
    'does not restart an in-flight %s for unrelated startup DOM mutations',
    async method => {
      let hold = false
      const pending: { request: Record<string, unknown>; view: Window }[] = []
      const h = await harness((request, view) => {
        if (!hold || request.method !== method) return
        pending.push({ request, view })
        return true
      })
      try {
        hold = true
        composer(h.dom.window.document, 'thread-2')
        await settle()
        expect(pending.length).toBe(1)
        for (let index = 0; index < 5; index++) {
          h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
          await settle()
        }
        expect(pending.length).toBe(1)
        const first = pending[0]!
        message(first.view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: first.request.id,
            result: {
              thread: { id: 'thread-2', status: { type: 'idle' }, modelProvider: 'provider-a' },
              config: { model_provider: 'provider-a', model: 'model-a' },
            },
          },
        })
        await settle()
        expect(h.transport.getSnapshot()).toMatchObject({ available: true, threadId: 'thread-2' })
      } finally {
        h.transport.dispose()
        h.dom.window.close()
      }
    },
  )
})
