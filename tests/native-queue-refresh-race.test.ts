import { expect, it, vi } from 'vitest'
import { NativeProviderSelectionClient } from '../packages/cli/src/renderer/native-provider-selection-client.js'

it.each([false, true])('rechecks an overlapping refresh before admitting a follow-up (changed=%s)', async changed => {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
  const effective = { providerId: 'provider', model: 'model' }
  const projection = { available: true, revision: 2, effective }
  let resolve!: (value: { status: 'allow-queue'; kind: 'steer'; queueAdmission: string }) => void
  const pending = new Promise<{ status: 'allow-queue'; kind: 'steer'; queueAdmission: string }>(done => resolve = done)
  const channel = {
    selectionRead: vi.fn(async () => projection),
    selectionDiscard: vi.fn(),
    selectionSelect: vi.fn(),
    submissionPrepare: vi.fn(async () => pending),
    submissionConfirm: vi.fn(),
    submissionCancel: vi.fn(async () => undefined),
  }
  const authority = () => ({ scope, idle: false, effective })
  const client = new NativeProviderSelectionClient(channel, authority, vi.fn(), vi.fn(async () => {}))
  await client.refresh()
  const send = client.submitHook({
    target: 'local',
    thread: 'thread',
    response: true,
    followUp: 'local',
    followUpThread: 'thread',
    defaultAction: 'steer',
    explicitAction: 'steer',
    edit: undefined,
    promptOverride: false,
    queueText: 'hello',
  })
  await vi.waitFor(() => expect(channel.submissionPrepare).toHaveBeenCalledOnce())
  await client.refresh()
  if (changed) channel.selectionRead.mockResolvedValueOnce({ ...projection, revision: 3 })
  resolve({ status: 'allow-queue', kind: 'steer', queueAdmission: 'a'.repeat(43) })
  await expect(send).resolves.toEqual(
    changed
      ? { allow: false }
      : { allow: true, queueAdmission: 'a'.repeat(43), queueKind: 'steer' },
  )
  if (changed) expect(channel.submissionCancel).toHaveBeenCalledOnce()
  client.dispose()
})

it.each(['unchanged', 'revision', 'unavailable'] as const)(
  'rechecks an overlapping refresh before ordinary Send (%s)',
  async outcome => {
    const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
    const effective = { providerId: 'provider', model: 'model' }
    const projection = { available: true, revision: 2, effective }
    let resolve!: (value: { status: 'allow-original'; operationToken: string }) => void
    const pending = new Promise<{ status: 'allow-original'; operationToken: string }>(done => resolve = done)
    const channel = {
      selectionRead: vi.fn(async () => projection),
      selectionDiscard: vi.fn(),
      selectionSelect: vi.fn(),
      submissionPrepare: vi.fn(async () => pending),
      submissionConfirm: vi.fn(),
      submissionCancel: vi.fn(async () => undefined),
    }
    const client = new NativeProviderSelectionClient(
      channel,
      () => ({ scope, idle: true, effective }),
      vi.fn(),
      vi.fn(),
    )
    await client.refresh()
    const send = client.submitHook({
      target: 'local',
      thread: 'thread',
      response: false,
      followUp: 'local',
      followUpThread: 'thread',
      defaultAction: 'steer',
      explicitAction: undefined,
      edit: undefined,
      promptOverride: false,
    })
    await vi.waitFor(() => expect(channel.submissionPrepare).toHaveBeenCalledOnce())
    await client.refresh()
    if (outcome === 'revision') channel.selectionRead.mockResolvedValueOnce({ ...projection, revision: 3 })
    if (outcome === 'unavailable') channel.selectionRead.mockRejectedValueOnce(new Error('unavailable'))
    resolve({ status: 'allow-original', operationToken: 'a'.repeat(43) })
    await expect(send).resolves.toEqual(
      outcome === 'unchanged' ? { allow: true, operationToken: 'a'.repeat(43) } : { allow: false },
    )
    if (outcome !== 'unchanged') expect(channel.submissionCancel).toHaveBeenCalledOnce()
    client.dispose()
  },
)
