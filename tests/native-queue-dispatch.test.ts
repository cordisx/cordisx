import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  createNativeQueueGate,
  dispatchMeasuredNativeQueue,
  dispatchNativeQueue,
  nativeQueueResponse,
} from '../packages/cli/assets/launcher/native-queue-dispatch.mjs'
import { NativeLogicalWriteFence } from '../packages/cli/assets/launcher/native-logical-write-fence.mjs'
import { NativeTurnDiagnostics } from '../packages/cli/assets/launcher/native-turn-diagnostics.mjs'
import { prepareNativeQueueBinding } from '../packages/cli/src/renderer/native-queue-bind-prepare.js'
import {
  fixture as authorityFixture,
  payloadDigest as authorityPayloadDigest,
  queueId as authorityQueueId,
  scope as authorityScope,
  textDigest as authorityTextDigest,
  threadId as authorityThreadId,
} from './fixtures/native-queue-authority.js'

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

  it('dispatches a compact existing-thread queued turn without environments while fencing cwd and effort changes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cordisx-compact-queue-'))
    const auth = authorityFixture(() => path.join(dir, 'ledger'))
    const authority = auth.create()
    try {
      const options = {
        agentMode: 'full-access',
        executionHostId: 'local',
        permissionProfileId: ':danger-full-access',
        shouldSendPermissionOverrides: false,
        usePermissionSelection: false,
        permissionSelection: null,
        serviceTier: null,
        collaborationMode: {
          mode: 'default',
          settings: { developer_instructions: null, model: 'model-a', reasoning_effort: 'xhigh' },
        },
      }
      const context = {
        prompt: 'hello',
        __cordisxQueueKind: 'queue',
        turnTrigger: 'composer',
        workspaceRoots: ['/project'],
      }
      const metadata = {
        source: 'codex',
        client_type: 'desktop_app',
        browser_preview_history_requested: 'true',
      }
      const row = (await prepareNativeQueueBinding({
        threadId: authorityThreadId,
        queueId: authorityQueueId,
        text: 'hello',
        cwd: '/project',
        context,
        options,
        submissionOptions: options,
        metadata,
        admission: 'admission',
      }))!
      const { admission } = await authority.prepare(authorityScope, {
        kind: 'queue',
        threadId: authorityThreadId,
        textDigest: row.textDigest,
        payloadDigest: row.payloadDigest,
      })
      const { ticket: issued } = await authority.bind(
        authorityScope,
        admission,
        authorityThreadId,
        authorityQueueId,
        row.payloadDigest,
        row.textDigest,
        row.contextDigest,
      )
      const compactMessage = () => ({
        id: 'compact-1',
        method: 'turn/start',
        params: {
          threadId: authorityThreadId,
          clientUserMessageId: authorityQueueId,
          input: [{ type: 'text', text: 'hello', text_elements: [] }],
          cwd: null,
          permissions: null,
          approvalPolicy: null,
          approvalsReviewer: null,
          sandboxPolicy: null,
          runtimeWorkspaceRoots: null,
          model: 'model-a',
          effort: 'xhigh',
          serviceTier: null,
          multiAgentMode: 'explicitRequestOnly',
          summary: 'concise',
          personality: 'pragmatic',
          turnTrigger: 'composer',
          outputSchema: null,
          responsesapiClientMetadata: { ...metadata, workspace_kind: 'project', 'cordisx.queue_intent': issued },
        },
      })
      const runWith = async (msg: Record<string, any>, threadCwd = '/project') => {
        const f = fixture()
        f.controlCall.mockImplementation(async (method: string, params: any) => {
          if (method === 'queue-reserve') return authority.reserve(params)
          if (method === 'queue-authorize') return authority.authorize(params.requestId)
          if (method === 'queue-abandon') return authority.abandonUnsent(params.requestId, params.abandonToken)
          return authority.complete(params.requestId)
        })
        await dispatchNativeQueue(msg, {
          ...f,
          readThread: async () => ({
            thread: {
              id: authorityThreadId,
              cwd: threadCwd,
              status: { type: 'idle' },
              activePermissionProfile: { id: ':danger-full-access', extends: null },
            },
          }),
        })
        return f
      }
      // Tampered effort or changed thread cwd must fail closed before forwarding:
      const badEffort = compactMessage()
      badEffort.params.effort = 'low'
      const deniedEffort = await runWith(badEffort)
      expect(deniedEffort.forwardNative).not.toHaveBeenCalled()
      expect(deniedEffort.reject).toHaveBeenCalledOnce()

      const deniedCwd = await runWith(compactMessage(), '/other-project')
      expect(deniedCwd.forwardNative).not.toHaveBeenCalled()
      expect(deniedCwd.reject).toHaveBeenCalledOnce()

      // Matching compact turn dispatches cleanly and strips unbound workspace_kind + queue_intent:
      const ok = await runWith(compactMessage())
      expect(ok.reject).not.toHaveBeenCalled()
      expect(ok.forwardNative).toHaveBeenCalledOnce()
      const forwarded = JSON.parse(ok.forwardNative.mock.calls[0]![0] as unknown as string)
      expect(forwarded.params.model).toBe('model-a')
      expect(forwarded.params.effort).toBe('xhigh')
      expect(forwarded.params.summary).toBe('concise')
      expect(forwarded.params.responsesapiClientMetadata).toEqual(metadata)
    } finally {
      await authority.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('emits safe refusal sub-stages on queue-dispatch rejection and distinguishes idle steer preparation', async () => {
    const events: Record<string, unknown>[] = []
    const diagnostics = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event))
    const badWire = request()
    Object.assign(badWire.params, {
      environments: [{ environmentId: 'local', cwd: '/project', runtimeWorkspaceRoots: ['/project'] }],
      // Missing model and collaborationMode -> inspectNativeQueueWire throws
    })
    diagnostics.queued(badWire)
    const f = fixture()
    await dispatchMeasuredNativeQueue(badWire, diagnostics, {
      ...f,
      writeResponse: async reply => {
        diagnostics.rejected(reply)
      },
    })
    expect(events).toContainEqual(expect.objectContaining({
      event: 'model-send-stage',
      phase: 'queue-wire',
      state: 'failed',
    }))
    expect(events).toContainEqual(expect.objectContaining({
      event: 'model-failed',
      reason: 'pre-dispatch-rejected',
    }))

    // NativeQueueAuthority.prepare for steer on an idle thread rejects with a distinct, non-leaky error:
    const dir = await mkdtemp(path.join(tmpdir(), 'cordisx-idle-steer-'))
    const auth = authorityFixture(() => path.join(dir, 'ledger'))
    auth.state.thread.idle = true
    auth.state.thread.activeTurnId = undefined
    const authority = auth.create()
    try {
      await expect(
        authority.prepare(authorityScope, {
          kind: 'steer',
          threadId: authorityThreadId,
          textDigest: authorityTextDigest,
          payloadDigest: authorityPayloadDigest,
        }),
      ).rejects.toThrow('Queue steer requires an active turn')
    } finally {
      await authority.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
