import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import { composer } from './fixtures/native-model-provider-composer.js'
import { CodexDesktopNativeModelProviderTransport } from '../packages/cli/src/renderer/native-model-provider-transport.js'
import {
  collaborationMode,
  firstTurnRuntime,
  firstTurnToken,
  nativeModelChangeState,
} from './fixtures/native-model-change-baseline.js'
import type { NativeProviderSelectionProjection } from '../packages/cli/src/renderer/native-provider-selection-client.js'
import {
  harness,
  install,
  message,
  nativeRequest,
  settle,
  waitForRequest,
} from './fixtures/native-model-provider-transport-harness.js'

describe('native model provider transport', () => {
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

  it('does not publish unchanged model state for unrelated DOM mutations', async () => {
    const h = await harness()
    const changed = vi.fn()
    h.transport.subscribe(changed)

    h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
    await settle()

    expect(changed).not.toHaveBeenCalled()
    h.transport.dispose()
    h.dom.window.close()
  })

  it.each(['thread', 'trigger', 'model'] as const)(
    'supersedes a pending read when the native %s changes',
    async kind => {
      let hold = false
      const pending: Record<string, unknown>[] = []
      const h = await harness(request => {
        if (!hold || request.method !== 'thread/read') return
        pending.push(request)
        return true
      })
      const respond = (request: Record<string, unknown>) =>
        message(h.dom.window, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: {
              thread: { id: (request.params as any).threadId, status: { type: 'idle' }, modelProvider: 'provider-a' },
            },
          },
        })
      try {
        hold = true
        const next = composer(h.dom.window.document, 'thread-2')
        await settle()
        if (kind === 'thread') composer(h.dom.window.document, 'thread-3')
        else if (kind === 'trigger') composer(h.dom.window.document, 'thread-2')
        else {
          ;(next.trigger as any).__reactFiber$test.return.memoizedProps.model = 'model-b'
          h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
        }
        await settle()
        expect(pending.length).toBe(2)
        const configReads = h.requests.filter(request => request.method === 'config/read').length
        respond(pending[0]!)
        await settle()
        expect(h.transport.getSnapshot().available).toBe(false)
        expect(h.requests.filter(request => request.method === 'config/read').length).toBe(configReads)
        h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
        await settle()
        expect(pending.length).toBe(2)
        respond(pending[1]!)
        await settle()
        expect(h.transport.getSnapshot()).toMatchObject({
          available: true,
          threadId: kind === 'thread' ? 'thread-3' : 'thread-2',
          model: kind === 'model' ? 'model-b' : 'model-a',
        })
      } finally {
        h.transport.dispose()
        h.dom.window.close()
      }
    },
  )

  it.each(['failure', 'dispose'] as const)('releases pending read ownership on %s', async outcome => {
    let hold = false
    let pending: Record<string, unknown> | undefined
    const h = await harness(request => {
      if (!hold || request.method !== 'config/read') return
      pending = request
      return true
    })
    try {
      hold = true
      composer(h.dom.window.document, 'thread-2')
      await settle()
      expect(pending?.method).toBe('config/read')
      const changed = vi.fn()
      h.transport.subscribe(changed)
      if (outcome === 'dispose') h.transport.dispose()
      message(h.dom.window, {
        type: 'mcp-response',
        hostId: 'local',
        message: { id: pending!.id, error: { message: 'offline' } },
      })
      await settle()
      const requests = h.requests.length
      hold = false
      h.dom.window.document.body.append(h.dom.window.document.createElement('aside'))
      await settle()
      if (outcome === 'dispose') {
        expect(h.requests.length).toBe(requests)
        expect(changed).not.toHaveBeenCalled()
      } else {
        expect(h.requests.length).toBe(requests + 2)
        expect(h.transport.getSnapshot()).toMatchObject({ available: true, threadId: 'thread-2' })
      }
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('connects through launcher capability without Desktop identity metadata', async () => {
    const h = await harness()
    expect(h.transport.getSnapshot().available).toBe(true)
    h.transport.dispose()
    h.dom.window.close()
  })
  it('treats an exact systemError status as terminal for ordinary Send recovery', async () => {
    const h = await harness((request, view) => {
      if (request.method !== 'thread/read') return
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: { thread: { id: 'thread-1', modelProvider: 'provider-a', status: { type: 'systemError' } } },
          },
        })
      )
      return true
    })
    expect(h.transport.getSnapshot()).toMatchObject({ available: true, busy: false })
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: {
        method: 'turn/started',
        params: { threadId: 'thread-1' },
      },
    })
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: {
        method: 'thread/status/changed',
        params: { threadId: 'thread-1', status: { type: 'systemError' } },
      },
    })
    await settle()
    expect(h.transport.getSnapshot()).toMatchObject({ available: true, busy: false })
    h.transport.dispose()
    h.dom.window.close()
  })
  it.each(['inert', 'aria-hidden'])('preserves labels and rejects commands until %s is removed', async attribute => {
    const { dom, transport, trigger, requests, channel, selectModel } = await harness()
    const root = dom.window.document.querySelector('[data-codex-composer-root]')!
    const props = (trigger as any).__reactFiber$test.return.memoizedProps
    props.models[0].displayName = 'Friendly model'
    props.models[0].additionalSpeedTiers = ['fast']
    props.modelOptions = [{ model: props.models[0], disabledReason: null }]
    root.setAttribute('data-state', 'ready')
    await settle()
    expect(await transport.selectFastMode(true)).toBe('accepted')
    const before = transport.getSnapshot()
    const requestCount = requests.length
    channel.selectionSelect.mockClear()
    root.setAttribute(attribute, 'true')
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('unavailable')
    await settle()
    expect(transport.getSnapshot().available).toBe(false)
    expect(transport.getSnapshot()).toMatchObject({
      model: before.model,
      modelProvider: before.modelProvider,
      modelLabel: before.modelLabel,
      nativeModels: before.nativeModels,
      serviceTier: 'priority',
    })
    message(dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
    })
    await settle()
    expect(transport.getSnapshot().nativeModels).toEqual(before.nativeModels)
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('unavailable')
    expect(await transport.selectReasoningEffort('low')).toBe('unavailable')
    expect(await transport.selectFastMode(true)).toBe('unavailable')
    expect(channel.selectionSelect).not.toHaveBeenCalled()
    expect(selectModel).not.toHaveBeenCalled()
    expect(requests).toHaveLength(requestCount)
    root.removeAttribute(attribute)
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ available: true, busy: false })
    expect(requests).toHaveLength(requestCount)
    transport.dispose()
    dom.window.close()
  })

  it('finishes a pending native refresh behind a modal without losing its display or enabling interaction', async () => {
    let defer = false
    let configRequest: Record<string, unknown> | undefined
    const { dom, transport } = await harness(request => {
      if (defer && request.method === 'config/read') {
        configRequest = request
        return true
      }
    })
    defer = true
    const replacement = composer(dom.window.document, 'thread-2')
    const props = (replacement.trigger as any).__reactFiber$test.return.memoizedProps
    props.models[0].displayName = 'Model A'
    props.modelOptions = [{ model: props.models[0], disabledReason: null }]
    await settle()
    expect(configRequest).toBeDefined()
    const root = dom.window.document.querySelector('main')!
    root.setAttribute('aria-hidden', 'true')
    await settle()
    message(dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: configRequest!.id,
        result: { config: { model_provider: 'provider-a', model: 'model-a' } },
      },
    })
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ available: false, model: 'model-a' })
    expect(transport.getSnapshot().nativeModels).toHaveLength(1)
    root.removeAttribute('aria-hidden')
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ available: true, model: 'model-a' })
    transport.dispose()
    dom.window.close()
  })

  it('synchronizes the authoritative model after the first managed turn completes', async () => {
    const { dom, transport, channel, selectModel } = await harness()
    channel.selectionRead.mockResolvedValueOnce({
      available: true,
      revision: 10,
      effective: { providerId: 'provider-b', model: 'model-b' },
    })
    message(dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
    })
    await settle()
    expect(selectModel).toHaveBeenCalledWith('model-b', undefined)
    expect(transport.getSnapshot()).toMatchObject({ modelProvider: 'provider-b', model: 'model-b' })
    transport.dispose()
    dom.window.close()
  })

  it('does not connect or invoke native persistence when managed routing is unavailable', async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'app://-/index.html' })
    const { selectModel } = composer(dom.window.document)
    const sendMessageFromView = vi.fn(async () => {})
    install('window', dom.window)
    install('document', dom.window.document)
    install('location', dom.window.location)
    install('codexWindowType', 'electron')
    install('electronBridge', {
      sendMessageFromView,
    })

    expect(await CodexDesktopNativeModelProviderTransport.connect()).toBeUndefined()
    expect(await CodexDesktopNativeModelProviderTransport.connect(false)).toBeUndefined()
    expect(sendMessageFromView).not.toHaveBeenCalled()
    expect(selectModel).not.toHaveBeenCalled()
    dom.window.close()
  })

  it('keeps overlapping terminal refreshes fenced until the native optimistic update completes', async () => {
    const { dom, transport, channel, selectModel, trigger } = await harness()
    let finish!: () => void
    const completion = new Promise<void>(resolve => {
      finish = resolve
    })
    selectModel.mockImplementationOnce(async (model, effort) => {
      const props = (trigger as any).__reactFiber$test.return.memoizedProps
      props.model = model
      props.reasoningEffort = effort ?? 'none'
      await completion
    })
    channel.selectionRead.mockResolvedValue({
      available: true,
      revision: 10,
      effective: { providerId: 'provider-b', model: 'model-b' },
    })
    const terminal = () =>
      message(dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
      })
    terminal()
    await settle()
    terminal()
    await settle()
    expect((globalThis as any).__cordisxNativeSubmissionAuthority.snapshot().idle).toBe(false)
    const hook = (globalThis as any).__cordisxNativeSubmitHook
    const action = {
      target: 'local',
      thread: 'thread-1',
      response: false,
      followUp: 'local',
      followUpThread: 'thread-1',
      defaultAction: 'steer',
      promptOverride: false,
    }
    await expect(hook(action)).resolves.toEqual({ allow: false })
    expect(channel.submissionPrepare).not.toHaveBeenCalled()
    expect(selectModel).toHaveBeenCalledTimes(1)
    finish()
    await settle()
    expect((globalThis as any).__cordisxNativeSubmissionAuthority.snapshot().idle).toBe(true)
    channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
    await expect(hook(action)).resolves.toEqual({ allow: true })
    expect(transport.getSnapshot()).toMatchObject({ modelProvider: 'provider-b', model: 'model-b' })
    transport.dispose()
    dom.window.close()
  })

  it('holds one native Send until an unchanged terminal refresh completes', async () => {
    const { dom, transport, channel } = await harness(undefined, undefined, undefined, true)
    try {
      const current = await channel.selectionRead.mock.results.at(-1)!.value
      let finish!: (value: typeof current) => void
      const read = new Promise<typeof current>(resolve => {
        finish = resolve
      })
      channel.selectionRead.mockReturnValueOnce(read)
      channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
      const previousReads = channel.selectionRead.mock.calls.length
      message(dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
      })
      await vi.waitFor(() => expect(channel.selectionRead).toHaveBeenCalledTimes(previousReads + 1))
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      const action = {
        target: 'local',
        thread: 'thread-1',
        response: false,
        followUp: 'local',
        followUpThread: 'thread-1',
        defaultAction: 'steer',
        promptOverride: false,
      }
      const first = hook(action)
      expect(await hook(action)).toEqual({ allow: false })
      expect(channel.submissionPrepare).not.toHaveBeenCalled()
      finish(current)
      expect(await first).toEqual({ allow: true })
      expect(channel.submissionPrepare).toHaveBeenCalledTimes(1)
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })

  it('cancels a waiting Send when the user attempts a different provider', async () => {
    const { dom, transport, channel } = await harness(undefined, undefined, undefined, true)
    try {
      const current = await channel.selectionRead.mock.results.at(-1)!.value
      let finish!: (value: typeof current) => void
      channel.selectionRead.mockReturnValueOnce(
        new Promise(resolve => {
          finish = resolve
        }),
      )
      const previousReads = channel.selectionRead.mock.calls.length
      message(dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
      })
      await vi.waitFor(() => expect(channel.selectionRead).toHaveBeenCalledTimes(previousReads + 1))
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      const send = hook({
        target: 'local',
        thread: 'thread-1',
        response: false,
        followUp: 'local',
        followUpThread: 'thread-1',
        defaultAction: 'steer',
        promptOverride: false,
      })
      expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('busy')
      expect(await send).toEqual({ allow: false })
      finish(current)
      await settle()
      expect(channel.submissionPrepare).not.toHaveBeenCalled()
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })

  it.each(['effort', 'fast'] as const)(
    'does not send after the native %s control changes during the wait',
    async change => {
      const { dom, transport, channel, trigger } = await harness(undefined, undefined, undefined, true)
      try {
        const current = await channel.selectionRead.mock.results.at(-1)!.value
        let finish!: (value: typeof current) => void
        channel.selectionRead.mockReturnValueOnce(
          new Promise(resolve => {
            finish = resolve
          }),
        )
        const previousReads = channel.selectionRead.mock.calls.length
        message(dom.window, {
          type: 'mcp-notification',
          hostId: 'local',
          message: { method: 'turn/completed', params: { threadId: 'thread-1' } },
        })
        await vi.waitFor(() => expect(channel.selectionRead).toHaveBeenCalledTimes(previousReads + 1))
        const hook = (globalThis as any).__cordisxNativeSubmitHook
        const send = hook({
          target: 'local',
          thread: 'thread-1',
          response: false,
          followUp: 'local',
          followUpThread: 'thread-1',
          defaultAction: 'steer',
          promptOverride: false,
        })
        const props = (trigger as any).__reactFiber$test.return.memoizedProps
        if (change === 'effort') props.reasoningEffort = 'low'
        else props.selectedServiceTier = 'priority'
        finish(current)
        expect(await send).toEqual({ allow: false })
        expect(channel.submissionPrepare).not.toHaveBeenCalled()
      } finally {
        transport.dispose()
        dom.window.close()
      }
    },
  )

  it('commits an existing-thread provider immediately and synchronizes the native model control', async () => {
    const { dom, requests, selectModel, transport, channel } = await harness()
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    expect(requests.map(request => request.method)).toEqual(['thread/read', 'config/read'])
    expect(selectModel).toHaveBeenCalledWith('model-b', undefined)
    expect(channel.submissionPrepare).not.toHaveBeenCalled()
    expect(transport.getSnapshot()).toMatchObject({
      modelProvider: 'provider-b',
      model: 'model-b',
    })
    expect(transport.getSnapshot().pendingProviderId).toBeUndefined()
    transport.dispose()
    dom.window.close()
  })

  it('unlocks provider switching after a failed native acknowledgement while continuing to fence Send', async () => {
    const { dom, transport, channel, selectModel } = await harness()
    try {
      selectModel.mockRejectedValueOnce(new Error('native control not ready'))
      expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
      expect(transport.getSnapshot()).toMatchObject({
        available: true,
        busy: false,
        selectionLocked: false,
        modelProvider: 'provider-b',
      })
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      selectModel.mockRejectedValueOnce(new Error('native control still not ready'))
      const action = {
        target: 'local',
        thread: 'thread-1',
        followUp: 'local',
        followUpThread: 'thread-1',
        response: false,
        promptOverride: false,
      }
      await expect(hook(action))
        .resolves.toEqual({ allow: false })
      expect(channel.submissionPrepare).not.toHaveBeenCalled()
      expect(await transport.select({ providerId: 'provider-a', model: 'model-a' })).toBe('accepted')
      expect(transport.getSnapshot()).toMatchObject({
        busy: false,
        selectionLocked: false,
        modelProvider: 'provider-a',
      })
      expect((globalThis as any).__cordisxNativeSubmissionAuthority.snapshot().idle).toBe(true)
      channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
      await expect(hook(action))
        .resolves.toEqual({ allow: true })
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })

  it('keeps the selected provider and retries its Composer synchronization on Send', async () => {
    const { dom, transport, channel, selectModel } = await harness()
    try {
      selectModel.mockRejectedValueOnce(new Error('native control not ready'))
      expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
      await expect(
        hook({
          target: 'local',
          thread: 'thread-1',
          followUp: 'local',
          followUpThread: 'thread-1',
          response: false,
          promptOverride: false,
        }),
      )
        .resolves.toEqual({ allow: true })
      expect(transport.getSnapshot()).toMatchObject({
        modelProvider: 'provider-b',
        model: 'model-b',
        selectionLocked: false,
      })
      expect(channel.submissionConfirm).not.toHaveBeenCalled()
      expect(selectModel).toHaveBeenLastCalledWith('model-b', undefined)
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })

  it('reselects an unsynchronized provider without rolling its model back after another callback failure', async () => {
    const { dom, transport, selectModel } = await harness()
    try {
      selectModel.mockRejectedValueOnce(new Error('not ready'))
      await transport.select({ providerId: 'provider-b', model: 'model-b' })
      selectModel.mockRejectedValueOnce(new Error('still not ready'))
      expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
      expect(transport.getSnapshot()).toMatchObject({
        modelProvider: 'provider-b',
        model: 'model-b',
        selectionLocked: false,
      })
    } finally {
      transport.dispose()
      dom.window.close()
    }
  })

  it('stages provider selection while busy without native effects', async () => {
    const { dom, requests, selectModel, transport, channel } = await harness()
    message(dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: { method: 'turn/started', params: { threadId: 'thread-1' } },
    })
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    expect(channel.selectionSelect).not.toHaveBeenCalled()
    expect(selectModel).not.toHaveBeenCalled()
    expect(requests.map(request => request.method)).toEqual(['thread/read', 'config/read'])
    expect(transport.getSnapshot()).toMatchObject({
      busy: true,
      modelProvider: 'provider-a',
      model: 'model-a',
      nextSend: { providerId: 'provider-b', model: 'model-b' },
    })
    transport.dispose()
    dom.window.close()
  })

  it('clears busy from authoritative thread status when completion is not forwarded', async () => {
    let status = 'active'
    const { dom, requests, transport } = await harness((request, view) => {
      if (request.method !== 'thread/read') return
      const params = request.params as Record<string, unknown>
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: { thread: { id: params.threadId, status: { type: status }, modelProvider: 'provider-a' } },
          },
        })
      )
      return true
    })
    nativeRequest(dom.window, {
      id: 'native-turn',
      method: 'turn/start',
      params: { threadId: 'thread-1', model: 'model-a' },
    })
    expect(transport.getSnapshot()).toMatchObject({ available: true, busy: true })

    await new Promise(resolve => setTimeout(resolve, 525))
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ available: true, busy: true })

    status = 'idle'
    await new Promise(resolve => setTimeout(resolve, 525))
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ available: true, busy: false })
    expect(requests.filter(request => request.method === 'thread/read')).toHaveLength(3)
    transport.dispose()
    dom.window.close()
  })

  it('preserves draft defaults and reasoning until ordinary Send', async () => {
    const { dom, requests, transport } = await harness()
    const fresh = composer(dom.window.document, null)
    await settle()
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    expect(fresh.selectModel).not.toHaveBeenCalled()
    expect(requests.some(request => request.method === 'config/batchWrite')).toBe(false)
    expect(transport.getSnapshot()).toMatchObject({
      modelProvider: 'provider-a',
      model: 'model-a',
      pendingProviderId: 'provider-b',
      reasoningEffort: 'high',
    })
    transport.dispose()
    dom.window.close()
  })

  it('projects a guarded launcher preference into a new draft selection', async () => {
    const { channel, dom, transport } = await harness()
    channel.selectionRead.mockResolvedValueOnce({
      available: true,
      revision: 10,
      effective: { providerId: 'provider-a', model: 'model-a' },
      draftPreference: { providerId: 'provider-b', generation: 4 },
    })
    composer(dom.window.document, null)
    await settle()
    expect(transport.getSnapshot()).toMatchObject({
      modelProvider: 'provider-a',
      model: 'model-a',
      draftPreference: { providerId: 'provider-b', generation: 4, revision: 10 },
    })
    await transport.select(
      { providerId: 'provider-b', model: 'model-b' },
      { source: 'preference', expectedRevision: 10 },
    )
    expect(channel.selectionSelect).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'provider-b',
      model: 'model-b',
      source: 'preference',
      expectedRevision: 10,
    }))
    transport.dispose()
    dom.window.close()
  })

  it('uses the native callback without unsubscribe for a model change inside one provider', async () => {
    const { dom, requests, selectModel, transport } = await harness()
    expect(await transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    expect(selectModel).toHaveBeenCalledWith('model-b', undefined)
    expect(requests.map(request => request.method)).toEqual(['thread/read', 'config/read'])
    dom.window.document.body.append(dom.window.document.createElement('aside'))
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ modelProvider: 'provider-a', model: 'model-b' })
    transport.dispose()
    dom.window.close()
  })

  it('retains a supported effort and otherwise uses the external target default', async () => {
    const supported = await harness(undefined, (providerId, model) =>
      providerId === 'provider-a' && model === 'model-b'
        ? { efforts: ['low', 'high'], defaultEffort: 'low' }
        : undefined)
    expect(await supported.transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    expect(supported.selectModel).toHaveBeenCalledWith('model-b', 'high')
    supported.transport.dispose()
    supported.dom.window.close()

    const fallback = await harness(undefined, (providerId, model) =>
      providerId === 'provider-a' && model === 'model-b'
        ? { efforts: ['low', 'medium'], defaultEffort: 'low' }
        : undefined)
    expect(await fallback.transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    expect(fallback.selectModel).toHaveBeenCalledWith('model-b', 'low')
    fallback.transport.dispose()
    fallback.dom.window.close()
  })

  it('uses native reasoning metadata when a catalog model omits it', async () => {
    const native = await harness(
      undefined,
      (providerId, model) => providerId === 'provider-a' && model === 'model-b' ? null : undefined,
    )
    const props = (native.trigger as any).__reactFiber$test.return.memoizedProps
    const model = {
      model: 'model-b',
      displayName: 'Model B',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
    }
    props.models.push(model)
    props.modelOptions.push({ model, disabledReason: null })
    expect(await native.transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    expect(native.selectModel).toHaveBeenCalledWith('model-b', 'high')
    native.transport.dispose()
    native.dom.window.close()
  })

  it('restores the native model and effort when a same-provider callback mutates then rejects', async () => {
    const { dom, selectModel, transport } = await harness()
    selectModel
      .mockRejectedValueOnce(new Error('native callback failed after mutation'))
      .mockResolvedValueOnce(undefined)
    expect(await transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('unavailable')
    expect(selectModel.mock.calls).toEqual([
      ['model-b', undefined],
      ['model-a', 'high'],
    ])
    expect(transport.getSnapshot()).toMatchObject({ modelProvider: 'provider-a', model: 'model-a' })
    transport.dispose()
    dom.window.close()
  })

  it('changes reasoning effort through the native model callback while preserving the model', async () => {
    const { dom, requests, selectModel, transport } = await harness()
    expect(transport.getSnapshot()).toMatchObject({
      reasoningEffort: 'high',
      reasoningEfforts: ['low', 'high'],
    })
    expect(await transport.selectReasoningEffort('low')).toBe('accepted')
    expect(selectModel).toHaveBeenCalledWith('model-a', 'low')
    expect(requests.map(request => request.method)).toEqual(['thread/read', 'config/read'])
    expect(transport.getSnapshot()).toMatchObject({ model: 'model-a', reasoningEffort: 'low' })
    expect(await transport.selectReasoningEffort('unsupported')).toBe('unavailable')
    transport.dispose()
    dom.window.close()
  })

  it('updates Fast mode through thread settings and publishes the effective service tier', async () => {
    const { dom, requests, transport, trigger } = await harness((request, view) => {
      if (request.method !== 'thread/settings/update') return
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: { id: request.id, result: {} },
        })
      )
      return true
    })
    const props = (trigger as any).__reactFiber$test.return.memoizedProps
    props.models[0].displayName = 'Model A'
    props.models[0].additionalSpeedTiers = ['fast']
    props.models[0].serviceTiers = [{ id: 'priority', name: 'Fast' }]
    props.modelOptions[0].model = props.models[0]
    dom.window.document.body.append(dom.window.document.createElement('aside'))
    await settle()
    expect(await transport.selectFastMode(true)).toBe('accepted')
    expect(requests.at(-1)).toMatchObject({
      method: 'thread/settings/update',
      params: { threadId: 'thread-1', serviceTier: 'priority' },
    })
    expect(transport.getSnapshot().serviceTier).toBe('priority')
    expect((globalThis as any).__cordisxNativeServiceTierOverride).toBe('priority')
    message(dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: {
        method: 'thread/settings/updated',
        params: { threadId: 'thread-1', settings: { reasoningEffort: 'high' } },
      },
    })
    await settle()
    expect(transport.getSnapshot().serviceTier).toBe('priority')
    props.selectedServiceTier = null
    dom.window.document.body.append(dom.window.document.createElement('aside'))
    await settle()
    expect(transport.getSnapshot().serviceTier).toBe('priority')
    expect((globalThis as any).__cordisxNativeServiceTierOverride).toBe('priority')
    transport.dispose()
    dom.window.close()
  })

  it('restores the native reasoning effort when its callback mutates then rejects', async () => {
    const { dom, selectModel, transport } = await harness()
    selectModel
      .mockRejectedValueOnce(new Error('native effort callback failed after mutation'))
      .mockResolvedValueOnce(undefined)
    expect(await transport.selectReasoningEffort('low')).toBe('unavailable')
    expect(selectModel.mock.calls).toEqual([
      ['model-a', 'low'],
      ['model-a', 'high'],
    ])
    expect(transport.getSnapshot()).toMatchObject({
      available: true,
      model: 'model-a',
      reasoningEffort: 'high',
      error: 'native effort callback failed after mutation',
    })
    transport.dispose()
    dom.window.close()
  })

  it('keeps availability and the switched provider through unrelated native mutations', async () => {
    const { dom, requests, transport } = await harness((request, view) => {
      const params = request.params as Record<string, unknown>
      if (request.method !== 'thread/resume') return
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: { thread: { id: params.threadId }, modelProvider: params.modelProvider, model: params.model },
          },
        })
      )
      return true
    })
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    const count = requests.length
    dom.window.document.body.append(dom.window.document.createElement('aside'))
    await settle()
    expect(requests).toHaveLength(count)
    expect(transport.getSnapshot()).toMatchObject({
      available: true,
      threadId: 'thread-1',
      modelProvider: 'provider-b',
      model: 'model-b',
    })
    expect(transport.getSnapshot().pendingProviderId).toBeUndefined()
    transport.dispose()
    dom.window.close()
  })

  it('recovers when the native React control attaches after the thread composer DOM', async () => {
    const { dom, requests, transport, channel } = await harness()
    const delayed = composer(dom.window.document, 'thread-2', 'model-a', false)
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ available: false, busy: true })
    const requestCount = requests.length

    delayed.attachNativeControl()
    await new Promise(resolve => setTimeout(resolve, 75))
    await settle()

    expect(requests.slice(requestCount).map(request => request.method)).toEqual(['thread/read', 'config/read'])
    expect(transport.getSnapshot()).toMatchObject({
      available: true,
      busy: false,
      threadId: 'thread-2',
      modelProvider: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high',
    })
    expect(await transport.select({ providerId: 'provider-b', model: 'model-b' })).toBe('accepted')
    expect(channel.selectionSelect).toHaveBeenLastCalledWith(expect.objectContaining({
      scope: expect.objectContaining({ threadId: 'thread-2' }),
    }))
    expect(transport.getSnapshot()).toMatchObject({ modelProvider: 'provider-b', model: 'model-b' })
    expect(transport.getSnapshot().pendingProviderId).toBeUndefined()
    transport.dispose()
    dom.window.close()
  })

  it('fences navigation while the same-provider native callback is pending', async () => {
    let release!: () => void
    const callback = new Promise<void>(resolve => {
      release = resolve
    })
    const { dom, transport } = await harness((request, view) => {
      const params = request.params as Record<string, unknown>
      if (request.method !== 'thread/resume') return
      queueMicrotask(() =>
        message(view, {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            result: { thread: { id: params.threadId }, modelProvider: params.modelProvider, model: params.model },
          },
        })
      )
      return true
    })
    const trigger = dom.window.document.querySelector<HTMLElement>('[data-codex-intelligence-trigger]')!
    const fiber = (trigger as unknown as Record<string, unknown>)['__reactFiber$test'] as {
      return: { memoizedProps: { onSelectModel: ReturnType<typeof vi.fn> } }
    }
    fiber.return.memoizedProps.onSelectModel.mockImplementation(async () => await callback)
    const selecting = transport.select({ providerId: 'provider-a', model: 'model-b' })
    await settle()
    composer(dom.window.document, 'thread-2')
    await settle()
    release()
    expect(await selecting).toBe('unavailable')
    await settle()
    expect(transport.getSnapshot()).toMatchObject({ threadId: 'thread-2', modelProvider: 'provider-a' })
    transport.dispose()
    dom.window.close()
  })

  it('fences navigation while immediate selection acknowledgement is delayed', async () => {
    const { dom, requests, transport, channel } = await harness()
    let resolve!: (value: any) => void
    channel.selectionSelect.mockImplementationOnce(() =>
      new Promise(done => {
        resolve = done
      })
    )
    const selecting = transport.select({ providerId: 'provider-b', model: 'model-b' })
    await settle()
    composer(dom.window.document, 'thread-2')
    await settle()
    resolve({
      status: 'accepted',
      revision: 100,
      effective: { providerId: 'provider-b', model: 'model-b' },
    })
    expect(await selecting).toBe('unavailable')
    expect(transport.getSnapshot()).toMatchObject({ threadId: 'thread-2', modelProvider: 'provider-a' })
    expect(transport.getSnapshot()).not.toHaveProperty('pendingProviderId')
    expect(requests.some(request => request.method === 'thread/resume' || request.method === 'config/batchWrite')).toBe(
      false,
    )
    transport.dispose()
    dom.window.close()
  })

  it('ignores background native responses and clears state on navigation', async () => {
    const { dom, transport } = await harness()
    nativeRequest(dom.window, {
      id: 'background-resume',
      method: 'thread/resume',
      params: { threadId: 'thread-2', modelProvider: 'provider-z', model: 'model-z' },
    })
    message(dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: 'background-resume',
        result: { thread: { id: 'thread-2' }, modelProvider: 'provider-z', model: 'model-z' },
      },
    })
    expect(transport.getSnapshot()).toMatchObject({ threadId: 'thread-1', modelProvider: 'provider-a' })
    composer(dom.window.document, null)
    await settle()
    expect(transport.getSnapshot()).not.toHaveProperty('threadId')
    expect(transport.getSnapshot()).toMatchObject({ modelProvider: 'provider-a', model: 'model-a', busy: false })
    transport.dispose()
    dom.window.close()
  })
})
