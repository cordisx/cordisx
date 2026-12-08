import { describe, expect, it, vi } from 'vitest'
import {
  createNativeQueueGate,
  dispatchNativeQueue,
  nativeQueueResponse,
} from '../packages/cli/assets/launcher/native-queue-dispatch.mjs'
import { NativeLogicalWriteFence } from '../packages/cli/assets/launcher/native-logical-write-fence.mjs'

const ticket = 'a'.repeat(43)
function request() {
  return {
    id: 'request',
    method: 'turn/start',
    params: {
      threadId: 'thread',
      clientUserMessageId: 'row',
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
      responsesapiClientMetadata: { client_type: 'desktop_app', 'cordisx.queue_intent': ticket },
    },
  }
}
function fixture() {
  const switching = new Set<string>()
  const logicalWriteFence = new NativeLogicalWriteFence()
  const gate = createNativeQueueGate({
    logicalWriteFence,
    switching,
    recoveringTurns: new Set(),
    lifecyclePending: () => false,
  })
  const controlCall = vi.fn(async (kind: string, _params?: unknown) =>
    kind === 'queue-reserve'
      ? {
        selection: { threadId: 'thread', providerId: 'provider', model: 'model' },
        abandonToken: 'b'.repeat(43),
        privateConfig: {},
      }
      : true
  )
  const forwardNative = vi.fn(async () => undefined)
  const reject = vi.fn(async () => undefined)
  const tracking = {
    uncertain: vi.fn(async () => undefined),
    pinQueue: vi.fn(async () => true),
    unpinQueue: vi.fn(async () => undefined),
  }
  const desktopCalls = new Map()
  return { gate, logicalWriteFence, switching, controlCall, forwardNative, reject, tracking, desktopCalls }
}

describe('queued native dispatch', () => {
  it('passes image presence to the authorized queue route and reports a known non-dispatch', async () => {
    const f = fixture()
    const message = request()
    message.params.input[0]!.text = '\n# Files mentioned by the user:\n\n## My request:\nhello\n'
    message.params.input.push({ type: 'localImage', path: '/synthetic/image.png' } as never)
    f.controlCall.mockImplementation(async kind =>
      kind === 'queue-reserve'
        ? { selection: { threadId: 'thread', providerId: 'provider', model: 'model' }, abandonToken: 'b'.repeat(43) }
        : kind === 'queue-authorize'
        ? 'image-unavailable'
        : true
    )
    expect(await dispatchNativeQueue(message, f)).toBe(true)
    expect(f.controlCall).toHaveBeenCalledWith('queue-reserve', expect.objectContaining({ hasImage: true }))
    expect(f.forwardNative).not.toHaveBeenCalled()
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining('was not sent'), 'CX-SEND-IMAGE')
  })
  it('fences concurrent thread writes and allows only its reserved request through', () => {
    const f = fixture()
    const token = f.gate.begin('thread')
    expect(f.switching.has('thread')).toBe(true)
    expect(f.gate.permits({ method: 'thread/read', params: { threadId: 'thread' } })).toBe(true)
    expect(f.gate.permits({ method: 'turn/start', params: { threadId: 'thread' } })).toBe(false)
    expect(f.gate.permits({ method: 'thread/settings/update', params: { threadId: 'thread' } })).toBe(false)
    expect(f.gate.permits({ method: 'turn/start', params: { threadId: 'thread' } }, token)).toBe(true)
    expect(f.gate.permits({ method: 'turn/start', params: { threadId: 'other' } })).toBe(true)
    expect(() => f.gate.begin('thread')).toThrow()
    f.gate.end('thread', token)
    expect(f.switching.has('thread')).toBe(false)
  })

  it('refuses admission when an earlier native mutation is still in flight', () => {
    const f = fixture()
    f.logicalWriteFence.enter({ id: 1, method: 'thread/settings/update', params: { threadId: 'thread' } })
    expect(() => f.gate.begin('thread')).toThrow()
    f.logicalWriteFence.complete({ id: 1, result: {} })
    expect(f.gate.begin('thread')).toBeTypeOf('string')
  })

  it('fences an active thread while admitting only its exact observed follow-up', () => {
    const f = fixture()
    f.logicalWriteFence.complete({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn-a' } } })
    expect(() => f.gate.begin('thread')).toThrow()
    expect(() => f.gate.begin('thread', 'turn-b')).toThrow()
    const token = f.gate.begin('thread', 'turn-a')
    expect(f.gate.permits({ method: 'turn/steer', params: { threadId: 'thread' } })).toBe(false)
    expect(f.gate.permits({ method: 'turn/steer', params: { threadId: 'thread' } }, token)).toBe(true)
    expect(() => f.gate.begin('thread', 'turn-a')).toThrow()
    f.gate.end('thread', token)
    f.logicalWriteFence.complete({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-a' } } })
    expect(() => f.gate.begin('thread', 'turn-a')).toThrow()
  })

  it('reserves, validates and claims exactly once before forwarding without the private marker', async () => {
    const f = fixture()
    expect(await dispatchNativeQueue(request(), f)).toBe(true)
    expect(f.controlCall.mock.calls.map(([kind]) => kind)).toEqual(['queue-reserve', 'queue-authorize'])
    expect(f.forwardNative).toHaveBeenCalledOnce()
    const forwarded = JSON.parse(f.forwardNative.mock.calls[0]![0] as unknown as string)
    expect(forwarded.params.responsesapiClientMetadata).toEqual({ client_type: 'desktop_app' })
    expect(forwarded.params.model).toBe('model')
    expect(f.desktopCalls.get('request')).toEqual({ queue: true, method: 'turn/start' })
    expect(f.switching.has('thread')).toBe(false)
  })

  it('does not pass unbound native workspace metadata on to the provider', async () => {
    const f = fixture()
    const originalMessage = request()
    Object.assign(originalMessage.params.responsesapiClientMetadata, { workspace_kind: 'projectless' })
    expect(await dispatchNativeQueue(structuredClone(originalMessage), { ...f, originalMessage })).toBe(true)
    expect(f.forwardNative).toHaveBeenCalledOnce()
    const forwarded = JSON.parse(f.forwardNative.mock.calls[0]![0] as unknown as string)
    expect(forwarded.params.responsesapiClientMetadata).toEqual({ client_type: 'desktop_app' })
  })

  it('forwards an immediate follow-up only for its expected active turn', async () => {
    const f = fixture()
    f.logicalWriteFence.complete({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn-a' } } })
    const initial = request()
    const steer = { ...initial, method: 'turn/steer', params: { ...initial.params, expectedTurnId: 'turn-a' } }
    expect(await dispatchNativeQueue(steer, f)).toBe(true)
    expect(f.controlCall.mock.calls[0]?.[1]).toMatchObject({ kind: 'steer', expectedTurnId: 'turn-a' })
    expect(f.forwardNative).toHaveBeenCalledOnce()
    const forwarded = JSON.parse(f.forwardNative.mock.calls[0]![0] as unknown as string)
    expect(forwarded.method).toBe('turn/steer')
    expect(forwarded.params.expectedTurnId).toBe('turn-a')
    expect(forwarded.params).not.toHaveProperty('model')
    expect(f.desktopCalls.get('request')).toEqual({ queue: true, method: 'turn/steer', expectedTurnId: 'turn-a' })
  })

  it('does not write if the reserved target or service binding cannot be validated', async () => {
    const wrongTarget = fixture()
    wrongTarget.controlCall.mockImplementationOnce(async () => ({
      selection: { threadId: 'different-thread', providerId: 'provider', model: 'model' },
      abandonToken: 'b'.repeat(43),
    }))
    expect(await dispatchNativeQueue(request(), wrongTarget)).toBe(true)
    expect(wrongTarget.forwardNative).not.toHaveBeenCalled()
    expect(wrongTarget.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))

    const unavailable = fixture()
    unavailable.controlCall.mockImplementation(async kind =>
      kind === 'queue-reserve'
        ? {
          selection: { threadId: 'thread', providerId: 'provider', model: 'model' },
          abandonToken: 'b'.repeat(43),
        }
        : kind !== 'queue-authorize'
    )
    expect(await dispatchNativeQueue(request(), unavailable)).toBe(true)
    expect(unavailable.forwardNative).not.toHaveBeenCalled()
    expect(unavailable.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))
  })

  it('forwards exactly the authorized text after the native builder adds a newline', async () => {
    const f = fixture()
    f.logicalWriteFence.complete({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn-a' } } })
    f.controlCall.mockImplementation(async (kind: string) =>
      kind === 'queue-reserve'
        ? {
          selection: { threadId: 'thread', providerId: 'provider', model: 'model' },
          abandonToken: 'b'.repeat(43),
          stripFinalNewline: true,
        }
        : true
    )
    const initial = request()
    initial.params.input[0]!.text = 'hello\n\n'
    const steer = { ...initial, method: 'turn/steer', params: { ...initial.params, expectedTurnId: 'turn-a' } }
    expect(await dispatchNativeQueue(steer, f)).toBe(true)
    const forwarded = JSON.parse(f.forwardNative.mock.calls[0]![0] as unknown as string)
    expect(forwarded.params.input[0].text).toBe('hello\n')
    expect(f.controlCall.mock.calls[0]?.[1]).toHaveProperty('newlinePayloadDigest')
  })

  it('reports an uncertain result if native steer did not acknowledge the authorized turn', () => {
    const operation = { queue: true, method: 'turn/steer', expectedTurnId: 'turn-a' }
    const good = { id: 'request', result: { turnId: 'turn-a' } }
    expect(nativeQueueResponse(good, operation, 'original response')).toBe('original response')
    const refused = { id: 'request', error: { code: -32600, message: 'not active' } }
    expect(nativeQueueResponse(refused, operation, 'original error')).toBe('original error')
    for (const result of [{}, { turnId: 'turn-b' }]) {
      expect(nativeQueueResponse({ id: 'request', result }, operation, 'unsafe response'))
        .toMatchObject({ id: 'request', error: { message: expect.stringContaining('unknown') } })
    }
    expect(nativeQueueResponse({ id: 'request', error: null }, operation, 'unsafe response'))
      .toMatchObject({ error: { message: expect.stringContaining('unknown') } })
    expect(nativeQueueResponse({ ...refused, result: { turnId: 'turn-a' } }, operation, 'ambiguous response'))
      .toMatchObject({ error: { message: expect.stringContaining('unknown') } })
  })

  it('rejects an immediate follow-up whose active turn changed during preparation', async () => {
    const f = fixture()
    const initial = request()
    const originalMessage = {
      ...initial,
      method: 'turn/steer',
      params: { ...initial.params, expectedTurnId: 'turn-a' },
    }
    const changed = structuredClone(originalMessage)
    changed.params.expectedTurnId = 'turn-b'
    expect(await dispatchNativeQueue(changed, { ...f, originalMessage })).toBe(true)
    expect(f.controlCall).not.toHaveBeenCalled()
    expect(f.forwardNative).not.toHaveBeenCalled()
  })

  it('rejects unsupported changes before claim and treats failed writes as unknown', async () => {
    const invalid = fixture()
    const changed = request()
    Object.assign(changed.params, { cwd: '/unapproved' })
    expect(await dispatchNativeQueue(changed, invalid)).toBe(true)
    expect(invalid.controlCall.mock.calls.map(([kind]) => kind)).toEqual(['queue-reserve', 'queue-complete'])
    expect(invalid.forwardNative).not.toHaveBeenCalled()
    expect(invalid.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))

    const uncertain = fixture()
    uncertain.forwardNative.mockRejectedValueOnce(new Error('write interrupted'))
    expect(await dispatchNativeQueue(request(), uncertain)).toBe(true)
    expect(uncertain.tracking.uncertain).toHaveBeenCalledOnce()
    expect(uncertain.reject).toHaveBeenCalledWith(expect.stringContaining('unknown'))
    expect(uncertain.controlCall.mock.calls.map(([kind]) => kind)).toEqual([
      'queue-reserve',
      'queue-authorize',
      'queue-complete',
    ])
  })

  it('releases an authorized row when its bound native route is known to have changed before the write', async () => {
    const f = fixture()
    f.forwardNative.mockRejectedValueOnce(Object.assign(new Error('route changed'), { nativeNotWritten: true }))
    expect(await dispatchNativeQueue(request(), f)).toBe(true)
    expect(f.tracking.uncertain).not.toHaveBeenCalled()
    expect(f.controlCall.mock.calls.map(([kind]) => kind)).toEqual([
      'queue-reserve',
      'queue-authorize',
      'queue-abandon',
    ])
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))
  })

  it('rejects stale execution settings before claiming the queued row', async () => {
    const f = fixture()
    f.tracking.pinQueue.mockResolvedValueOnce(false)
    expect(await dispatchNativeQueue(request(), f)).toBe(true)
    expect(f.controlCall.mock.calls.map(([kind]) => kind)).toEqual(['queue-reserve', 'queue-complete'])
    expect(f.forwardNative).not.toHaveBeenCalled()
    expect(f.tracking.unpinQueue).not.toHaveBeenCalled()
  })

  it('releases the exact claim when execution changes after authorization and before the native write', async () => {
    const f = fixture()
    f.tracking.pinQueue.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await dispatchNativeQueue(request(), f)).toBe(true)
    expect(f.controlCall.mock.calls.map(([kind]) => kind)).toEqual([
      'queue-reserve',
      'queue-authorize',
      'queue-abandon',
    ])
    expect(f.controlCall).toHaveBeenLastCalledWith('queue-abandon', {
      requestId: 'request',
      abandonToken: 'b'.repeat(43),
    })
    expect(f.forwardNative).not.toHaveBeenCalled()
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))
  })

  it('does not forward after the active turn finishes during authorization', async () => {
    const f = fixture()
    f.logicalWriteFence.complete({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn-a' } } })
    f.tracking.pinQueue.mockImplementationOnce(async () => true).mockImplementationOnce(async () => {
      f.logicalWriteFence.complete({
        method: 'turn/completed',
        params: { threadId: 'thread', turn: { id: 'turn-a' } },
      })
      return true
    })
    const initial = request()
    const steer = { ...initial, method: 'turn/steer', params: { ...initial.params, expectedTurnId: 'turn-a' } }
    expect(await dispatchNativeQueue(steer, f)).toBe(true)
    expect(f.forwardNative).not.toHaveBeenCalled()
    expect(f.controlCall.mock.calls.map(([kind]) => kind)).toEqual([
      'queue-reserve',
      'queue-authorize',
      'queue-abandon',
    ])
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))
  })

  it('reports an unavailable retry state when the release cannot be confirmed', async () => {
    const f = fixture()
    f.tracking.pinQueue.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    f.controlCall.mockImplementation(async (kind: string) => {
      if (kind === 'queue-reserve') {
        return {
          selection: { threadId: 'thread', providerId: 'provider', model: 'model' },
          abandonToken: 'b'.repeat(43),
        }
      }
      if (kind === 'queue-abandon') throw new Error('control disconnected')
      return true
    })
    expect(await dispatchNativeQueue(request(), f)).toBe(true)
    expect(f.forwardNative).not.toHaveBeenCalled()
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining('retry state is unavailable'))
    expect(f.controlCall.mock.calls.map(([kind]) => kind)).toContain('queue-complete')
  })

  it('rejects payload changes between the raw request and execution preparation', async () => {
    const f = fixture()
    const originalMessage = request()
    const changed = structuredClone(originalMessage)
    changed.params.input[0]!.text = 'different'
    expect(await dispatchNativeQueue(changed, { ...f, originalMessage })).toBe(true)
    expect(f.controlCall).not.toHaveBeenCalled()
    expect(f.forwardNative).not.toHaveBeenCalled()
    expect(f.reject).toHaveBeenCalledWith(expect.stringContaining('not sent'))
  })

  it('rejects a changed browser-context setting between request and preparation', async () => {
    const f = fixture()
    const originalMessage = request()
    Object.assign(originalMessage.params.responsesapiClientMetadata, { browser_preview_history_requested: 'true' })
    const changed = structuredClone(originalMessage)
    Object.assign(changed.params.responsesapiClientMetadata, { browser_preview_history_requested: 'thread_attachment' })
    expect(await dispatchNativeQueue(changed, { ...f, originalMessage })).toBe(true)
    expect(f.controlCall).not.toHaveBeenCalled()
    expect(f.forwardNative).not.toHaveBeenCalled()
  })

  it('rejects a changed app context between the original and prepared steer request', async () => {
    const f = fixture()
    const original = request()
    const originalMessage = {
      ...original,
      method: 'turn/steer',
      params: {
        ...original.params,
        expectedTurnId: 'turn-a',
        additionalContext: { selected_page: { kind: 'opaque', value: 'original' } },
      },
    }
    const changed = structuredClone(originalMessage)
    changed.params.additionalContext.selected_page.value = 'changed'
    expect(await dispatchNativeQueue(changed, { ...f, originalMessage })).toBe(true)
    expect(f.controlCall).not.toHaveBeenCalled()
    expect(f.forwardNative).not.toHaveBeenCalled()
  })
})
