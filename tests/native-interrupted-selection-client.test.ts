import { describe, expect, it, vi } from 'vitest'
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

const resumeDescriptor = {
  ...descriptor,
  target: 'local',
  thread: 'thread-1',
  followUp: 'local',
  followUpThread: 'thread-1',
  resumeInterrupted: true,
  resumeTurnId: 'stopped-turn',
}
const resumeAuthority = {
  scope: { ...scope, threadId: 'thread-1', composerId: 'composer' },
  idle: true,
  effective: { providerId: 'a', model: 'a-model' },
  reasoningEffort: 'high' as const,
  serviceTier: 'default' as const,
  nativeControlSignature: 'native-control',
}
it('authorizes an interrupted resume with an exact current idle selection, not a logical continuation', async () => {
  const h = await harness(false, true)
  h.setAuthority(resumeAuthority)
  h.synchronizeEffective.mockClear()
  h.channel.submissionPrepare.mockResolvedValueOnce({ status: 'allow-original', operationToken: token })
  expect(await h.client.submitHook(resumeDescriptor)).toEqual({ allow: true, operationToken: token })
  expect(h.channel.submissionPrepare).toHaveBeenCalledWith(expect.objectContaining({
    action: expect.objectContaining({ intent: 'resume-interrupted', resumeTurnId: 'stopped-turn' }),
  }))
  expect(h.synchronizeEffective).not.toHaveBeenCalled()
  h.channel.submissionPrepare.mockResolvedValueOnce({ status: 'allow-logical-turn', operationToken: token })
  expect(await h.client.submitHook(resumeDescriptor)).toEqual({ allow: false })
  expect(h.channel.submissionCancel).toHaveBeenCalled()
  h.client.dispose()
})
it('rejects resumes for pending selections including send-only, active turns, and concurrent admissions', async () => {
  const pendingClient = await harness(true, true)
  pendingClient.setAuthority(resumeAuthority)
  expect(await pendingClient.client.submitHook(resumeDescriptor)).toEqual({ allow: false })
  pendingClient.setProjection({
    available: true,
    revision: 3,
    effective: resumeAuthority.effective,
    pending: { ...pending, sendOnly: true },
  })
  await pendingClient.client.refresh()
  expect(await pendingClient.client.submitHook(resumeDescriptor)).toEqual({ allow: false })
  expect(pendingClient.channel.submissionPrepare).not.toHaveBeenCalled()
  pendingClient.client.dispose()
  const h = await harness(false, true)
  h.setAuthority({ ...resumeAuthority, idle: false })
  expect(await h.client.submitHook(resumeDescriptor)).toEqual({ allow: false })
  h.setAuthority(resumeAuthority)
  const grant = deferred<any>()
  h.channel.submissionPrepare.mockReturnValueOnce(grant.promise)
  const first = h.client.submitHook(resumeDescriptor)
  await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalledOnce())
  expect(await h.client.submitHook(resumeDescriptor)).toEqual({ allow: false })
  h.setAuthority({ ...resumeAuthority, reasoningEffort: 'low' })
  grant.resolve({ status: 'allow-original', operationToken: token })
  expect(await first).toEqual({ allow: false })
  expect(h.channel.submissionCancel).toHaveBeenCalled()
  h.client.dispose()
})

it('admits clean local pass-through for interrupted resume and fails closed on drift', async () => {
  const h = await harness(false, true)
  h.setAuthority(resumeAuthority)
  h.channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
  expect(await h.client.submitHook(resumeDescriptor)).toEqual({ allow: true })

  for (
    const mutate of [
      () => h.setAuthority({ ...resumeAuthority, idle: false }),
      () => h.setAuthority({ ...resumeAuthority, reasoningEffort: 'low' }),
      () => h.setAuthority({ ...resumeAuthority, serviceTier: 'priority' }),
      () => h.setAuthority({ ...resumeAuthority, nativeControlSignature: 'changed' }),
      () => h.setAuthority({ ...resumeAuthority, effective: { providerId: 'b', model: 'a-model' } }),
      () => h.setAuthority({ ...resumeAuthority, effective: undefined }),
      () => h.setAuthority({ ...resumeAuthority, scope: { ...resumeAuthority.scope, threadId: 'thread-2' } }),
    ]
  ) {
    h.setAuthority(resumeAuthority)
    const pending = deferred<any>()
    h.channel.submissionPrepare.mockReturnValueOnce(pending.promise)
    const result = h.client.submitHook(resumeDescriptor)
    await vi.waitFor(() => expect(h.channel.submissionPrepare).toHaveBeenCalled())
    mutate()
    pending.resolve({ status: 'pass-through' })
    expect(await result).toEqual({ allow: false })
  }
  h.setAuthority({ ...resumeAuthority, nativeControlSignature: undefined })
  h.channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
  expect(await h.client.submitHook(resumeDescriptor)).toEqual({ allow: false })
  h.client.dispose()
})
