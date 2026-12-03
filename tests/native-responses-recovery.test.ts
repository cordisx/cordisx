import { describe, expect, it, vi } from 'vitest'
import {
  accountRouting,
  prepareNativeContinuationRecovery,
  prepareResponsesRecoveryRequest,
} from '../packages/cli/assets/launcher/native-responses-recovery.mjs'

describe('shared native Responses recovery preparation', () => {
  it('uses the explicit or persisted provider and preserves other request settings', async () => {
    const readThread = vi.fn(async () => ({ thread: { modelProvider: 'saved' } }))
    const prepare = vi.fn(async (id?: string) => ({
      [`model_providers.${id}`]: { base_url: 'http://127.0.0.1:1234/opaque', wire_api: 'responses' },
    }))
    const initial = { modelProvider: 'selected', config: { unrelated: 'kept' } }
    expect(await prepareResponsesRecoveryRequest('thread/start', initial, { readThread, prepare })).toEqual({
      ...initial,
      config: {
        unrelated: 'kept',
        'model_providers.selected': {
          base_url: 'http://127.0.0.1:1234/opaque',
          wire_api: 'responses',
        },
      },
    })
    expect(initial.config).toEqual({ unrelated: 'kept' })
    expect(
      await prepareResponsesRecoveryRequest('thread/resume', { threadId: 'saved-thread' }, { readThread, prepare }),
    )
      .toMatchObject({ config: { 'model_providers.saved': { base_url: 'http://127.0.0.1:1234/opaque' } } })
    expect(readThread).toHaveBeenCalledWith('saved-thread')
    expect(prepare.mock.calls.map(call => call[0])).toEqual(['selected', 'saved'])
  })

  it('leaves ambiguous providers and alternate history paths untouched', async () => {
    const readThread = vi.fn(async () => ({ thread: {} }))
    const prepare = vi.fn(async () => ({ unexpected: true }))
    for (
      const [method, request] of [
        ['thread/resume', { threadId: 'missing' }],
        ['thread/resume', { threadId: 'one', path: '/copy' }],
        ['thread/resume', { threadId: 'one', history: [] }],
        ['thread/start', { modelProvider: 'a', config: { model_provider: 'b' } }],
        ['thread/start', { modelProvider: 'openai', config: { chatgpt_base_url: 'https://regional.example' } }],
        ['thread/start', {
          modelProvider: 'openai',
          config: { 'model_providers.openai.base_url': 'https://custom.example' },
        }],
        ['turn/start', { threadId: 'one' }],
      ] as const
    ) {
      expect(await prepareResponsesRecoveryRequest(method, request, { readThread, prepare })).toBe(request)
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  it('passes only opaque identity digests and the native workspace route to the shared preparation', async () => {
    const raw = {
      account: { type: 'chatgpt', email: 'private@example.test' },
      userId: 'synthetic-user',
      workspaceRouting: {
        chatgptAccountId: 'synthetic-account',
        backendOrigin: 'https://regional.chatgpt.com',
        accountRoutingOverride: 'us',
      },
      accessToken: 'do-not-transfer',
    }
    const prepare = vi.fn(async () => ({ openai_base_url: 'http://127.0.0.1:1234/opaque' }))
    const readAccount = vi.fn(async () => raw)
    const prepared = await prepareResponsesRecoveryRequest('thread/resume', {
      threadId: 'one',
      modelProvider: 'openai',
    }, {
      readThread: async () => ({}),
      readAccount,
      prepare,
    })
    expect(prepared.config).toEqual({ openai_base_url: 'http://127.0.0.1:1234/opaque' })
    expect(prepare).toHaveBeenCalledWith('openai', accountRouting(raw))
    expect(JSON.stringify(prepare.mock.calls)).not.toContain('synthetic-account')
    expect(JSON.stringify(prepare.mock.calls)).not.toContain('private@example.test')
    expect(JSON.stringify(prepare.mock.calls)).not.toContain('do-not-transfer')
  })
})

describe('admitted continuation recovery', () => {
  it('prepares the account-bound route for a cross-provider fork to OpenAI', async () => {
    const nativeCall = vi.fn(async () => ({ account: { type: 'apiKey' } }))
    const controlCall = vi.fn(async () => ({ openai_base_url: 'http://127.0.0.1:1234/opaque' }))
    const request = { threadId: 'source', modelProvider: 'openai', config: { unrelated: 'kept' } }
    expect(await prepareNativeContinuationRecovery(request, 'aiden', { nativeCall, controlCall })).toEqual({
      ...request,
      config: { unrelated: 'kept', openai_base_url: 'http://127.0.0.1:1234/opaque' },
    })
    expect(nativeCall).toHaveBeenCalledOnce()
    expect(nativeCall).toHaveBeenCalledWith('account/read', { refreshToken: false })
    expect(controlCall).toHaveBeenCalledWith('configured-provider', {
      providerId: 'openai',
      nativeAccount: { type: 'apiKey' },
    })
    expect(request.config).toEqual({ unrelated: 'kept' })
  })

  it('leaves same-provider, unknown-source, other-provider and explicitly routed forks untouched', async () => {
    const nativeCall = vi.fn(async () => ({ account: { type: 'apiKey' } }))
    const controlCall = vi.fn(async () => ({ openai_base_url: 'http://127.0.0.1:1234/opaque' }))
    for (
      const [source, request] of [
        ['openai', { modelProvider: 'openai' }],
        [undefined, { modelProvider: 'openai' }],
        ['', { modelProvider: 'openai' }],
        ['aiden', { modelProvider: 'other' }],
        ['aiden', { modelProvider: 'openai', config: { openai_base_url: 'https://explicit.test' } }],
      ] as const
    ) {
      expect(await prepareNativeContinuationRecovery(request, source, { nativeCall, controlCall })).toBe(request)
    }
    expect(nativeCall).not.toHaveBeenCalled()
    expect(controlCall).not.toHaveBeenCalled()
  })

  it('does not invent an account or override when account identity is unavailable', async () => {
    const nativeCall = vi.fn(async () => {
      throw new Error('unavailable')
    })
    const controlCall = vi.fn(async () => ({}))
    const request = { threadId: 'source', modelProvider: 'openai' }
    expect(await prepareNativeContinuationRecovery(request, 'aiden', { nativeCall, controlCall })).toBe(request)
    expect(controlCall).toHaveBeenCalledWith('configured-provider', { providerId: 'openai' })
  })
})
