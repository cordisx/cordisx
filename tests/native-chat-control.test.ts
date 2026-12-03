import { describe, expect, it, vi } from 'vitest'
import { createNativeChatControl } from '../packages/cli/assets/launcher/native-chat-control.mjs'
const params = { threadId: 'chat', turnId: 'turn', itemId: 'item', reason: 'Needs approval' }
function fixture() {
  const events: Record<string, unknown>[] = [], writes: unknown[] = []
  const controlCall = vi.fn(async (_method, input) => ({ fields: input.params, captureId: 'capture' }))
  const control = createNativeChatControl({
    controlCall,
    readNative: async () => ({ thread: { id: 'chat', model: 'model', cwd: '/tmp' } }),
    writeNative: async value => {
      writes.push(value)
    },
    emit: async event => {
      events.push(event)
    },
    closed: () => false,
  })
  return { control, controlCall, events, writes }
}
describe('exact native approval and execution bridge', () => {
  it('does not treat a released execution capture as a queue pin', async () => {
    const f = fixture()
    f.control.track(7, 'capture')
    f.controlCall.mockResolvedValueOnce(true as never)
    expect(await f.control.pinQueue(7)).toBe(true)
    f.control.received({ id: 7, result: {} })
    expect(await f.control.pinQueue(7)).toBe(false)
    f.control.dispose()
  })

  it('releases a prepared execution that was rejected before native dispatch', async () => {
    const f = fixture()
    const prepared = await f.control.prepare('turn/start', { threadId: 'chat' })
    f.control.track(7, prepared.captureId)
    await f.control.abandon(7)
    expect(f.controlCall).toHaveBeenCalledWith('execution-abandon', { captureId: 'capture' })
    f.control.received({ id: 7, result: {} })
    expect(f.controlCall).not.toHaveBeenCalledWith('execution-complete', expect.anything())
    f.control.dispose()
  })
  it('carries project runtime roots and lets the Host replace old root grants while retaining private config', async () => {
    const f = fixture()
    f.controlCall.mockResolvedValueOnce({
      fields: { runtimeWorkspaceRoots: ['/new'], config: { 'sandbox_workspace_write.writable_roots': ['/new'] } },
      captureId: 'capture',
    })
    const result = await f.control.prepare('thread/resume', {
      threadId: 'chat',
      runtimeWorkspaceRoots: ['/old'],
      config: { api_key: 'private', 'sandbox_workspace_write.writable_roots': ['/old'] },
    })
    expect(result.params).toMatchObject({
      runtimeWorkspaceRoots: ['/new'],
      config: { api_key: 'private', 'sandbox_workspace_write.writable_roots': ['/new'] },
    })
    expect(JSON.stringify(f.controlCall.mock.calls)).not.toContain('private')
    f.control.dispose()
  })
  it('forwards creation effort and safe nested thread observations without credential fields', async () => {
    const f = fixture()
    await f.control.prepare('thread/start', { config: { model_reasoning_effort: 'high', api_key: 'fixture-secret' } })
    expect(f.controlCall.mock.calls[0]?.[1]).toMatchObject({ params: { config: { model_reasoning_effort: 'high' } } })
    expect(JSON.stringify(f.controlCall.mock.calls)).not.toContain('fixture-secret')
    await f.control.complete('capture', true, {
      thread: {
        id: 'chat',
        modelProvider: 'provider',
        model: 'model',
        reasoningEffort: 'high',
        apiKey: 'fixture-secret',
      },
    })
    expect(f.controlCall.mock.calls[1]?.[1]).toMatchObject({
      result: { thread: { id: 'chat', modelProvider: 'provider', model: 'model', reasoningEffort: 'high' } },
    })
    expect(JSON.stringify(f.controlCall.mock.calls)).not.toContain('fixture-secret')
    f.control.dispose()
  })
  it('matches every native identity, suppresses desktop duplicates, and resolves only on native confirmation', async () => {
    const f = fixture()
    f.control.received({ id: 7, method: 'item/commandExecution/requestApproval', params })
    const reference = f.events[0]!.reference
    expect(await f.control.respond({ requestId: 7, reference, ...params, itemId: 'other', decision: 'accept' }))
      .toEqual({ status: 'expired' })
    expect(await f.control.respond({ requestId: 7, reference, ...params, decision: 'accept' })).toEqual({
      status: 'submitted',
    })
    expect(f.writes).toEqual([{ id: 7, result: { decision: 'accept' } }])
    expect(f.control.desktopResponse({ id: 7, result: { decision: 'accept' } })).toBe(true)
    f.control.received({ method: 'serverRequest/resolved', params: { threadId: 'other', requestId: 7 } })
    expect(f.events.at(-1)!.event).toBe('answered')
    f.control.received({ method: 'serverRequest/resolved', params: { threadId: 'chat', requestId: 7 } })
    expect(f.events.at(-1)!.event).toBe('resolved')
    expect(await f.control.respond({ requestId: 7, reference, ...params, decision: 'accept' })).toEqual({
      status: 'expired',
    })
    f.control.dispose()
  })
  it('cancels pending requests and sanitizes execution observations without credentials', async () => {
    const f = fixture()
    f.control.received({ id: 'id', method: 'item/fileChange/requestApproval', params })
    f.control.received({ method: 'turn/completed', params: { threadId: 'chat', turn: { id: 'turn' } } })
    expect(f.events.at(-1)!.event).toBe('cancelled')
    f.control.received({
      method: 'thread/settings/updated',
      params: {
        threadId: 'chat',
        threadSettings: { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' }, authToken: 'not-forwarded' },
      },
    })
    expect(f.events.at(-1)).toEqual({
      type: 'execution-observed',
      threadId: 'chat',
      settings: { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } },
    })
    const prepared = await f.control.prepare('turn/start', { threadId: 'chat', input: [{ text: 'private prompt' }] })
    expect(prepared.params.input).toEqual([{ text: 'private prompt' }])
    expect(f.controlCall.mock.calls[0]?.[1]).not.toHaveProperty('context')
    expect(JSON.stringify(f.controlCall.mock.calls)).not.toContain('private prompt')
    f.control.dispose()
  })
  it('reads context only when a selected mode needs it and preserves accepted native effects after persistence failure', async () => {
    const f = fixture()
    f.controlCall.mockImplementationOnce(async () => ({ contextRequired: true }))
    await f.control.prepare('turn/start', { threadId: 'chat' })
    expect(f.controlCall.mock.calls[1]?.[1]).toMatchObject({ context: { model: 'model', cwd: '/tmp' } })
    f.controlCall.mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(f.control.complete('capture', true, { turn: { id: 'turn' } })).resolves.toBeUndefined()
    expect(f.events.at(-1)).toMatchObject({ type: 'execution-persistence-failed', accepted: true })
    f.control.dispose()
  })
  it('keeps a failed approval write unknown and never writes the same native response twice', async () => {
    const events: Record<string, unknown>[] = []
    const writeNative = vi.fn(async () => {
      throw new Error('transport closed')
    })
    const control = createNativeChatControl({
      controlCall: async () => ({}),
      writeNative,
      emit: async event => {
        events.push(event)
      },
      closed: () => false,
    })
    control.received({ id: 7, method: 'item/commandExecution/requestApproval', params })
    const response = { requestId: 7, reference: events[0]!.reference, ...params, decision: 'accept' }
    await expect(control.respond(response)).rejects.toThrow('transport closed')
    expect(events.at(-1)).toMatchObject({ type: 'native-approval-event', event: 'unknown' })
    expect(await control.respond(response)).toEqual({ status: 'expired' })
    expect(writeNative).toHaveBeenCalledOnce()
    control.received({ method: 'serverRequest/resolved', params: { threadId: 'chat', requestId: 7 } })
    expect(events.at(-1)!.event).toBe('resolved')
    control.dispose()
  })

  it('routes an exact pending user-input response and refuses mismatched questions', async () => {
    const f = fixture()
    f.control.received({
      id: 9,
      method: 'item/tool/requestUserInput',
      params: {
        ...params,
        unexpectedSecret: 'not-forwarded',
        questions: [{ id: 'question', header: 'H', question: 'Choose', unexpectedSecret: 'not-forwarded' }],
      },
    })
    const event = f.events.find(value => value.type === 'native-session-request-event')!
    expect(JSON.stringify(event)).not.toContain('not-forwarded')
    const base = { requestId: 9, reference: event.reference, threadId: 'chat' }
    expect(await f.control.respond({ ...base, turnId: params.turnId, itemId: params.itemId, decision: 'accept' }))
      .toMatchObject({ status: 'rejected' })
    expect(f.writes).toEqual([])
    expect(await f.control.respondSessionRequest({ ...base, result: { answers: { other: { answers: ['yes'] } } } }))
      .toMatchObject({ status: 'rejected' })
    expect(await f.control.respondSessionRequest({ ...base, result: { answers: { question: { answers: ['yes'] } } } }))
      .toMatchObject({ status: 'submitted' })
    expect(await f.control.respondSessionRequest({ ...base, result: { answers: { question: { answers: ['yes'] } } } }))
      .toMatchObject({ status: 'expired' })
    expect(f.writes).toEqual([{ id: 9, result: { answers: { question: { answers: ['yes'] } } } }])
    expect(f.control.desktopResponse({ id: 9, result: {} })).toBe(true)
    f.control.dispose()
  })

  it('accepts a legacy approval decision only when that exact request offered it', async () => {
    const f = fixture()
    f.control.received({
      id: 22,
      method: 'item/commandExecution/requestApproval',
      params: { ...params, availableDecisions: ['decline'] },
    })
    const event = f.events.find(value => value.type === 'native-session-request-event')!
    const base = { requestId: 22, reference: event.reference, ...params }
    expect(await f.control.respond({ ...base, decision: 'accept' })).toEqual({ status: 'rejected' })
    expect(f.writes).toEqual([])
    expect(await f.control.respond({ ...base, decision: 'decline' })).toEqual({ status: 'submitted' })
    expect(f.writes).toEqual([{ id: 22, result: { decision: 'decline' } }])
    f.control.dispose()
  })

  it('lets only the first session-tool or Desktop approval response reach the native request', async () => {
    const f = fixture()
    const method = 'item/commandExecution/requestApproval'
    f.control.received({ id: 11, method, params })
    const first = f.events.find(value => value.type === 'native-session-request-event')!
    const response = { requestId: 11, reference: first.reference, threadId: 'chat', result: { decision: 'accept' } }
    expect(await f.control.respondSessionRequest(response)).toEqual({ status: 'submitted' })
    expect(f.control.desktopResponse({ id: 11, result: { decision: 'decline' } })).toBe(true)
    expect(f.writes).toEqual([{ id: 11, result: { decision: 'accept' } }])

    f.control.received({ id: 12, method, params })
    const second = f.events.filter(value =>
      value.type === 'native-session-request-event' && value.event === 'requested'
    )
      .at(-1)!
    expect(f.control.desktopResponse({ id: 12, result: { decision: 'decline' } })).toBe(false)
    expect(await f.control.respondSessionRequest({ ...response, requestId: 12, reference: second.reference }))
      .toEqual({ status: 'expired' })
    expect(f.writes).toHaveLength(1)
    f.control.dispose()
  })

  it('does not reuse a request reference when a native request ID is reused', async () => {
    const f = fixture()
    const incoming = { id: 9, method: 'item/fileChange/requestApproval', params }
    f.control.received(incoming)
    const first = f.events.find(value => value.type === 'native-session-request-event')!
    f.control.received(incoming)
    const second = f.events.filter(value => value.type === 'native-session-request-event').at(-1)!
    expect(second.reference).not.toEqual(first.reference)
    expect(
      await f.control.respondSessionRequest({
        requestId: 9,
        reference: first.reference,
        threadId: 'chat',
        result: { decision: 'accept' },
      }),
    ).toEqual({ status: 'expired' })
    expect(f.writes).toEqual([])
    f.control.dispose()
  })

  it('does not permit an approval response to grant permissions that were not requested', async () => {
    const f = fixture()
    f.control.received({
      id: 10,
      method: 'item/permissions/requestApproval',
      params: { ...params, permissions: { fileSystem: { read: ['/requested'] }, network: { enabled: false } } },
    })
    const event = f.events.find(value => value.type === 'native-session-request-event')!
    const base = { requestId: 10, reference: event.reference, threadId: 'chat' }
    expect(await f.control.respondSessionRequest({ ...base, result: { permissions: { network: { enabled: true } } } }))
      .toMatchObject({ status: 'rejected' })
    expect(
      await f.control.respondSessionRequest({
        ...base,
        result: { permissions: { fileSystem: { read: ['/requested'] } }, scope: 'turn' },
      }),
    )
      .toMatchObject({ status: 'submitted' })
    f.control.dispose()
  })
})
