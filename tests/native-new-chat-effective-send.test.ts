import { describe, expect, it, vi } from 'vitest'
import {
  type MutableNativeSubmitAuthority,
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionProjection,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

const baseScope = {
  targetId: 'target',
  rendererGeneration: 'renderer',
  navigationGeneration: 1,
  composerId: 'composer-new-chat',
}
const descriptor = {
  target: 'local',
  thread: false,
  response: false,
  followUp: undefined,
  followUpThread: undefined,
  defaultAction: 'steer',
  explicitAction: undefined,
  edit: undefined,
  promptOverride: false,
}
const token = 'exact-new-chat-operation-token'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

async function createNewChatHarness() {
  let authority: MutableNativeSubmitAuthority = { scope: { ...baseScope }, idle: true }
  const projection: NativeProviderSelectionProjection = {
    available: true,
    revision: 2,
    effective: { providerId: 'remote-provider', model: 'gpt-5.1-terra' },
  }
  const channel: NativeProviderSelectionCommandChannel = {
    selectionDiscard: vi.fn(async () => projection),
    selectionRead: vi.fn(async () => projection),
    selectionSelect: vi.fn(async () => ({
      status: 'accepted' as const,
      revision: 3,
      effective: projection.effective!,
    })),
    submissionPrepare: vi.fn(async () => ({ status: 'allow-original' as const, operationToken: token })),
    submissionConfirm: vi.fn(async () => ({ status: 'allow-original' as const, operationToken: token })),
    submissionCancel: vi.fn(async () => {}),
  }
  const notice = vi.fn()
  const synchronizeEffective = vi.fn(async () => {})
  const client = new NativeProviderSelectionClient(
    channel,
    () => authority,
    notice,
    synchronizeEffective,
    () => 'op-new-chat-1',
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
  }
}

describe('native New Chat effective send grant', () => {
  it('admits an effective Host-bound ordinary send on New Chat without threadId', async () => {
    const h = await createNewChatHarness()
    await expect(h.client.submitHook(descriptor)).resolves.toEqual({
      allow: true,
      operationToken: token,
    })
    expect(h.channel.submissionCancel).not.toHaveBeenCalled()
    expect(h.notice).not.toHaveBeenCalled()
  })

  it('serializes concurrent effective ordinary sends on New Chat with CX-SEND-BUSY', async () => {
    const h = await createNewChatHarness()
    const prepare = deferred<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>>()
    vi.mocked(h.channel.submissionPrepare).mockReturnValueOnce(prepare.promise)
    const first = h.client.submitHook(descriptor)
    const second = await h.client.submitHook(descriptor)
    expect(second).toEqual({ allow: false })
    expect(h.notice).toHaveBeenLastCalledWith('CX-SEND-BUSY')
    prepare.resolve({ status: 'allow-original', operationToken: token })
    await expect(first).resolves.toEqual({ allow: true, operationToken: token })
  })

  it.each(['thread-navigation', 'composer-remount', 'cross-thread-action'] as const)(
    'keeps CX-SEND-SCOPE protection on New Chat effective sends for %s',
    async mode => {
      const h = await createNewChatHarness()
      const prepare = deferred<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>>()
      vi.mocked(h.channel.submissionPrepare).mockReturnValueOnce(prepare.promise)
      const action = mode === 'cross-thread-action'
        ? { ...descriptor, thread: 'thread-1', followUp: 'local', followUpThread: 'thread-1' }
        : descriptor
      const send = h.client.submitHook(action)
      if (mode === 'thread-navigation') {
        h.setAuthority({ scope: { ...baseScope, threadId: 'thread-1' }, idle: true })
      } else if (mode === 'composer-remount') {
        h.setAuthority({ scope: { ...baseScope, composerId: 'composer-remounted' }, idle: true })
      }
      prepare.resolve({ status: 'allow-original', operationToken: token })
      await expect(send).resolves.toEqual({ allow: false })
      expect(h.channel.submissionCancel).toHaveBeenCalledWith({ scope: baseScope, id: token })
      if (mode === 'cross-thread-action') expect(h.notice).toHaveBeenLastCalledWith('CX-SEND-SCOPE')
      else expect(h.notice).not.toHaveBeenCalled()
    },
  )
})
