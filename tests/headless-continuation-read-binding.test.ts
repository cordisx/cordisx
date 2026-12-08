import { describe, expect, it, vi } from 'vitest'
import { headlessWebContinuation } from '../packages/cli/src/cli/headless-web-continuation.js'

describe('native continuation source read binding', () => {
  it('reattests a previously existing source only after an exact current backend read', async () => {
    let generation = 'backend-1'
    let channelOwned = false
    const effective = {
      cwd: '/fixture',
      modelProvider: 'provider',
      model: 'model',
      reasoningEffort: 'high',
      serviceTier: 'default',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      workMode: 'default',
      activePermissionProfile: null,
      sandbox: { type: 'readOnly', networkAccess: false },
    }
    const preferences = {
      settled: async () => {},
      observationConfirmed: () => true,
      hasUncertainNativeEffect: () => false,
      read: () => ({ application: 'applied', revision: 1, appliedRevision: 1, effective }),
    }
    const source = { providerId: 'provider', remoteSessionId: 'previous-native' }
    const model = { providerId: 'provider', modelId: 'model' }
    const adapter = { readTask: vi.fn(async () => ({ ok: true, value: { ref: source, model } })) }
    const continuation = headlessWebContinuation({
      owner: {} as never,
      stateDirectory: '/fixture',
      configPath: '/fixture/config',
      env: {},
      source: () => ({ preferences: preferences as never, backend: generation, workMode: () => 'default' }),
      channel: () =>
        ({
          snapshot: () => ({
            externalSessions: {},
            bindings: channelOwned ? { x: { sessionId: source.remoteSessionId } } : {},
            jobs: {},
            taskSettings: {},
            continuations: {},
            liveTakeovers: {},
          }),
        }) as never,
    })
    const inspect = () =>
      continuation.authority.inspectCodexSourceConfiguration(source.remoteSessionId, {
        modelProvider: 'provider',
        model: 'model',
        cwd: '/fixture',
      })
    expect(await inspect()).toBeUndefined()
    const read = continuation.trackWebReads(adapter as never, () => generation)
    adapter.readTask.mockResolvedValueOnce({
      ok: true,
      value: { ref: source, model: { ...model, providerId: 'other' } },
    })
    await read({ session: source })
    expect(await inspect()).toBeUndefined()
    await read({ session: source })
    expect((await inspect())?.compatibleWithClaudeHistoryOnly).toBe(true)
    generation = 'backend-2'
    expect(await inspect()).toBeUndefined()
    channelOwned = true
    await read({ session: source })
    expect(await inspect()).toBeUndefined()
  })

  it('does not bind a read that returns after its backend generation changes', async () => {
    let generation = 'before'
    let finish!: (value: unknown) => void
    const adapter = {
      readTask: () =>
        new Promise(resolve => {
          finish = resolve
        }),
    }
    const effective = {
      cwd: '/fixture',
      modelProvider: 'provider',
      model: 'model',
      reasoningEffort: 'high',
      serviceTier: 'default',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      workMode: 'default',
      activePermissionProfile: null,
      sandbox: { type: 'readOnly', networkAccess: false },
    }
    const preferences = {
      settled: async () => {},
      observationConfirmed: () => true,
      hasUncertainNativeEffect: () => false,
      read: () => ({ application: 'applied', revision: 1, appliedRevision: 1, effective }),
    }
    const continuation = headlessWebContinuation({
      owner: {} as never,
      stateDirectory: '/fixture',
      configPath: '/fixture/config',
      env: {},
      source: () => ({ preferences: preferences as never, backend: generation, workMode: () => 'default' }),
      channel: () =>
        ({
          snapshot: () => ({
            externalSessions: {},
            bindings: {},
            jobs: {},
            taskSettings: {},
            continuations: {},
            liveTakeovers: {},
          }),
        }) as never,
    })
    const session = { providerId: 'provider', remoteSessionId: 'old' }
    const pending = continuation.trackWebReads(adapter as never, () => generation)({ session })
    generation = 'after'
    finish({ ok: true, value: { ref: session, model: { providerId: 'provider', modelId: 'model' } } })
    expect((await pending).ok).toBe(true)
    expect(
      await continuation.authority.inspectCodexSourceConfiguration('old', {
        modelProvider: 'provider',
        model: 'model',
        cwd: '/fixture',
      }),
    ).toBeUndefined()
  })
})
