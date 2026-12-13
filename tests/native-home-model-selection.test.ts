import { describe, expect, it } from 'vitest'
import { composer } from './fixtures/native-model-provider-composer.js'
import { harness, settle } from './fixtures/native-model-provider-transport-harness.js'
import { validateOwnedNextSend } from '../packages/cli/src/renderer/native-home-model-selection.js'

describe('native home model staging', () => {
  it('stages a guarded cross-provider default and its supported effort without changing native globals', async () => {
    const { dom, transport, channel, requests } = await harness(
      undefined,
      () => ({ efforts: ['low', 'high'], defaultEffort: 'low' }),
    )
    channel.selectionRead.mockResolvedValueOnce({
      available: true,
      revision: 10,
      effective: { providerId: 'provider-a', model: 'model-a' },
      draftPreference: { providerId: 'provider-b', model: 'model-b', generation: 4, reasoningEffort: 'high' },
    })
    const fresh = composer(dom.window.document, null)
    await settle()
    expect(
      await transport.select({ providerId: 'provider-b', model: 'model-b' }, {
        source: 'preference',
        expectedRevision: 10,
      }),
    ).toBe('accepted')
    expect(transport.getSnapshot().nextSend).toEqual({
      providerId: 'provider-b',
      model: 'model-b',
      reasoningEffort: 'high',
    })
    expect(fresh.selectModel).not.toHaveBeenCalled()
    expect(channel.selectionSelect).not.toHaveBeenCalled()
    expect(requests.some(request => request.method === 'config/batchWrite')).toBe(false)
    transport.dispose()
    dom.window.close()
  })

  it('does not silently downgrade an unsupported default effort', async () => {
    const { dom, transport, channel } = await harness(undefined, () => ({ efforts: ['low'], defaultEffort: 'low' }))
    channel.selectionRead.mockResolvedValueOnce({
      available: true,
      revision: 10,
      effective: { providerId: 'provider-a', model: 'model-a' },
      draftPreference: { providerId: 'provider-b', model: 'model-b', generation: 4, reasoningEffort: 'high' },
    })
    composer(dom.window.document, null)
    await settle()
    expect(
      await transport.select({ providerId: 'provider-b', model: 'model-b' }, {
        source: 'preference',
        expectedRevision: 10,
      }),
    ).toBe('unavailable')
    expect(transport.getSnapshot().nextSend).toBeUndefined()
    transport.dispose()
    dom.window.close()
  })
  it('validates an initiated Send through only its own inert layout, not modal isolation or a retired model', async () => {
    const { dom, channel, transport } = await harness()
    const fresh = composer(dom.window.document, null)
    await settle()
    const owner = fresh.trigger.closest<HTMLElement>('[data-codex-composer-root]')!
    const layout = dom.window.document.createElement('div')
    layout.dataset.composerLayout = ''
    layout.setAttribute('role', 'presentation')
    owner.append(layout)
    layout.append(owner.querySelector('footer')!)
    layout.setAttribute('inert', '')
    const target = { providerId: 'provider-a', model: 'model-b' }
    expect(await validateOwnedNextSend(target, undefined, fresh.trigger, owner, channel, () => undefined)).toBe(true)
    owner.setAttribute('inert', '')
    expect(await validateOwnedNextSend(target, undefined, fresh.trigger, owner, channel, () => undefined)).toBe(false)
    owner.removeAttribute('inert')
    channel.catalogRead.mockResolvedValueOnce([])
    expect(await validateOwnedNextSend(target, undefined, fresh.trigger, owner, channel, () => undefined)).toBe(false)
    expect(fresh.selectModel).not.toHaveBeenCalled()
    transport.dispose()
    dom.window.close()
  })
  it('stages a same-provider home model absent from the native catalog without mutating native defaults', async () => {
    const { dom, requests, transport, channel } = await harness()
    const fresh = composer(dom.window.document, null)
    await settle()
    channel.selectionSelect.mockClear()
    expect(await transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    expect(fresh.selectModel).not.toHaveBeenCalled()
    expect(channel.selectionSelect).not.toHaveBeenCalled()
    expect(requests.some(request => request.method === 'config/batchWrite')).toBe(false)
    expect(transport.getSnapshot()).toMatchObject({
      modelProvider: 'provider-a',
      model: 'model-a',
      nextSend: { providerId: 'provider-a', model: 'model-b' },
    })
    transport.dispose()
    dom.window.close()
  })

  it('admits a staged same-provider home model through the Host grant without existing-thread synchronization', async () => {
    const { dom, transport, channel } = await harness()
    const fresh = composer(dom.window.document, null)
    await settle()
    expect(await transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    channel.submissionPrepare.mockResolvedValueOnce({
      status: 'allow-original',
      operationToken: 'home-operation-token',
      projection: { available: true, revision: 97, effective: { providerId: 'provider-a', model: 'model-b' } },
    })
    const hook = (globalThis as any).__cordisxNativeSubmitHook
    expect(await hook({ target: 'local', response: false, promptOverride: false }))
      .toMatchObject({ allow: true, operationToken: 'home-operation-token' })
    expect(channel.selectionSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'provider-a',
      model: 'model-b',
      mode: 'stage-send',
    }))
    expect(fresh.selectModel).not.toHaveBeenCalled()
    expect(channel.submissionConfirm).not.toHaveBeenCalled()
    expect(transport.getSnapshot().nextSend).toBeUndefined()
    transport.dispose()
    dom.window.close()
  })

  it('revalidates a home draft before Send and rejects a retired model without native effects', async () => {
    const { dom, transport, channel } = await harness()
    const fresh = composer(dom.window.document, null)
    await settle()
    expect(await transport.select({ providerId: 'provider-a', model: 'model-b' })).toBe('accepted')
    channel.catalogRead.mockResolvedValueOnce([])
    const hook = (globalThis as any).__cordisxNativeSubmitHook
    expect(await hook({ target: 'local', response: false, promptOverride: false }))
      .toEqual({ allow: false })
    expect(channel.selectionSelect).not.toHaveBeenCalled()
    expect(channel.submissionPrepare).not.toHaveBeenCalled()
    expect(fresh.selectModel).not.toHaveBeenCalled()
    expect(transport.getSnapshot().nextSend).toMatchObject({ providerId: 'provider-a', model: 'model-b' })
    transport.dispose()
    dom.window.close()
  })

  it('stages only the current guarded same-provider home preference', async () => {
    const { dom, transport, channel } = await harness()
    channel.selectionRead.mockResolvedValueOnce({
      available: true,
      revision: 10,
      effective: { providerId: 'provider-a', model: 'model-a' },
      draftPreference: { providerId: 'provider-a', model: 'model-b', generation: 4 },
    })
    const fresh = composer(dom.window.document, null)
    await settle()
    expect(
      await transport.select(
        { providerId: 'provider-a', model: 'model-b' },
        { source: 'preference', expectedRevision: 9 },
      ),
    ).toBe('unavailable')
    expect(transport.getSnapshot().nextSend).toBeUndefined()
    expect(
      await transport.select(
        { providerId: 'provider-a', model: 'model-b' },
        { source: 'preference', expectedRevision: 10 },
      ),
    ).toBe('accepted')
    expect(transport.getSnapshot().nextSend).toMatchObject({ providerId: 'provider-a', model: 'model-b' })
    expect(fresh.selectModel).not.toHaveBeenCalled()
    expect(channel.selectionSelect).not.toHaveBeenCalled()
    transport.dispose()
    dom.window.close()
  })

  it('admits an already-effective home model on New Chat when Host grants allow-original', async () => {
    const { dom, transport, channel } = await harness()
    composer(dom.window.document, null)
    await settle()
    channel.submissionPrepare.mockResolvedValueOnce({
      status: 'allow-original',
      operationToken: 'home-effective-token',
    })
    const hook = (globalThis as any).__cordisxNativeSubmitHook
    expect(await hook({ target: 'local', response: false, promptOverride: false }))
      .toMatchObject({ allow: true, operationToken: 'home-effective-token' })
    expect(channel.submissionCancel).not.toHaveBeenCalled()
    expect(transport.getSnapshot().notice).toBeUndefined()
    transport.dispose()
    dom.window.close()
  })
})
