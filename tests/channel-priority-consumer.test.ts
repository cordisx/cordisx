import { describe, expect, it, vi } from 'vitest'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { parseChannelTaskConfig } from '../packages/cli/src/launcher/channel-task-config.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { type AgentBridge, createCodexBridgeHandler } from '../packages/cli/src/launcher/agent-bridge.js'
import { a, channel, fixture, message, settle } from './helpers/channel-conversation-fixture.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'

describe('Channel priority and failure notices', () => {
  it('selects a healthy permitted fallback through the external runtime protocol', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true }, 0)
    const config = {
      ...createDefaultHomeConfig(),
      providers: ['first', 'second'].map((id, index) => ({
        id,
        kind: 'model-service' as const,
        displayName: id,
        baseUrl: `https://${id}.example/v1`,
        apiKeyEnv: 'KEY',
        protocols: ['openai-completions' as const],
        models: { shared: [index === 0 ? 'one' : 'two'] },
      })),
      environmentVariables: [{ name: 'KEY', value: 'synthetic-key', enabled: true }],
    }
    const sessions = new ChannelNativeSessions({
      cwd: '/tmp',
      nativeRequest: vi.fn() as never,
      bridge: () => undefined,
      external: { config: async () => config, env: {} },
    })
    const fetch = vi.fn(async (url: string) =>
      url.includes('first.example')
        ? new Response(null, { status: 503 })
        : Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
    )
    vi.stubGlobal('fetch', fetch)
    try {
      Object.assign(f.native, { priorityExternalEvidence: sessions.priorityExternalEvidence })
      f.consumer.setNativeExtras(() =>
        ({
          ...f.native,
          modelOperation: async () => ({
            providers: [
              { providerId: 'first', models: [{ id: 'one' }] },
              { providerId: 'second', models: [{ id: 'two' }] },
            ],
          }),
          validateTaskConfiguration: async () => {},
        }) as never
      )
      const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
      await store.mutate(state => {
        state.taskConfig = parseChannelTaskConfig({
          defaults: { runtime: 'dsh', providerId: 'first', model: 'one', projectId: 'repo' },
          permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
        })
      })
      await f.consumer.modelPriorityOperation('model-priority-set', {
        expectedRevision: 0,
        candidates: [{ providerId: 'first', model: 'one' }, { providerId: 'second', model: 'two' }],
      })
      const defaults = vi.spyOn(f.consumer.taskSettings, 'defaults').mockResolvedValue({
        runtime: 'dsh',
        providerId: 'first',
        model: 'one',
        projectId: 'repo',
      })
      await f.consumer.receive('external-health', message('external-health'))
      await settle(f.consumer)
      expect(f.native.start.mock.calls[0]![6]).toEqual({
        runtime: 'dsh',
        providerId: 'second',
        model: 'two',
        projectId: 'repo',
      })
      expect(fetch).toHaveBeenCalledTimes(2)
      defaults.mockRestore()
    } finally {
      vi.unstubAllGlobals()
      await sessions.close()
    }
  })
  it('uses an explicit matching scope without reading a broken global default and allows configuration repair', async () => {
    const global = vi.fn(async () => {
      throw new Error('GLOBAL_RUNTIME_CONFIGURATION_INVALID: CORDISX_DEFAULT_RUNTIME')
    })
    const f = await fixture(undefined, true, false, global)
    f.consumer.setNativeExtras(() =>
      ({
        ...f.native,
        modelOperation: async () => ({ providers: [{ providerId: 'first', models: [{ id: 'one' }] }] }),
        creationSelection: async () => ({ providerId: 'first', model: 'one' }),
        validateTaskConfiguration: async () => {},
      }) as never
    )
    expect(await f.consumer.taskSettings.call('task-config', {})).toMatchObject({ globalRuntimeStatus: 'invalid' })
    global.mockClear()
    await f.consumer.taskSettings.call('task-config-set', {
      config: { scopes: [{ id: 'alice', userIds: ['alice'], settings: { runtime: 'codex' } }] },
      expectedRevision: 0,
    })
    expect(global).not.toHaveBeenCalled()
    await f.consumer.policySet({ enabled: true }, 0)
    await f.consumer.receive('explicit-scope', message('explicit-scope'))
    await settle(f.consumer)
    expect(f.native.start).toHaveBeenCalledOnce()
    expect(global).not.toHaveBeenCalled()
  })

  it('fails safely if a broken global default is needed to interpret inherited fields', async () => {
    const global = vi.fn(async () => {
      throw new Error('GLOBAL_RUNTIME_CONFIGURATION_INVALID: CORDISX_DEFAULT_RUNTIME')
    })
    const f = await fixture(undefined, true, false, global)
    await f.consumer.policySet({ enabled: true }, 0)
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({
        defaults: { providerId: 'old-provider', model: 'old-model' },
        scopes: [{ id: 'alice', userIds: ['alice'], settings: { runtime: 'codex' } }],
      })
    })
    await f.consumer.receive('ambiguous-inherited', message('ambiguous-inherited'))
    await settle(f.consumer)
    expect(f.native.start).not.toHaveBeenCalled()
    expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'failed', code: 'GLOBAL_RUNTIME_CONFIGURATION_INVALID' })
  })

  it('reports incompatible saved defaults before starting an inherited runtime', async () => {
    const f = await fixture(undefined, true, false, async () => 'dsh')
    await f.consumer.policySet({ enabled: true }, 0)
    f.consumer.setNativeExtras(() =>
      ({
        ...f.native,
        modelOperation: async () => ({ providers: [] }),
        creationSelection: async () => ({ runtime: 'dsh' }),
        validateTaskConfiguration: async () => {},
      }) as never
    )
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({
        defaults: { providerId: 'old-provider', model: 'old-model', projectId: 'repo' },
        externalRuntimePermissions: 'runtime-managed',
      })
    })
    await f.consumer.receive('incompatible-inherited', message('incompatible-inherited'))
    await settle(f.consumer)
    expect(f.native.start).not.toHaveBeenCalled()
    expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'failed', code: 'SELECTION_OUTSIDE_CATALOG' })
  })
  it('does not bypass an existing priority policy when the external runtime is inherited globally', async () => {
    const f = await fixture(undefined, true, false, async () => 'dsh')
    await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'first', model: 'one' }],
    })
    await f.consumer.receive('inherited-external-priority', message('inherited-external-priority'))
    await settle(f.consumer)
    expect(f.native.start).not.toHaveBeenCalled()
    expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'failed', code: 'EXTERNAL_MODEL_PRIORITY_UNAVAILABLE' })
  })
  it('does not silently bypass a configured priority policy for a new external runtime', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({ defaults: { runtime: 'dsh' } })
    })
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'first', model: 'one' }],
    })
    await f.consumer.receive('external-priority', message('external-priority'))
    await settle(f.consumer)
    expect(f.native.start).not.toHaveBeenCalled()
    expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'failed', code: 'EXTERNAL_MODEL_PRIORITY_UNAVAILABLE' })
  })
  it('validates model capabilities before spending a probe request', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true }, 0)
    const preflight = vi.fn().mockResolvedValue(true)
    Object.assign(f.native, { priorityPreflight: preflight })
    f.consumer.setNativeExtras(() =>
      ({
        ...f.native,
        modelOperation: async () => ({
          providers: [
            { providerId: 'first', models: [{ id: 'one' }] },
            { providerId: 'second', models: [{ id: 'two', supportsFastMode: true }] },
          ],
        }),
        validateTaskConfiguration: async () => {},
      }) as never
    )
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({
        defaults: { fast: true },
        permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
      })
    })
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'first', model: 'one' }, { providerId: 'second', model: 'two' }],
    })
    await f.consumer.receive('inbox:capability', message('om_capability'))
    await settle(f.consumer)
    expect(preflight).toHaveBeenCalledOnce()
    expect(preflight.mock.calls[0]![0]).toEqual({ providerId: 'second', model: 'two' })
    expect(f.native.start.mock.calls[0]![6]).toEqual({ providerId: 'second', model: 'two', fast: true })
  })
  it('composes real preflight with an authentication failure and selects the next model', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true }, 0)
    const catalog = [
      { providerId: 'first', models: [{ id: 'one' }] },
      { providerId: 'second', models: [{ id: 'two' }] },
    ]
    const nativeRequest = vi.fn(async () => ({}))
    const handler = createCodexBridgeHandler({ catalog: async () => catalog, nativeRequest } as never, '/tmp')
    const sessions = new ChannelNativeSessions({
      cwd: '/tmp',
      nativeRequest,
      bridge: () =>
        ({ call: (_app: string, operation: string, value: unknown) => handler(operation, value) }) as AgentBridge,
      memoryConnect: async providerId => ({ baseUrl: `https://${providerId}.example`, headers: {}, dispose() {} }),
    })
    const fetch = vi.fn(async (url: string) =>
      url.includes('first.example')
        ? new Response(null, { status: 401 })
        : new Response('{"status":"completed"}', { status: 200 })
    )
    vi.stubGlobal('fetch', fetch)
    try {
      Object.assign(f.native, { priorityPreflight: sessions.priorityPreflight })
      f.consumer.setNativeExtras(() =>
        ({
          ...f.native,
          modelOperation: async () => ({ providers: catalog }),
          validateTaskConfiguration: async () => {},
        }) as never
      )
      const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
      await store.mutate(state => {
        state.taskConfig = parseChannelTaskConfig({
          permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
        })
      })
      await f.consumer.modelPriorityOperation('model-priority-set', {
        expectedRevision: 0,
        candidates: [{ providerId: 'first', model: 'one' }, { providerId: 'second', model: 'two' }],
      })
      await f.consumer.receive('inbox:probe', message('om_probe', 'private fixture message'))
      await settle(f.consumer)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(fetch.mock.calls)).not.toContain('private fixture message')
      expect(nativeRequest).not.toHaveBeenCalled()
      expect(f.native.start.mock.calls[0]![6]).toEqual({ providerId: 'second', model: 'two' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('notifies on failure when automatic final replies are disabled', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true, autoReply: false, replyMode: 'none' }, 0)
    await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: false }, a)
    f.native.completion.mockResolvedValue({ state: 'failed', code: 'PRIVATE' } as never)
    await f.consumer.receive('inbox:agent-mode', message('om_agent_mode'))
    await settle(f.consumer)
    expect(f.runtime.notifyOnce).toHaveBeenCalledOnce()
    expect(f.runtime.notifyOnce.mock.calls[0]![0]).toMatchObject({
      text: '任务处理失败，请联系管理员。',
      target: { ...channel(), threadId: 'om_agent_mode', semantics: 'reply-chain' },
    })
  })
  it('honors the explicit failure notice setting independently of automatic final replies', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
    await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
    await f.consumer.modelPriorityOperation('failure-notices-set', { expectedRevision: 0, enabled: false })
    f.native.completion.mockResolvedValue({ state: 'failed', code: 'PRIVATE' } as never)
    await f.consumer.receive('inbox:notice-off', message('om_notice_off'))
    await settle(f.consumer)
    expect(f.runtime.notifyOnce).not.toHaveBeenCalled()
  })
  it('chooses the first authorized candidate passing a side-effect-free preflight for a new chat', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true }, 0)
    const preflight = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    Object.assign(f.native, { priorityPreflight: preflight })
    const extra = {
      ...f.native,
      modelOperation: async () => ({
        providers: [
          { providerId: 'first', models: [{ id: 'one' }] },
          { providerId: 'second', models: [{ id: 'two' }] },
        ],
      }),
      validateTaskConfiguration: async () => {},
    }
    f.consumer.setNativeExtras(() => extra as never)
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({
        permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
      })
    })
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'first', model: 'one' }, { providerId: 'second', model: 'two' }],
    })
    await f.consumer.receive('inbox:priority', message('om_priority'))
    await settle(f.consumer)
    expect(preflight).toHaveBeenCalledTimes(2)
    expect(f.native.start).toHaveBeenCalledOnce()
    expect(f.native.start.mock.calls[0]![6]).toEqual({ providerId: 'second', model: 'two' })
  })
  it('does not override an explicit scoped model or use an unauthorized priority candidate', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
    const preflight = vi.fn().mockResolvedValue(true)
    Object.assign(f.native, { priorityPreflight: preflight })
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'first', model: 'one' }],
    })
    await f.consumer.receive('inbox:unauthorized', message('om_unauthorized'))
    await settle(f.consumer)
    expect(preflight).not.toHaveBeenCalled()
    expect(f.native.start).not.toHaveBeenCalled()
    expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'failed', code: 'MODEL_PRIORITY_UNAVAILABLE' })
    expect(f.runtime.notifyOnce.mock.calls[0]![0].text).toBe('模型选择暂不可用，请联系管理员。')
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({ defaults: { providerId: 'chosen', model: 'chosen-model' } })
    })
    const defaults = vi.spyOn(f.consumer.taskSettings, 'defaults').mockResolvedValue({
      providerId: 'chosen',
      model: 'chosen-model',
    })
    await f.consumer.receive('inbox:explicit', message('om_explicit', 'hello', channel('other')))
    await settle(f.consumer)
    expect(preflight).not.toHaveBeenCalled()
    expect(f.native.start.mock.calls[0]![6]).toEqual({ providerId: 'chosen', model: 'chosen-model' })
    defaults.mockRestore()
  })
  it.each(['healthy', 'inconclusive', 'unavailable'] as const)(
    'uses a prioritized configured default unless its probe is explicitly %s',
    async status => {
      const f = await fixture()
      await f.consumer.policySet({ enabled: true }, 0)
      const evidence = vi.fn(async (candidate: { providerId: string }) =>
        candidate.providerId === 'first' ? status : 'healthy'
      )
      const preflight = vi.fn(async () => true)
      Object.assign(f.native, { priorityPreflight: preflight, priorityEvidence: evidence })
      f.consumer.setNativeExtras(() =>
        ({
          ...f.native,
          modelOperation: async () => ({
            providers: [
              { providerId: 'first', models: [{ id: 'one' }] },
              { providerId: 'second', models: [{ id: 'two' }] },
            ],
          }),
          validateTaskConfiguration: async () => {},
        }) as never
      )
      const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
      await store.mutate(state => {
        state.taskConfig = parseChannelTaskConfig({
          defaults: { providerId: 'first', model: 'one' },
          permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
        })
      })
      await f.consumer.modelPriorityOperation('model-priority-set', {
        expectedRevision: 0,
        candidates: [{ providerId: 'first', model: 'one' }, { providerId: 'second', model: 'two' }],
      })
      const defaults = vi.spyOn(f.consumer.taskSettings, 'defaults').mockResolvedValue({
        providerId: 'first',
        model: 'one',
      })
      await f.consumer.receive(`inbox:${status}`, message(`om_${status}`))
      await settle(f.consumer)
      expect(f.native.start.mock.calls[0]![6]).toEqual(
        status === 'unavailable'
          ? { providerId: 'second', model: 'two' }
          : { providerId: 'first', model: 'one' },
      )
      expect(preflight).toHaveBeenCalledTimes(status === 'unavailable' ? 1 : 0)
      defaults.mockRestore()
    },
  )
  it('uses priority candidates after an unavailable default that is outside the list', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true }, 0)
    Object.assign(f.native, {
      priorityPreflight: vi.fn(async () => true),
      priorityEvidence: vi.fn(async (candidate: { providerId: string }) =>
        candidate.providerId === 'default' ? 'unavailable' : 'healthy'
      ),
    })
    f.consumer.setNativeExtras(() =>
      ({
        ...f.native,
        modelOperation: async () => ({ providers: [{ providerId: 'fallback', models: [{ id: 'backup' }] }] }),
        validateTaskConfiguration: async () => {},
      }) as never
    )
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({
        defaults: { providerId: 'default', model: 'primary' },
        permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
      })
    })
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'fallback', model: 'backup' }],
    })
    const defaults = vi.spyOn(f.consumer.taskSettings, 'defaults').mockResolvedValue({
      providerId: 'default',
      model: 'primary',
    })
    await f.consumer.receive('inbox:outside-default', message('om_outside_default'))
    await settle(f.consumer)
    expect(f.native.start.mock.calls[0]![6]).toEqual({ providerId: 'fallback', model: 'backup' })
    defaults.mockRestore()
  })
  it('rechecks priority changes made while preflight is in progress', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true }, 0)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const started = new Promise<void>(resolve => {
      entered = resolve
    })
    Object.assign(f.native, {
      priorityPreflight: vi.fn(async () => {
        entered()
        await gate
        return true
      }),
    })
    f.consumer.setNativeExtras(() =>
      ({
        ...f.native,
        modelOperation: async () => ({ providers: [{ providerId: 'first', models: [{ id: 'one' }] }] }),
        validateTaskConfiguration: async () => {},
      }) as never
    )
    const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({
        permissions: [{ id: 'allow', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model'] }],
      })
    })
    await f.consumer.modelPriorityOperation('model-priority-set', {
      expectedRevision: 0,
      candidates: [{ providerId: 'first', model: 'one' }],
    })
    await f.consumer.receive('inbox:priority-race', message('om_priority_race'))
    await started
    await f.consumer.modelPriorityOperation('model-priority-set', { expectedRevision: 1, candidates: [] })
    release()
    await f.consumer.pump()
    expect(f.native.start).not.toHaveBeenCalled()
    await settle(f.consumer)
    expect(f.native.start).toHaveBeenCalledOnce()
    expect(f.native.start.mock.calls[0]![6]).toEqual({})
  })
  it('sends one generic failure notice to the original conversation without provider errors', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true, autoReply: true, replyMode: 'reply' }, 0)
    await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
    f.native.completion.mockResolvedValue({ state: 'failed', code: 'SECRET_BACKEND_DETAILS' } as never)
    await f.consumer.receive('inbox:failure', message('om_failure'))
    await settle(f.consumer)
    await settle(f.consumer)
    expect(f.runtime.notifyOnce).toHaveBeenCalledOnce()
    expect(f.runtime.notifyOnce.mock.calls[0]![0]).toMatchObject({
      text: '任务处理失败，请联系管理员。',
      target: { ...channel(), threadId: 'om_failure', semantics: 'reply-chain' },
    })
    expect(f.consumer.status(a).jobs[0]!.state).toBe('failed')
  })
  it('keeps uncertain dispatch fenced and sends at most one notice', async () => {
    const f = await fixture()
    await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
    await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
    f.native.start.mockRejectedValueOnce(new Error('private diagnostic'))
    await f.consumer.receive('inbox:uncertain', message('om_uncertain'))
    await settle(f.consumer)
    await settle(f.consumer)
    expect(f.native.start).toHaveBeenCalledOnce()
    expect(f.runtime.notifyOnce).toHaveBeenCalledOnce()
    expect(f.runtime.notifyOnce.mock.calls[0]![0].text).toBe('任务状态暂时无法确认，请联系管理员核查。')
    expect(f.consumer.status(a).jobs[0]!.state).toBe('reconciliation-required')
  })
  it('does not send a failure notice when sending is denied', async () => {
    const f = await fixture()
    await f.consumer.policySet({
      enabled: true,
      autoReply: true,
      rules: [{ id: 'deny-send', action: 'send', effect: 'deny', userIds: ['alice'] }],
    }, 0)
    await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
    f.native.completion.mockResolvedValue({ state: 'failed', code: 'PRIVATE' } as never)
    await f.consumer.receive('inbox:denied', message('om_denied'))
    await settle(f.consumer)
    expect(f.runtime.notifyOnce).not.toHaveBeenCalled()
  })
})
