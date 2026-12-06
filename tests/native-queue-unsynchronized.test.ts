import { describe, expect, it, vi } from 'vitest'
import {
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
const effective = { providerId: 'remote', model: 'model' }
const action = {
  target: 'local',
  thread: 'thread',
  response: true,
  followUp: 'local',
  followUpThread: 'thread',
  defaultAction: 'steer',
  edit: null,
  promptOverride: false,
  queueText: 'continue',
}

async function fixture(synchronized = false) {
  let idle = true
  let nativeModel = 'model'
  const synchronize = vi.fn(async () => {})
  const channel = {
    selectionRead: vi.fn(async () => ({ available: true, revision: 1, effective })),
    submissionPrepare: vi.fn<NativeProviderSelectionCommandChannel['submissionPrepare']>(),
    submissionCancel: vi.fn(async () => undefined),
  } as unknown as NativeProviderSelectionCommandChannel
  const client = new NativeProviderSelectionClient(
    channel,
    () => ({ scope, idle, effective: { ...effective, model: nativeModel }, nativeControlSignature: 'same-control' }),
    vi.fn(),
    synchronize,
  )
  if (!synchronized) synchronize.mockRejectedValueOnce(new Error('native model control was not ready'))
  await client.refresh()
  expect(client.synchronizationActive()).toBe(!synchronized)
  idle = false
  return {
    client,
    channel,
    synchronize,
    setIdle: (value: boolean) => idle = value,
    setNativeModel: (value: string) => nativeModel = value,
  }
}

describe('remote follow-up with outstanding native synchronization', () => {
  it.each(['steer', 'queue'] as const)(
    'accepts an exact %s grant when the native busy observation catches up during preparation',
    async intent => {
      const h = await fixture(true)
      h.setIdle(true)
      vi.mocked(h.channel.submissionPrepare).mockImplementationOnce(async () => {
        h.setIdle(false)
        return { status: 'allow-queue', kind: intent, queueAdmission: 'A'.repeat(43) }
      })
      expect(await h.client.submitHook({ ...action, explicitAction: intent })).toEqual({
        allow: true,
        queueAdmission: 'A'.repeat(43),
        queueKind: intent,
      })
      expect(h.channel.submissionCancel).not.toHaveBeenCalled()
      h.client.dispose()
    },
  )

  it('accepts an independently verified queue grant without clearing the ordinary-send fence', async () => {
    const h = await fixture()
    h.setNativeModel('stale-renderer-model')
    vi.mocked(h.channel.submissionPrepare).mockResolvedValueOnce({
      status: 'allow-queue',
      kind: 'steer',
      queueAdmission: 'A'.repeat(43),
    })
    expect(await h.client.submitHook(action)).toEqual({
      allow: true,
      queueAdmission: 'A'.repeat(43),
      queueKind: 'steer',
    })
    expect(h.channel.submissionPrepare).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({ intent: 'steer', threadId: 'thread' }),
      queueTextDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      queuePayloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    }))
    expect(h.synchronize).toHaveBeenCalledOnce()
    expect(h.client.synchronizationActive()).toBe(true)
    h.client.dispose()
  })

  it('retains the Host-bound steer when a stale renderer model changes', async () => {
    const h = await fixture()
    h.setNativeModel('stale-renderer-model')
    vi.mocked(h.channel.submissionPrepare).mockImplementationOnce(async () => {
      h.setNativeModel('different-renderer-model')
      return { status: 'allow-queue', kind: 'steer', queueAdmission: 'A'.repeat(43) }
    })
    expect(await h.client.submitHook(action)).toEqual({
      allow: true,
      queueAdmission: 'A'.repeat(43),
      queueKind: 'steer',
    })
    expect(h.channel.submissionCancel).not.toHaveBeenCalled()
    h.client.dispose()
  })

  it('does not bypass the fence on an unverified pass-through', async () => {
    const h = await fixture()
    vi.mocked(h.channel.submissionPrepare).mockResolvedValueOnce({ status: 'pass-through' })
    expect(await h.client.submitHook(action)).toEqual({ allow: false })
    h.client.dispose()
  })

  it('leaves the terminal active-turn check to the Host when the UI becomes idle', async () => {
    const h = await fixture()
    vi.mocked(h.channel.submissionPrepare).mockImplementationOnce(async () => {
      h.setIdle(true)
      return { status: 'allow-queue', kind: 'steer', queueAdmission: 'A'.repeat(43) }
    })
    // The native queue gate checks the expected turn again immediately before writing.
    expect(await h.client.submitHook(action)).toEqual({
      allow: true,
      queueAdmission: 'A'.repeat(43),
      queueKind: 'steer',
    })
    expect(h.channel.submissionCancel).not.toHaveBeenCalled()
    h.client.dispose()
  })
})
