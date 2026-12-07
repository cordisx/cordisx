import { expect, it, vi } from 'vitest'
import { NativeProviderSelectionClient } from '../packages/cli/src/renderer/native-provider-selection-client.js'

it('prepares an object-valued native queued edit with the current thread and content digest', async () => {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
  const effective = { providerId: 'provider', model: 'model' }
  const projection = { available: true, revision: 2, effective }
  const channel = {
    selectionRead: vi.fn(async () => projection),
    selectionDiscard: vi.fn(),
    selectionSelect: vi.fn(),
    submissionPrepare: vi.fn(async () => ({
      status: 'allow-queue' as const,
      kind: 'queue' as const,
      queueAdmission: 'a'.repeat(43),
    })),
    submissionConfirm: vi.fn(),
    submissionCancel: vi.fn(async () => undefined),
  }
  const client = new NativeProviderSelectionClient(channel, () => ({ scope, idle: true, effective }), vi.fn(), vi.fn())
  await client.refresh()
  await expect(client.submitHook({
    target: 'local',
    thread: 'thread',
    response: false,
    followUp: 'local',
    followUpThread: 'thread',
    defaultAction: 'steer',
    explicitAction: undefined,
    edit: { multiUserMessageSender: null },
    promptOverride: false,
    queueText: 'synthetic edit',
  })).resolves.toEqual({ allow: true, queueAdmission: 'a'.repeat(43), queueKind: 'queue' })
  expect(channel.submissionPrepare).toHaveBeenCalledOnce()
  expect(channel.submissionPrepare).toHaveBeenCalledWith(expect.objectContaining({
    scope,
    action: expect.objectContaining({ intent: 'queue', threadId: 'thread' }),
    queueTextDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    queuePayloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
  }))
  client.dispose()
})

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
  if (changed) channel.selectionRead.mockResolvedValueOnce({ ...projection, revision: 3 })
  await client.refresh()
  resolve({ status: 'allow-queue', kind: 'steer', queueAdmission: 'a'.repeat(43) })
  await expect(send).resolves.toEqual(
    changed
      ? { allow: false }
      : { allow: true, queueAdmission: 'a'.repeat(43), queueKind: 'steer' },
  )
  if (changed) expect(channel.submissionCancel).toHaveBeenCalledOnce()
  client.dispose()
})

it.each(
  [
    ['steer', 'unchanged'],
    ['steer', 'revision'],
    ['steer', 'turn-ended'],
    ['queue', 'unchanged'],
    ['queue', 'revision'],
    ['queue', 'turn-ended'],
  ] as const,
)(
  'waits for an existing read before a busy %s (%s)',
  async (kind, outcome) => {
    const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
    const effective = { providerId: 'provider', model: 'model' }
    const projection = { available: true, revision: 2, effective }
    let resolve!: (value: typeof projection) => void
    const read = new Promise<typeof projection>(done => resolve = done)
    const channel = {
      selectionRead: vi.fn(async () => projection),
      selectionDiscard: vi.fn(),
      selectionSelect: vi.fn(),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-queue' as const,
        kind,
        queueAdmission: 'a'.repeat(43),
      })),
      submissionConfirm: vi.fn(),
      submissionCancel: vi.fn(async () => undefined),
    }
    let idle = false
    const client = new NativeProviderSelectionClient(channel, () => ({ scope, idle, effective }), vi.fn(), vi.fn())
    await client.refresh()
    channel.selectionRead.mockReturnValueOnce(read)
    const refresh = client.refresh()
    const send = client.submitHook({
      target: 'local',
      thread: 'thread',
      response: true,
      followUp: 'local',
      followUpThread: 'thread',
      defaultAction: kind,
      explicitAction: kind,
      edit: undefined,
      promptOverride: false,
      queueText: 'hello',
    })
    expect(channel.submissionPrepare).not.toHaveBeenCalled()
    if (outcome === 'turn-ended') idle = true
    resolve(outcome === 'revision' ? { ...projection, revision: 3 } : projection)
    await refresh
    await expect(send).resolves.toEqual(
      outcome === 'unchanged'
        ? { allow: true, queueAdmission: 'a'.repeat(43), queueKind: kind }
        : { allow: false },
    )
    if (outcome !== 'unchanged') expect(channel.submissionPrepare).not.toHaveBeenCalled()
    client.dispose()
  },
)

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
    if (outcome === 'revision') channel.selectionRead.mockResolvedValueOnce({ ...projection, revision: 3 })
    if (outcome === 'unavailable') channel.selectionRead.mockRejectedValueOnce(new Error('unavailable'))
    await client.refresh()
    resolve({ status: 'allow-original', operationToken: 'a'.repeat(43) })
    await expect(send).resolves.toEqual(
      outcome === 'unchanged' ? { allow: true, operationToken: 'a'.repeat(43) } : { allow: false },
    )
    if (outcome !== 'unchanged') expect(channel.submissionCancel).toHaveBeenCalledOnce()
    client.dispose()
  },
)
