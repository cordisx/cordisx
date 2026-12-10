import { describe, expect, it, vi } from 'vitest'
import { harness, pendingThread, threadAction, threadScope } from './fixtures/native-submission-controller-harness.js'
import { actionOf } from '../packages/cli/src/launcher/native-submission-cdp-validation.js'
import { nativeMarkedRequestRpc } from '../packages/cli/src/launcher/native-marked-request-rpc.js'

const action = { ...threadAction, intent: 'resume-interrupted' as const, resumeTurnId: 'interrupted-turn' }
function fixture(options: Parameters<typeof harness>[0] = {}) {
  let turnId: string | undefined = 'interrupted-turn'
  const lease = {
    provider: {},
    serviceGeneration: 'remote-service',
    validate: vi.fn(async () => true),
    dispose: vi.fn(async () => {}),
  }
  const remote = vi.fn(async () => lease)
  const h = harness({
    scope: threadScope,
    providerSource: () => 'remote',
    prepareRemoteProvider: remote,
    readInterruptedTurn: async () => turnId,
    ...options,
  })
  const request = (token: string) => ({
    method: 'turn/start' as const,
    threadId: threadScope.threadId,
    operationToken: token,
    requestId: 'request',
    resumeInterrupted: true,
  })
  return {
    ...h,
    lease,
    remote,
    request,
    setTurn: (id?: string) => {
      turnId = id
    },
  }
}

describe('exact interrupted resume authority', () => {
  it('issues a fresh one-request grant and retains its binding after native success', async () => {
    const h = fixture()
    const prepared = await h.controller.prepareSubmission(threadScope, action)
    if (prepared.kind !== 'allow-original') throw new Error('not admitted')
    const request = h.request(prepared.operationToken)
    expect(await h.controller.consumeMarkedRequest(request)).toMatchObject({ kind: 'dispatch', model: 'model-a' })
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(true)
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(false)
    await h.controller.completeMarkedRequest({ ...request, succeeded: true })
    expect(h.lease.dispose).not.toHaveBeenCalled()
    expect(h.commitEffective).not.toHaveBeenCalled()
    await h.controller.dispose()
    expect(h.lease.dispose).toHaveBeenCalledOnce()
  })

  it.each([pendingThread, { ...pendingThread, sendOnly: true }])(
    'rejects pending selections without applying them',
    async pending => {
      const h = fixture({ pending })
      expect((await h.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
      expect(h.remote).not.toHaveBeenCalled()
      expect(h.switchThread).not.toHaveBeenCalled()
      expect(h.clearPending).not.toHaveBeenCalled()
    },
  )

  it('rejects draft, wrong thread, missing turn, fork intent and outstanding provider intent', async () => {
    const h = fixture()
    for (
      const candidate of [{ ...action, resumeTurnId: undefined }, { ...action, threadId: 'wrong' }, {
        ...action,
        continuationAvailable: true,
      }]
    ) {
      expect((await h.controller.prepareSubmission(threadScope, candidate)).kind).toBe('reject')
    }
    expect((await h.controller.prepareSubmission({ ...threadScope, threadId: undefined }, action)).kind).toBe('reject')
    h.setSnapshot({
      revision: 4,
      effective: { providerId: 'provider-a', model: 'model-a' },
      pendingProviderIntent: { providerId: 'provider-b', generation: 4 },
    })
    expect((await h.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    expect(h.remote).not.toHaveBeenCalled()
  })

  it.each([undefined, 'newer-turn'])('rejects a latest turn differing from the user-selected turn (%s)', async turn => {
    const h = fixture()
    h.setTurn(turn)
    expect((await h.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    expect(h.remote).not.toHaveBeenCalled()
  })

  it.each(['consume', 'authorize'] as const)('rechecks the interrupted turn at %s', async stage => {
    const h = fixture()
    const prepared = await h.controller.prepareSubmission(threadScope, action)
    if (prepared.kind !== 'allow-original') throw new Error('not admitted')
    const request = h.request(prepared.operationToken)
    if (stage === 'authorize') expect((await h.controller.consumeMarkedRequest(request)).kind).toBe('dispatch')
    h.setTurn('newer-turn')
    if (stage === 'consume') expect((await h.controller.consumeMarkedRequest(request)).kind).toBe('reject')
    else expect(await h.controller.authorizeMarkedRequest(request)).toBe(false)
    expect(h.lease.dispose).toHaveBeenCalledOnce()
  })

  it('requires the protocol-derived empty-input resume witness', async () => {
    const h = fixture()
    const prepared = await h.controller.prepareSubmission(threadScope, action)
    if (prepared.kind !== 'allow-original') throw new Error('not admitted')
    expect(
      await h.controller.consumeMarkedRequest({ ...h.request(prepared.operationToken), resumeInterrupted: undefined }),
    )
      .toEqual({ kind: 'reject', reason: 'request-mismatch' })
  })

  it('rejects duplicate clicks and permits a new grant after canceling the old one', async () => {
    const h = fixture()
    const first = await h.controller.prepareSubmission(threadScope, action)
    if (first.kind !== 'allow-original') throw new Error('not admitted')
    expect((await h.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    await h.controller.cancel({ scope: threadScope, id: first.operationToken })
    const next = await h.controller.prepareSubmission(threadScope, action)
    expect(next.kind).toBe('allow-original')
    if (next.kind === 'allow-original') expect(next.operationToken).not.toBe(first.operationToken)
    await h.controller.dispose()
  })

  it('rechecks after remote preparation and fails closed if the authoritative reader is unavailable', async () => {
    const h = fixture()
    h.remote.mockImplementationOnce(async () => {
      h.setTurn('changed')
      return h.lease
    })
    expect((await h.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    expect(h.lease.dispose).toHaveBeenCalledOnce()
    const absent = fixture({ readInterruptedTurn: undefined })
    expect((await absent.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
  })

  it('does not invoke logical migration for a native built-in resume', async () => {
    const prepare = vi.fn(async () => ({ state: 'unavailable' as const }))
    const h = fixture({ providerSource: () => 'config', logicalTurns: { prepare } as any })
    expect(await h.controller.prepareSubmission(threadScope, action)).toEqual({ kind: 'pass-through' })
    expect(prepare).not.toHaveBeenCalled()
  })

  it('rejects native resume when persisted thread provider or source mismatches', async () => {
    const mismatched = fixture({
      providerSource: () => 'config',
      readThreadProvider: async () => 'aiden',
    })
    expect((await mismatched.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    const unknown = fixture({ providerSource: () => undefined })
    expect((await unknown.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    const managed = fixture({ providerSource: () => 'managed' })
    expect((await managed.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    let source: 'config' | 'remote' = 'config'
    const drifted = fixture({
      providerSource: () => source,
      readThreadProvider: async () => 'provider-a',
      validateSelection: async () => {
        source = 'remote'
        return true
      },
    })
    expect((await drifted.controller.prepareSubmission(threadScope, action)).kind).toBe('reject')
    const matched = fixture({
      providerSource: () => 'config',
      readThreadProvider: async () => 'provider-a',
    })
    expect(await matched.controller.prepareSubmission(threadScope, action)).toEqual({ kind: 'pass-through' })
    const openai = fixture({
      providerSource: () => undefined,
      readThreadProvider: async () => 'openai',
    })
    openai.setSnapshot({ revision: 4, effective: { providerId: 'openai', model: 'gpt-6.1-terra' } })
    expect(await openai.controller.prepareSubmission(threadScope, action)).toEqual({ kind: 'pass-through' })
  })

  it('validates the explicit action and forwards only a true protocol witness through the private RPC', async () => {
    expect(actionOf(action)).toEqual(action)
    for (const candidate of [{ ...action, resumeTurnId: undefined }, { ...threadAction, resumeTurnId: 'unexpected' }]) {
      expect(() => actionOf(candidate)).toThrow()
    }
    const h = fixture()
    const consume = vi.spyOn(h.controller, 'consumeMarkedRequest').mockResolvedValue({
      kind: 'reject',
      reason: 'unknown-token',
    })
    await nativeMarkedRequestRpc(
      {
        type: 'consume',
        method: 'turn/start',
        token: 'token',
        requestId: 'id',
        threadId: 'thread',
        resumeInterrupted: true,
      },
      h.controller,
      undefined,
      undefined,
    )
    expect(consume).toHaveBeenCalledWith({
      method: 'turn/start',
      operationToken: 'token',
      requestId: 'id',
      threadId: 'thread',
      resumeInterrupted: true,
    })
  })
})
