import { describe, expect, it, vi } from 'vitest'
import { NativeModelSelectionSynchronizer } from '../packages/cli/src/renderer/native-model-selection-synchronizer.js'
import {
  type MutableNativeSubmitAuthority,
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionProjection,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1 }
const pending = { providerId: 'b', model: 'b-model', generation: 2 }
const descriptor = {
  target: 'worktree',
  thread: false,
  response: false,
  followUp: undefined,
  followUpThread: undefined,
  defaultAction: 'steer',
  explicitAction: undefined,
  edit: undefined,
  promptOverride: false,
}
const token = 'exact-operation-token'
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
async function harness(hasPending = true, existing = false, effort?: 'low' | 'high' | 'max') {
  let authority: MutableNativeSubmitAuthority = {
    scope: { ...scope, ...(existing ? { threadId: 'thread-1' } : {}) },
    idle: true,
  }
  let projection: NativeProviderSelectionProjection = {
    available: true,
    revision: 2,
    effective: { providerId: 'a', model: 'a-model' },
    ...(hasPending ? { pending } : {}),
  }
  const channel = {
    selectionDiscard: vi.fn(async () => {
      projection = { available: true, revision: projection.revision + 1, effective: projection.effective }
      return projection
    }),
    selectionRead: vi.fn(async () => projection),
    selectionSelect: vi.fn<NativeProviderSelectionCommandChannel['selectionSelect']>(async input => ({
      status: 'accepted',
      revision: (input.expectedRevision ?? 2) + 1,
      effective: existing ? { providerId: input.providerId, model: input.model } : projection.effective!,
      ...(existing ? {} : { pending: { providerId: input.providerId, model: input.model, generation: 3 } }),
    })),
    submissionPrepare: vi.fn<NativeProviderSelectionCommandChannel['submissionPrepare']>(async () =>
      hasPending ? { status: 'allow-original', operationToken: token } : { status: 'pass-through' }
    ),
    submissionConfirm: vi.fn<NativeProviderSelectionCommandChannel['submissionConfirm']>(async () => ({
      status: 'allow-original',
      operationToken: token,
      projection: { available: true, revision: 97, effective: { providerId: 'b', model: 'b-model' } },
    })),
    submissionConfirmLogical: vi.fn<NonNullable<NativeProviderSelectionCommandChannel['submissionConfirmLogical']>>(),
    submissionCancel: vi.fn(async () => undefined),
  }
  const notice = vi.fn()
  const synchronizeEffective = vi.fn(async () => {})
  const client = new NativeProviderSelectionClient(
    channel,
    () => authority,
    notice,
    synchronizeEffective,
    () => 'operation-id',
    () => effort,
  )
  await client.refresh()
  return {
    client,
    channel,
    notice,
    synchronizeEffective,
    setAuthority(next: MutableNativeSubmitAuthority) {
      authority = next
    },
    setProjection(next: NativeProviderSelectionProjection) {
      projection = next
    },
  }
}

describe('native send selection races', () => {
  it.each(['model', 'effort', 'tier'] as const)(
    'does not release a tokenless ordinary send after an actual native %s change during preparation',
    async change => {
      const h = await harness(false, true)
      const initial: MutableNativeSubmitAuthority = {
        scope: { ...scope, threadId: 'thread-1' },
        idle: true,
        effective: { providerId: 'a', model: 'a-model' },
        reasoningEffort: 'high',
        serviceTier: 'default',
      }
      h.setAuthority(initial)
      const prepare = deferred<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>>()
      h.channel.submissionPrepare.mockReturnValueOnce(prepare.promise)
      const send = h.client.submitHook(descriptor)
      await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
      if (change === 'model') h.setAuthority({ ...initial, effective: { providerId: 'a', model: 'other' } })
      if (change === 'effort') h.setAuthority({ ...initial, reasoningEffort: 'low' })
      if (change === 'tier') h.setAuthority({ ...initial, serviceTier: 'priority' })
      prepare.resolve({ status: 'pass-through' })
      expect(await send).toEqual({ allow: false })
    },
  )

  it('keeps a Host-token send when a concurrent read reports the same selection', async () => {
    const h = await harness(false, true)
    h.setAuthority({
      scope: { ...scope, threadId: 'thread-1' },
      idle: true,
      effective: { providerId: 'a', model: 'a-model' },
    })
    const firstRead = deferred<NativeProviderSelectionProjection>()
    const prepare = deferred<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>>()
    h.channel.selectionRead.mockReturnValueOnce(firstRead.promise)
    h.channel.submissionPrepare.mockReturnValueOnce(prepare.promise)
    const refresh = h.client.refresh()
    const action = { ...descriptor, target: 'local', thread: 'thread-1', followUp: 'local', followUpThread: 'thread-1' }
    const send = h.client.submitHook(action)
    firstRead.resolve(h.client.snapshot())
    await refresh
    await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
    await h.client.refresh()
    prepare.resolve({ status: 'allow-original', operationToken: token })
    expect(await send).toEqual({ allow: true, operationToken: token })
    expect(h.channel.submissionCancel).not.toHaveBeenCalled()
  })
  it('keeps the Host-bound model when the native control initially reports a stale value', async () => {
    const h = await harness(false, true)
    const scopeNow = { ...scope, threadId: 'thread-1' }
    h.setAuthority({ scope: scopeNow, idle: true, effective: { providerId: 'a', model: 'stale-model' } })
    h.synchronizeEffective.mockClear()
    h.channel.submissionPrepare.mockResolvedValueOnce({ status: 'allow-original', operationToken: token })
    expect(
      await h.client.submitHook({
        ...descriptor,
        target: 'local',
        thread: 'thread-1',
        followUp: 'local',
        followUpThread: 'thread-1',
      }),
    ).toEqual({ allow: true, operationToken: token })
    expect(h.synchronizeEffective).not.toHaveBeenCalled()
    expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
    expect(h.notice).not.toHaveBeenCalled()
  })

  it('cancels the old Host token if the user chooses another model while preparation is pending', async () => {
    const h = await harness(false, true)
    const scopeNow = { ...scope, threadId: 'thread-1' }
    h.setAuthority({ scope: scopeNow, idle: true, effective: { providerId: 'a', model: 'stale-model' } })
    const preparation = deferred<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>>()
    h.channel.submissionPrepare.mockReturnValueOnce(preparation.promise)
    h.synchronizeEffective.mockClear()
    const send = h.client.submitHook({
      ...descriptor,
      target: 'local',
      thread: 'thread-1',
      followUp: 'local',
      followUpThread: 'thread-1',
    })
    await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
    h.setProjection({ available: true, revision: 3, effective: { providerId: 'a', model: 'new-model' } })
    h.setAuthority({ scope: scopeNow, idle: true, effective: { providerId: 'a', model: 'new-model' } })
    await h.client.refresh()
    preparation.resolve({ status: 'allow-original', operationToken: token })
    expect(await send).toEqual({ allow: false })
    expect(h.channel.submissionCancel).toHaveBeenCalledWith({ scope: scopeNow, id: token })
    expect(h.synchronizeEffective).not.toHaveBeenCalled()
    expect(h.client.snapshot().effective).toEqual({ providerId: 'a', model: 'new-model' })
  })

  it('never invokes the unsafe native setter or dispatches the old token after a direct model choice', async () => {
    const h = await harness(false, true)
    const currentScope = { ...scope, threadId: 'thread-1' }
    let nativeModel = 'stale-model'
    const update = () =>
      h.setAuthority({
        scope: currentScope,
        idle: true,
        effective: { providerId: 'a', model: nativeModel },
      })
    update()
    const control = {
      get model() {
        return nativeModel
      },
      selectModel: vi.fn(async (model: string) => {
        nativeModel = model
        update()
      }),
    }
    const synchronizer = new NativeModelSelectionSynchronizer()
    h.synchronizeEffective.mockClear()
    h.synchronizeEffective.mockImplementationOnce(async selected => {
      await synchronizer.synchronize({
        scopeKey: 'thread-1',
        model: selected.model,
        effort: undefined,
        verifyEffort: false,
        readControl: () => control,
        assertCurrent: () => {},
      })
    })
    const preparation = deferred<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>>()
    h.channel.submissionPrepare.mockReturnValueOnce(preparation.promise)
    const send = h.client.submitHook({
      ...descriptor,
      target: 'local',
      thread: 'thread-1',
      followUp: 'local',
      followUpThread: 'thread-1',
    })
    await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
    nativeModel = 'user-new-model'
    update()
    preparation.resolve({ status: 'allow-original', operationToken: token })
    expect(await send).toEqual({ allow: false })
    expect(nativeModel).toBe('user-new-model')
    expect(control.selectModel).not.toHaveBeenCalled()
    expect(h.channel.submissionCancel).toHaveBeenCalledWith({ scope: currentScope, id: token })
  })
})
