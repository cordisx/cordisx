import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { fixture, message, settle } from './helpers/channel-conversation-fixture.js'

it('switches an existing ACP binding through the production consumer and native session owners', async () => {
  const f = await fixture(undefined, false)
  const prompts: string[] = [], creates: string[] = []
  const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input => {
    const nativeId = `native-${creates.length + 1}`
    return {
      create: async () => {
        creates.push(nativeId)
        return nativeId
      },
      resume: async () => {},
      close: async () => {},
      transport: {
        closed: new Promise<void>(() => {}),
        notify: async () => {},
        request: async (_method: string, value: { prompt?: { text?: string }[] }) => {
          prompts.push(value.prompt?.[0]?.text ?? '')
          input.handlers.update({
            sessionId: nativeId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } },
          })
          return { stopReason: 'end_turn' }
        },
      },
    } as unknown as ChannelAcpWorker
  })
  const config = {
    ...createDefaultHomeConfig(),
    providers: [
      {
        id: 'old',
        kind: 'model-service' as const,
        displayName: 'Old',
        baseUrl: 'https://old.example/v1',
        apiKeyEnv: 'OLD_KEY',
        protocols: ['openai-completions' as const],
        models: { shared: ['old-model'] },
      },
      {
        id: 'new',
        kind: 'model-service' as const,
        displayName: 'New',
        baseUrl: 'https://new.example/v1beta',
        apiKeyEnv: 'NEW_KEY',
        protocols: ['google-generative-ai' as const],
        models: { agy: ['new-model'] },
      },
    ],
    environmentVariables: [
      { name: 'OLD_KEY', value: 'synthetic-old', enabled: true },
      { name: 'NEW_KEY', value: 'synthetic-new', enabled: true },
    ],
  }
  const native = new ChannelNativeSessions({
    bridge: () => undefined,
    nativeRequest: vi.fn() as never,
    cwd: '/tmp',
    execution: { defaults: async () => ({ settings: {} }) } as never,
    configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: '/tmp' }) } as never,
    external: { config: async () => config, env: {} },
  })
  ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
  f.consumer.setNativeExtras(() => native)
  const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
  try {
    await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: false }, 0)
    await f.consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { runtime: 'dsh', providerId: 'old', model: 'old-model', projectId: 'project' },
        permissions: [{
          id: 'alice',
          effect: 'allow',
          userIds: ['alice'],
          fields: ['runtime', 'providerId', 'model', 'projectId'],
        }],
      },
      expectedRevision: 0,
    })
    await f.consumer.receive('initial', message('initial', 'work on the task'))
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(f.consumer.status().jobs[0]?.state).toBe('completed')
    })
    const source = f.consumer.bindings()[0]!.sessionId
    await f.consumer.receive('switch', message('switch', '/runtime agy --provider new --model new-model'))
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
    })
    const target = f.consumer.bindings()[0]!.sessionId
    expect(target).not.toBe(source)
    expect(store.snapshot().externalSessions?.[source]?.state).toBe('ready')
    expect(store.snapshot().externalSessions?.[target]).toMatchObject({
      runtime: 'agy',
      providerId: 'new',
      model: 'new-model',
    })
    expect(store.snapshot().taskConfig.defaults.runtime).toBe('dsh')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain(`Source session: ${source}`)
    expect(creates).toHaveLength(2)
  } finally {
    await native.close()
    workerStart.mockRestore()
  }
})
