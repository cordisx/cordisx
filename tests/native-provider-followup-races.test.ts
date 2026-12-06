import { expect, it, vi } from 'vitest'
import {
  type MutableNativeSubmitAuthority,
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionProjection,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread-1' }
const selection = { providerId: 'a', model: 'model-a' }
const action = {
  target: 'local',
  thread: 'thread-1',
  response: true,
  followUp: 'local',
  followUpThread: 'thread-1',
  defaultAction: 'steer',
  explicitAction: undefined,
  edit: undefined,
  promptOverride: false,
  queueText: 'synthetic',
}

it.each(['already-running', 'stale-idle', 'turn-ended'] as const)(
  'uses settled same-thread status for a steer when %s',
  async scenario => {
    const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
    let authority: MutableNativeSubmitAuthority = { scope, idle: scenario === 'stale-idle', effective: selection }
    let release!: (value: NativeProviderSelectionProjection) => void
    const read = new Promise<NativeProviderSelectionProjection>(resolve => {
      release = resolve
    })
    const channel = {
      selectionRead: vi.fn(async () => projection),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-queue' as const,
        queueAdmission: 'queue-admission-token',
        kind: 'steer' as const,
      })),
      submissionCancel: vi.fn(async () => undefined),
    } as unknown as NativeProviderSelectionCommandChannel
    const notice = vi.fn()
    const client = new NativeProviderSelectionClient(
      channel,
      () => authority,
      notice,
      async () => {},
      () => 'operation-id',
    )
    await client.refresh()
    vi.mocked(channel.selectionRead).mockReturnValueOnce(read)
    const refresh = client.refresh()
    const send = client.submitHook(action)
    authority = { ...authority, idle: scenario === 'turn-ended' }
    release(projection)
    await refresh
    expect(await send, JSON.stringify(notice.mock.calls)).toEqual(
      scenario === 'turn-ended'
        ? { allow: false }
        : { allow: true, queueAdmission: 'queue-admission-token', queueKind: 'steer' },
    )
    expect(channel.submissionPrepare).toHaveBeenCalledTimes(scenario === 'turn-ended' ? 0 : 1)
    client.dispose()
  },
)

it('waits for all overlapping same-scope reads before using the final active-turn state', async () => {
  const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
  let authority: MutableNativeSubmitAuthority = {
    scope,
    idle: true,
    effective: selection,
    nativeControlSignature: JSON.stringify(['model-a', 'high', true, null]),
  }
  let finishFirst!: (value: NativeProviderSelectionProjection) => void
  let finishSecond!: (value: NativeProviderSelectionProjection) => void
  const first = new Promise<NativeProviderSelectionProjection>(resolve => {
    finishFirst = resolve
  })
  const second = new Promise<NativeProviderSelectionProjection>(resolve => {
    finishSecond = resolve
  })
  const channel = {
    selectionRead: vi.fn(async () => projection),
    submissionPrepare: vi.fn(async () => ({
      status: 'allow-queue' as const,
      queueAdmission: 'queue-admission-token',
      kind: 'steer' as const,
    })),
    submissionCancel: vi.fn(async () => undefined),
  } as unknown as NativeProviderSelectionCommandChannel
  const client = new NativeProviderSelectionClient(
    channel,
    () => authority,
    vi.fn(),
    async () => {},
    () => 'operation-id',
  )
  await client.refresh()
  vi.mocked(channel.selectionRead).mockReturnValueOnce(first).mockReturnValueOnce(second)
  const firstRefresh = client.refresh()
  const send = client.submitHook(action)
  const secondRefresh = client.refresh()
  finishFirst(projection)
  await firstRefresh
  await Promise.resolve()
  await Promise.resolve()
  expect(channel.submissionPrepare).not.toHaveBeenCalled()
  authority = { ...authority, idle: false }
  finishSecond(projection)
  await secondRefresh
  expect(await send).toEqual({ allow: true, queueAdmission: 'queue-admission-token', queueKind: 'steer' })
  expect(channel.submissionPrepare).toHaveBeenCalledOnce()
  client.dispose()
})

it.each([true, false])('lets Host verify a steer with no in-flight read when projected idle is %s', async idle => {
  const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
  const authority: MutableNativeSubmitAuthority = { scope, idle, effective: selection }
  const channel = {
    selectionRead: vi.fn(async () => projection),
    submissionPrepare: vi.fn(async () => ({
      status: 'allow-queue' as const,
      queueAdmission: 'queue-admission-token',
      kind: 'steer' as const,
    })),
    submissionCancel: vi.fn(async () => undefined),
  } as unknown as NativeProviderSelectionCommandChannel
  const client = new NativeProviderSelectionClient(
    channel,
    () => authority,
    vi.fn(),
    async () => {},
    () => 'operation-id',
  )
  await client.refresh()
  expect(await client.submitHook(action)).toEqual({
    allow: true,
    queueAdmission: 'queue-admission-token',
    queueKind: 'steer',
  })
  expect(channel.submissionPrepare).toHaveBeenCalledOnce()
  client.dispose()
})
