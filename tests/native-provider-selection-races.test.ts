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
  it('synchronizes a stale native model internally before sending the Host selection once', async () => {
    const h = await harness(false, true)
    const scopeNow = { ...scope, threadId: 'thread-1' }
    const intended = { providerId: 'a', model: 'a-model' }
    h.setAuthority({ scope: scopeNow, idle: true, effective: { providerId: 'a', model: 'stale-model' } })
    h.synchronizeEffective.mockClear()
    h.synchronizeEffective.mockImplementationOnce(async selected => {
      h.setAuthority({ scope: scopeNow, idle: true, effective: selected })
    })
    const send = h.client.submitHook(descriptor)
    expect(await send).toEqual({ allow: true })
    expect(h.synchronizeEffective).toHaveBeenCalledExactlyOnceWith(intended)
    expect(h.channel.submissionPrepare).toHaveBeenCalledOnce()
    expect(h.notice).not.toHaveBeenCalled()
  })

  it('does not send the old model if the user chooses another while stale state is being synchronized', async () => {
    const h = await harness(false, true)
    const scopeNow = { ...scope, threadId: 'thread-1' }
    h.setAuthority({ scope: scopeNow, idle: true, effective: { providerId: 'a', model: 'stale-model' } })
    const synchronization = deferred<void>()
    h.synchronizeEffective.mockClear()
    h.synchronizeEffective.mockImplementationOnce(async () => await synchronization.promise)
    const send = h.client.submitHook(descriptor)
    await vi.waitFor(() => expect(h.synchronizeEffective).toHaveBeenCalledOnce())
    h.setProjection({ available: true, revision: 3, effective: { providerId: 'a', model: 'new-model' } })
    h.setAuthority({ scope: scopeNow, idle: true, effective: { providerId: 'a', model: 'new-model' } })
    await h.client.refresh()
    synchronization.resolve()
    expect(await send).toEqual({ allow: false })
    expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
    expect(h.client.snapshot().effective).toEqual({ providerId: 'a', model: 'new-model' })
  })
  it('does not restore an old model over a newer native user choice while a real synchronizer is pending', async () => {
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
    const finishNativeSetter = deferred<void>()
    const control = {
      get model() {
        return nativeModel
      },
      selectModel: vi.fn(async (model: string) => {
        await finishNativeSetter.promise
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
    const send = h.client.submitHook(descriptor)
    await vi.waitFor(() => expect(control.selectModel).toHaveBeenCalledOnce())
    nativeModel = 'user-new-model'
    update()
    finishNativeSetter.resolve()
    await send
    expect(nativeModel).toBe('user-new-model')
    expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
  })
})
