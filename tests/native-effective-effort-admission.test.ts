import { describe, expect, it, vi } from 'vitest'
import {
  type MutableNativeSubmitAuthority,
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

describe('effective ordinary Send effort admission', () => {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
  const effective = { providerId: 'aiden', model: 'model' }
  const descriptor = {
    target: 'local',
    thread: 'thread',
    response: false,
    followUp: 'local',
    followUpThread: 'thread',
    defaultAction: 'steer',
    explicitAction: undefined,
    edit: null,
    promptOverride: false,
  }
  function harness(reasoningEffort: 'low' | 'high' | undefined) {
    let authority: MutableNativeSubmitAuthority = {
      scope,
      idle: true,
      effective,
      serviceTier: 'default',
      nativeControlSignature: 'control',
      reasoningEffort,
    }
    const channel = {
      selectionRead: vi.fn(async () => ({ available: true, revision: 1, effective })),
      submissionPrepare: vi.fn(async () => ({ status: 'allow-original', operationToken: 'synthetic-operation-token' })),
      submissionCancel: vi.fn(async () => {}),
    } as unknown as NativeProviderSelectionCommandChannel
    const pendingReasoning = vi.fn(() => 'low')
    const client = new NativeProviderSelectionClient(
      channel,
      () => authority,
      vi.fn(),
      vi.fn(async () => {}),
      () => 'operation',
      pendingReasoning,
    )
    return {
      client,
      channel,
      pendingReasoning,
      setAuthority(next: MutableNativeSubmitAuthority) {
        authority = next
      },
    }
  }

  it.each(['high', 'low'] as const)(
    'carries the current actual %s effort without a pending provider choice',
    async effort => {
      const h = harness(effort)
      try {
        await h.client.refresh()
        expect(await h.client.submitHook(descriptor)).toMatchObject({ allow: true })
        expect(h.channel.submissionPrepare).toHaveBeenCalledWith(expect.objectContaining({
          action: expect.objectContaining({ intent: 'ordinary-send', reasoningEffort: effort }),
        }))
        expect(h.pendingReasoning).not.toHaveBeenCalled()
      } finally {
        h.client.dispose()
      }
    },
  )

  it('does not invent high when the native settings are unknown', async () => {
    const h = harness(undefined)
    try {
      await h.client.refresh()
      await h.client.submitHook(descriptor)
      const input = vi.mocked(h.channel.submissionPrepare).mock.calls[0]?.[0]
      expect(input?.action).not.toHaveProperty('reasoningEffort')
      expect(h.pendingReasoning).not.toHaveBeenCalled()
    } finally {
      h.client.dispose()
    }
  })

  it('cancels a prepared Send when the actual effort changes before its grant returns', async () => {
    const h = harness('high')
    let resolve!: (value: { status: 'allow-original'; operationToken: string }) => void
    try {
      await h.client.refresh()
      vi.mocked(h.channel.submissionPrepare).mockImplementationOnce(() =>
        new Promise(done => {
          resolve = done
        })
      )
      const sending = h.client.submitHook(descriptor)
      for (let i = 0; i < 20 && !resolve; i++) await Promise.resolve()
      expect(resolve).toBeTypeOf('function')
      h.setAuthority({
        scope,
        idle: true,
        effective,
        serviceTier: 'default',
        nativeControlSignature: 'control',
        reasoningEffort: 'low',
      })
      resolve({ status: 'allow-original', operationToken: 'synthetic-operation-token' })
      expect(await sending).toEqual({ allow: false })
      expect(h.channel.submissionCancel).toHaveBeenCalled()
    } finally {
      h.client.dispose()
    }
  })
})
