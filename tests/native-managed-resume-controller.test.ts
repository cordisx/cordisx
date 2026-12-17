import { describe, expect, it } from 'vitest'
import { harness } from './fixtures/native-submission-controller-harness.js'

describe('managed-only resume admission', () => {
  it('limits proactive routing refresh to current managed providers', async () => {
    const fixture = harness({
      providerSource: id => id === 'deepseek' ? 'config' : id === 'provider-b' ? 'managed' : undefined,
    })
    await expect(fixture.controller.prepareThreadResume({
      threadId: 'thread-1',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      managedOnly: true,
    })).resolves.toEqual({ kind: 'reject', reason: 'unknown-provider' })
    expect(fixture.prepare).not.toHaveBeenCalled()
    const managed = await fixture.controller.prepareThreadResume({
      threadId: 'thread-1',
      providerId: 'provider-b',
      model: 'model-b',
      managedOnly: true,
    })
    expect(managed.kind).toBe('resume')
    if (managed.kind === 'resume') {
      await fixture.controller.completeThreadResume({
        threadId: 'thread-1',
        resumeToken: managed.resumeToken,
        succeeded: false,
      })
    }
  })

  it('admits an active managed provider resume with fallback when persisted model is retired or missing', async () => {
    const activeModels = new Set(['Doubao-Seed-2.1-Pro', 'gpt-6.1-terra'])
    const fixture = harness({
      providerSource: id => id === 'aiden' ? 'managed' : undefined,
      validateSelection: async ({ providerId, model }) => providerId === 'aiden' && activeModels.has(model),
      resolveResumeFallbackModel: async providerId => providerId === 'aiden' ? 'Doubao-Seed-2.1-Pro' : undefined,
    })

    for (const persistedModel of ['gpt-6.3-astra', 'gpt-5.6-sol', 'aiden/gpt-5.6-sol', '', undefined]) {
      const prepared = await fixture.controller.prepareThreadResume({
        threadId: 'thread-aiden',
        providerId: 'aiden',
        ...(persistedModel === undefined ? {} : { model: persistedModel }),
      })
      expect(prepared.kind).toBe('resume')
      if (prepared.kind !== 'resume') throw new Error('expected resume preparation')
      expect(prepared.model).toBe('Doubao-Seed-2.1-Pro')
      expect(prepared.configOverrides).toMatchObject({
        model: 'Doubao-Seed-2.1-Pro',
        'model_providers.aiden': expect.objectContaining({ wire_api: 'responses' }),
      })
      await expect(fixture.controller.completeThreadResume({
        threadId: 'thread-aiden',
        resumeToken: prepared.resumeToken,
        succeeded: true,
      })).resolves.toBe(true)
    }

    // Exact in-catalog model preserves exact behavior without rewriting model.
    const exact = await fixture.controller.prepareThreadResume({
      threadId: 'thread-aiden',
      providerId: 'aiden',
      model: 'gpt-6.1-terra',
    })
    expect(exact.kind).toBe('resume')
    if (exact.kind !== 'resume') throw new Error('expected exact resume preparation')
    expect(exact.model).toBeUndefined()
    expect(exact.configOverrides).not.toHaveProperty('model')
    await fixture.controller.completeThreadResume({
      threadId: 'thread-aiden',
      resumeToken: exact.resumeToken,
      succeeded: false,
    })

    // Truly unconfigured provider still rejects as unknown-provider.
    await expect(fixture.controller.prepareThreadResume({
      threadId: 'thread-unknown',
      providerId: 'unconfigured-provider',
      model: 'gpt-6.3-astra',
    })).resolves.toEqual({ kind: 'reject', reason: 'unknown-provider' })

    await fixture.controller.dispose()
  })
})
