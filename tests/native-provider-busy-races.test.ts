import { describe, expect, it, vi } from 'vitest'
import {
  type MutableNativeSubmitAuthority,
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionProjection,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread-1' }
const selection = { providerId: 'a', model: 'authoritative-model' }
const action = {
  target: 'local',
  thread: 'thread-1',
  response: false,
  followUp: 'local',
  followUpThread: 'thread-1',
  defaultAction: 'steer',
  explicitAction: undefined,
  edit: undefined,
  promptOverride: false,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

describe('native send against a concurrent read', () => {
  it.each(['effort', 'fast', 'default-tier', 'fast-null-effort'] as const)(
    'keeps a send when an unchanged control fills a missing %s projection',
    async field => {
      const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
      let authority: MutableNativeSubmitAuthority = {
        scope,
        idle: true,
        effective: selection,
        nativeControlSignature: JSON.stringify([
          'authoritative-model',
          field === 'fast-null-effort' ? null : 'high',
          true,
          field === 'default-tier' ? null : 'priority',
        ]),
      }
      const notice = vi.fn()
      const channel = {
        selectionRead: vi.fn(async () => projection),
        submissionPrepare: vi.fn(async () => ({
          status: 'allow-original' as const,
          operationToken: 'exact-operation-token',
        })),
        submissionCancel: vi.fn(async () => undefined),
      } as unknown as NativeProviderSelectionCommandChannel
      const client = new NativeProviderSelectionClient(
        channel,
        () => authority,
        notice,
        async () => {},
        () => 'operation-id',
      )
      await client.refresh()
      const read = client.beginBackgroundRead(scope)
      const send = client.submitHook(action)
      authority = field === 'effort'
        ? { ...authority, reasoningEffort: 'high' }
        : { ...authority, serviceTier: field === 'default-tier' ? 'default' : 'priority' }
      read.finish(true)
      expect(await send, JSON.stringify(notice.mock.calls)).toEqual({
        allow: true,
        operationToken: 'exact-operation-token',
      })
      expect(channel.submissionPrepare).toHaveBeenCalledOnce()
      client.dispose()
    },
  )
  it.each(['unchanged', 'changed'] as const)(
    'only accepts an unidentifiable control when its selection is %s',
    async change => {
      const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
      let authority: MutableNativeSubmitAuthority = {
        scope,
        idle: true,
        effective: change === 'unchanged' ? selection : { providerId: 'a', model: 'old' },
      }
      const channel = {
        selectionRead: vi.fn(async () => projection),
        submissionPrepare: vi.fn(async () => ({
          status: 'allow-original' as const,
          operationToken: 'exact-operation-token',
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
      const read = client.beginBackgroundRead(scope)
      const send = client.submitHook(action)
      authority = { ...authority, effective: selection }
      read.finish(true)
      expect(await send).toEqual(
        change === 'unchanged' ? { allow: true, operationToken: 'exact-operation-token' } : { allow: false },
      )
      expect(channel.submissionPrepare).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0)
      client.dispose()
    },
  )
  it.each(['missing', 'stale'] as const)(
    'keeps a send when an unchanged native control’s %s projection converges to the Host target',
    async initial => {
      const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
      let authority: MutableNativeSubmitAuthority = {
        scope,
        idle: true,
        nativeControlSignature: 'unchanged-control',
        ...(initial === 'missing' ? {} : { effective: { providerId: 'a', model: 'old-projection' } }),
      }
      const notice = vi.fn()
      const channel = {
        selectionRead: vi.fn(async () => projection),
        submissionPrepare: vi.fn(async () => ({
          status: 'allow-original' as const,
          operationToken: 'exact-operation-token',
        })),
        submissionCancel: vi.fn(async () => undefined),
      } as unknown as NativeProviderSelectionCommandChannel
      const client = new NativeProviderSelectionClient(
        channel,
        () => authority,
        notice,
        async () => {},
        () => 'operation-id',
      )
      await client.refresh()
      const read = client.beginBackgroundRead(scope)
      const send = client.submitHook(action)
      authority = { ...authority, effective: selection }
      read.finish(true)
      expect(await send, JSON.stringify(notice.mock.calls)).toEqual({
        allow: true,
        operationToken: 'exact-operation-token',
      })
      expect(channel.submissionPrepare).toHaveBeenCalledOnce()
      client.dispose()
    },
  )
  it('does not prepare ordinary send when the completed read confirms the turn is still running', async () => {
    const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
    const authority: MutableNativeSubmitAuthority = { scope, idle: false, effective: selection }
    const channel = {
      selectionRead: vi.fn(async () => projection),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-original' as const,
        operationToken: 'exact-operation-token',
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
    const read = client.beginBackgroundRead(scope)
    const send = client.submitHook(action)
    read.finish(true)
    expect(await send).toEqual({ allow: false })
    expect(notice).toHaveBeenCalledWith('CX-SEND-BUSY')
    expect(channel.submissionPrepare).not.toHaveBeenCalled()
    client.dispose()
  })
  it('waits for an owned baseline read before treating a transient unavailable snapshot as a running turn', async () => {
    const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
    let authority: MutableNativeSubmitAuthority = { scope, idle: true, effective: selection }
    const notice = vi.fn()
    const channel = {
      selectionRead: vi.fn(async () => projection),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-original' as const,
        operationToken: 'exact-operation-token',
      })),
      submissionCancel: vi.fn(async () => undefined),
    } as unknown as NativeProviderSelectionCommandChannel
    const client = new NativeProviderSelectionClient(
      channel,
      () => authority,
      notice,
      async () => {},
      () => 'operation-id',
    )
    await client.refresh()
    const read = client.beginBackgroundRead(scope)
    authority = { ...authority, idle: false }
    const send = client.submitHook(action)
    await Promise.resolve()
    const preparedBeforeRead = vi.mocked(channel.submissionPrepare).mock.calls.length
    authority = { ...authority, idle: true }
    read.finish(true)
    const result = await send
    expect(preparedBeforeRead).toBe(0)
    expect(result, JSON.stringify(notice.mock.calls)).toEqual({ allow: true, operationToken: 'exact-operation-token' })
    expect(channel.submissionPrepare).toHaveBeenCalledTimes(1)
    client.dispose()
  })
  it('waits for a same-scope background read even when the native model is initially stale', async () => {
    const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
    const authority: MutableNativeSubmitAuthority = {
      scope,
      idle: true,
      effective: { providerId: 'a', model: 'stale-native-model' },
    }
    const read = deferred<NativeProviderSelectionProjection>()
    const notice = vi.fn()
    const channel = {
      selectionRead: vi.fn(async () => projection),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-original' as const,
        operationToken: 'exact-operation-token',
      })),
      submissionCancel: vi.fn(async () => undefined),
    } as unknown as NativeProviderSelectionCommandChannel
    const client = new NativeProviderSelectionClient(
      channel,
      () => authority,
      notice,
      async () => {},
      () => 'operation-id',
    )
    await client.refresh()
    vi.mocked(channel.selectionRead).mockReturnValueOnce(read.promise)
    const refresh = client.refresh()
    const send = client.submitHook(action)
    read.resolve(projection)
    await refresh
    expect(await send, JSON.stringify(notice.mock.calls)).toEqual({
      allow: true,
      operationToken: 'exact-operation-token',
    })
    expect(channel.submissionPrepare).toHaveBeenCalledTimes(1)
    expect(notice).not.toHaveBeenCalled()
    client.dispose()
  })

  it('waits for a second same-scope read that starts while the first read is settling', async () => {
    const projection: NativeProviderSelectionProjection = { available: true, revision: 2, effective: selection }
    const authority: MutableNativeSubmitAuthority = { scope, idle: true, effective: selection }
    const firstRead = deferred<NativeProviderSelectionProjection>()
    const secondRead = deferred<NativeProviderSelectionProjection>()
    const notice = vi.fn()
    const channel = {
      selectionRead: vi.fn(async () => projection),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-original' as const,
        operationToken: 'exact-operation-token',
      })),
      submissionCancel: vi.fn(async () => undefined),
    } as unknown as NativeProviderSelectionCommandChannel
    const client = new NativeProviderSelectionClient(
      channel,
      () => authority,
      notice,
      async () => {},
      () => 'operation-id',
    )
    await client.refresh()
    vi.mocked(channel.selectionRead).mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(secondRead.promise)
    const firstRefresh = client.refresh()
    const send = client.submitHook(action)
    const secondRefresh = client.refresh()
    firstRead.resolve(projection)
    await firstRefresh
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    secondRead.resolve(projection)
    await secondRefresh
    expect(await send, JSON.stringify(notice.mock.calls)).toEqual({
      allow: true,
      operationToken: 'exact-operation-token',
    })
    expect(channel.submissionPrepare).toHaveBeenCalledTimes(1)
    expect(notice).not.toHaveBeenCalled()
    client.dispose()
  })
})
