import { expect, it, vi } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { ChannelExternalInputJournal } from '../packages/cli/src/launcher/channel-external-input-journal.js'
import { account, channel, fixture, message, settle } from './helpers/channel-conversation-fixture.js'

it.each([
  { consent: false, projectId: 'project', code: 'EXTERNAL_RUNTIME_CONSENT_REQUIRED' },
  { consent: true, projectId: undefined, code: 'EXTERNAL_PROJECT_REQUIRED' },
])('does not start an inherited runtime without its permissions and project: $code', async test => {
  const f = await fixture(undefined, false, false, async () => 'dsh')
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'service',
      kind: 'model-service' as const,
      displayName: 'Service',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as const],
      models: { shared: ['model'] },
    }],
  }
  const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockRejectedValue(new Error('unexpected worker'))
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
  try {
    await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: false }, 0)
    await f.consumer.taskSettings.call('task-config-set', {
      config: {
        ...(test.consent ? { externalRuntimePermissions: 'runtime-managed' } : {}),
        defaults: { providerId: 'service', model: 'model', ...(test.projectId ? { projectId: test.projectId } : {}) },
      },
      expectedRevision: 0,
    })
    expect(await f.consumer.taskSettings.call('task-config', {})).toMatchObject({ globalRuntime: 'dsh' })
    await f.consumer.receive('inherited-guard', message('inherited-guard'))
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(f.consumer.status().jobs[0]).toMatchObject({ state: 'failed', code: test.code })
    }, { timeout: 5000 })
    expect(workerStart).not.toHaveBeenCalled()
  } finally {
    await native.close()
    workerStart.mockRestore()
  }
})

it('rechecks an inherited global runtime after a worker starts and before session creation', async () => {
  let selected: 'codex' | 'dsh' = 'dsh'
  const f = await fixture(undefined, false, false, async () => selected)
  const create = vi.fn(async () => 'native-session')
  const request = vi.fn()
  const close = vi.fn(async () => {})
  const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () => {
    selected = 'codex'
    return { create, close, transport: { request } } as unknown as ChannelAcpWorker
  })
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'service',
      kind: 'model-service' as const,
      displayName: 'Service',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as const],
      models: { shared: ['model'] },
    }],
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
  try {
    await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: false }, 0)
    await f.consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { providerId: 'service', model: 'model', projectId: 'project' },
      },
      expectedRevision: 0,
    })
    await f.consumer.receive('inherited-fence', message('inherited-fence'))
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(close).toHaveBeenCalledOnce()
    }, { timeout: 5000 })
    expect(workerStart).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  } finally {
    await native.close()
    workerStart.mockRestore()
  }
})

it('creates and replies through the selected Channel runtime without using the Codex bridge', async () => {
  const f = await fixture(undefined, false)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'service',
      kind: 'model-service' as const,
      displayName: 'Service',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as const],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'PRIVATE_TEST_KEY', enabled: true }],
  }
  const prompt = vi.fn()
  let finishInterrupted: ((result: { stopReason: string }) => void) | undefined
  const cancel = vi.fn(async () => finishInterrupted?.({ stopReason: 'cancelled' }))
  const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input =>
    ({
      create: async () => 'native-session',
      resume: async () => {},
      close: async () => {},
      transport: {
        closed: new Promise<void>(() => {}),
        notify: cancel,
        request: async (method: string, value: unknown) => {
          prompt(method, value)
          const request = value as { prompt?: readonly { text?: string }[] }
          if (request.prompt?.[0]?.text === 'interrupt me') {
            input.handlers.update({
              sessionId: 'native-session',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live partial' } },
            })
            return await new Promise<{ stopReason: string }>(resolve => finishInterrupted = resolve)
          }
          input.handlers.update({
            sessionId: 'native-session',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'runtime reply' },
            },
          })
          return { stopReason: 'end_turn' }
        },
      },
    }) as unknown as ChannelAcpWorker
  )
  const codex = vi.fn(async () => {
    throw new Error('Codex must not be called')
  })
  const native = new ChannelNativeSessions({
    bridge: () => undefined,
    nativeRequest: codex as never,
    cwd: '/tmp',
    execution: { defaults: async () => ({ settings: {} }) } as never,
    configuration: { validateProject: async () => {}, prepareProject: async () => ({ cwd: '/tmp' }) } as never,
    external: { config: async () => config, env: {} },
  })
  const consumerInput = (f.consumer as unknown as { input: { native: () => unknown } }).input
  consumerInput.native = () => native
  f.consumer.setNativeExtras(() => native)
  const journalDirectory = path.join(path.dirname(f.file), 'platform-inputs')
  const externalTasks = f.consumer.externalTasks.withJournal(new ChannelExternalInputJournal(journalDirectory))
  const platform = createServiceCodexPlatform({
    backend: { models: async () => ({ providers: [] }), nativeRequest: codex as never },
    stateDirectory: '/tmp/unused-external-platform',
    generation: 'owner',
    externalTasks: () => externalTasks,
  })
  try {
    await f.consumer.policySet({ enabled: true, autoCreate: true, autoReply: true }, 0)
    await f.consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { runtime: 'dsh', providerId: 'service', model: 'model', projectId: 'project' },
      },
      expectedRevision: 0,
    })
    await f.consumer.receive('incoming-1', message('message-1', 'hello'))
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(f.consumer.status().jobs).toEqual(
        expect.arrayContaining([expect.objectContaining({ state: 'completed' })]),
      )
    }, { timeout: 5000 })
    expect(workerStart).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: 'dsh', providerId: 'service', model: 'model', cwd: '/tmp' }),
    )
    expect(prompt).toHaveBeenCalledOnce()
    expect(codex).not.toHaveBeenCalled()
    const sessionId = f.consumer.bindings()[0]?.sessionId
    expect(sessionId).toMatch(/^cx-acp-/u)
    expect(f.consumer.externalTasks.externalTaskRead({ providerId: 'service', remoteSessionId: sessionId! }))
      .toMatchObject({
        ref: { providerId: 'service', remoteSessionId: sessionId },
        model: { providerId: 'service', modelId: 'model' },
        turns: [{
          items: [{ kind: 'user-message', text: 'hello' }, { kind: 'assistant-message', text: 'runtime reply' }],
        }],
      })
    expect(f.consumer.externalTasks.externalTaskRead({ providerId: 'other', remoteSessionId: sessionId! }))
      .toBeUndefined()
    expect(await platform.listTasks({})).toMatchObject({
      ok: true,
      value: { sessions: [{ ref: { providerId: 'service', remoteSessionId: sessionId } }] },
    })
    const projected = await platform.withExactProviderGeneration!(
      'service',
      adapter => adapter.readTask({ session: { providerId: 'service', remoteSessionId: sessionId! } }),
    )
    expect(projected).toMatchObject({ ok: true, value: { ref: { providerId: 'service', remoteSessionId: sessionId } } })
    expect(JSON.stringify(projected)).not.toContain('native-session')
    expect(JSON.stringify(projected)).not.toContain('PRIVATE_TEST_KEY')
    const ref = { providerId: 'service', remoteSessionId: sessionId! }
    const notificationCount = f.runtime.notifyOnce.mock.calls.length
    const continuation = parseServiceTaskRequest('control-task', { action: 'continue', session: ref })
    expect(
      await platform.withExactProviderGeneration!('service', adapter =>
        executeServiceTaskRequest({
          request: continuation,
          scope: { sessions: [ref] },
          platform: { ...adapter, listTasks: input => platform.listTasks(input) },
          current: () => true,
          source: 'web',
          markEffect: vi.fn(),
        })),
    ).toMatchObject({ ok: true, value: { action: 'continue', session: { ref } } })
    expect(workerStart).toHaveBeenCalledOnce()
    const request = parseServiceTaskRequest('submit', { session: ref, message: 'continue from web' })
    const submitted = await platform.withExactProviderGeneration!('service', adapter =>
      executeServiceTaskRequest({
        request,
        scope: { sessions: [ref] },
        platform: { ...adapter, listTasks: input => platform.listTasks(input) },
        current: () => true,
        source: 'web',
        markEffect: vi.fn(),
      }))
    expect(submitted).toMatchObject({ ok: true, value: { session: ref } })
    await vi.waitFor(async () => {
      const read = await platform.readTask({ session: ref })
      expect(read).toMatchObject({
        ok: true,
        value: {
          turns: expect.arrayContaining([expect.objectContaining({
            items: expect.arrayContaining([
              expect.objectContaining({ kind: 'user-message', text: 'continue from web' }),
              expect.objectContaining({ kind: 'assistant-message', text: 'runtime reply' }),
            ]),
          })]),
        },
      })
    })
    const nativeRequest = parseServiceTaskRequest('submit', { session: ref, message: 'continue from codex' })
    const nativeSubmitted = await platform.withExactProviderGeneration!(
      'service',
      adapter =>
        executeServiceTaskRequest({
          request: nativeRequest,
          scope: { sessions: [ref] },
          platform: { ...adapter, listTasks: input => platform.listTasks(input) },
          current: () => true,
          source: 'codex',
          markEffect: vi.fn(),
        }),
    )
    expect(nativeSubmitted).toMatchObject({ ok: true, value: { session: ref } })
    await vi.waitFor(async () => {
      const read = await platform.readTask({ session: ref })
      expect(read).toMatchObject({
        ok: true,
        value: {
          turns: expect.arrayContaining([expect.objectContaining({
            state: 'completed',
            items: expect.arrayContaining([
              expect.objectContaining({ kind: 'user-message', text: 'continue from codex' }),
            ]),
          })]),
        },
      })
    })
    const pendingRequest = parseServiceTaskRequest('submit', { session: ref, message: 'interrupt me' })
    const pending = await platform.withExactProviderGeneration!('service', adapter =>
      executeServiceTaskRequest({
        request: pendingRequest,
        scope: { sessions: [ref] },
        platform: { ...adapter, listTasks: input => platform.listTasks(input) },
        current: () => true,
        source: 'web',
        markEffect: vi.fn(),
      })) as { ok: boolean; value?: { turnId: string } }
    expect(pending).toMatchObject({ ok: true, value: { session: ref } })
    expect(await platform.readTask({ session: ref })).toMatchObject({
      ok: true,
      value: {
        turns: expect.arrayContaining([expect.objectContaining({
          id: pending.value!.turnId,
          state: 'in-progress',
          items: expect.arrayContaining([
            expect.objectContaining({ kind: 'user-message', text: 'interrupt me' }),
            expect.objectContaining({ kind: 'assistant-message', text: 'live partial' }),
          ]),
        })]),
      },
    })
    const interruption = parseServiceTaskRequest('control-turn', {
      action: 'interrupt',
      session: ref,
      turnId: pending.value!.turnId,
    })
    expect(
      await platform.withExactProviderGeneration!('service', adapter =>
        executeServiceTaskRequest({
          request: interruption,
          scope: { sessions: [ref] },
          platform: { ...adapter, listTasks: input => platform.listTasks(input) },
          current: () => true,
          source: 'codex',
          markEffect: vi.fn(),
        })),
    ).toMatchObject({ ok: true, value: { action: 'interrupt', turnId: pending.value!.turnId } })
    expect(await platform.readTask({ session: ref })).toMatchObject({
      ok: true,
      value: {
        turns: expect.arrayContaining([expect.objectContaining({
          id: pending.value!.turnId,
          state: 'interrupted',
          items: expect.arrayContaining([expect.objectContaining({ kind: 'assistant-message', text: 'live partial' })]),
        })]),
      },
    })
    expect(cancel).toHaveBeenCalledWith('session/cancel', { sessionId: 'native-session' })
    const journalFiles = await readdir(journalDirectory)
    const sources = await Promise.all(
      journalFiles.map(async file => JSON.parse(await readFile(path.join(journalDirectory, file), 'utf8')).source),
    )
    expect(sources.sort()).toEqual(['codex', 'web', 'web'])
    const recovered = await f.consumer.externalTasks.withJournal(new ChannelExternalInputJournal(journalDirectory))
      .externalTaskRead(ref)
    expect(recovered?.turns.map(turn => turn.items.find(item => item.kind === 'user-message')?.text))
      .toEqual(['hello', 'continue from web', 'continue from codex', 'interrupt me'])
    const rejected = await platform.withExactProviderGeneration!('service', adapter =>
      executeServiceTaskRequest({
        request,
        scope: { sessions: [ref] },
        platform: { ...adapter, listTasks: input => platform.listTasks(input) },
        current: () => false,
        source: 'web',
        markEffect: vi.fn(),
      }))
    expect(rejected).toMatchObject({ ok: false })
    expect(prompt).toHaveBeenCalledTimes(4)
    expect(f.runtime.notifyOnce.mock.calls.length).toBe(notificationCount)
    expect(JSON.stringify(f.runtime.notifyOnce.mock.calls)).toContain('runtime reply')
  } finally {
    finishInterrupted?.({ stopReason: 'cancelled' })
    await platform.close()
    await native.close()
    workerStart.mockRestore()
  }
})

it('uses the selected runtime catalog when a Channel scope overrides the creation runtime', async () => {
  const f = await fixture(undefined, false)
  const native = new ChannelNativeSessions({
    bridge: () => undefined,
    nativeRequest: vi.fn() as never,
    cwd: '/tmp',
    external: { config: async () => createDefaultHomeConfig(), env: {} },
  })
  vi.spyOn(native, 'modelOperation').mockImplementation(async (_operation, input) => {
    const runtime = (input as { runtime?: string }).runtime
    const id = runtime === 'dsh' ? 'dsh-service' : 'codex-service'
    return { status: 'ok', providers: [{ providerId: id, models: [{ id: `${id}-model` }] }] }
  })
  vi.spyOn(native, 'creationSelection').mockImplementation(async runtime => {
    const id = runtime === 'dsh' ? 'dsh-service' : 'codex-service'
    return { runtime: runtime ?? 'codex', providerId: id, model: `${id}-model` }
  })
  ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
  f.consumer.setNativeExtras(() => native)
  try {
    await f.consumer.taskSettings.call('task-config-set', {
      config: {
        defaults: { runtime: 'codex', providerId: 'codex-service', model: 'codex-service-model' },
        scopes: [{ id: 'alice', userIds: ['alice'], settings: { runtime: 'dsh' } }],
      },
      expectedRevision: 0,
    })
    const event = message('scope').source.event
    expect(await f.consumer.taskSettings.defaults(event)).toMatchObject({
      runtime: 'dsh',
      providerId: 'dsh-service',
      model: 'dsh-service-model',
    })
  } finally {
    await native.close()
  }
})

it.each([
  { decision: 'accept', selected: 'allow-once' },
  { decision: 'decline', selected: 'deny-once' },
])('routes a native one-time approval through the Channel card: $decision', async ({ decision, selected }) => {
  const f = await fixture(undefined, false)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'service',
      kind: 'model-service' as const,
      displayName: 'Service',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as const],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'PRIVATE_TEST_KEY', enabled: true }],
  }
  let card: { elements: { actions?: { value: { channelApproval: string } }[] }[] } | undefined
  f.access.sendCard = vi.fn(async (_event, value) => {
    card = value as typeof card
    return 'approval-card'
  })
  f.access.updateCard = vi.fn(async () => {})
  const answered = vi.fn()
  const workerStart = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input =>
    ({
      create: async () => 'native-session',
      resume: async () => {},
      close: async () => {},
      transport: {
        closed: new Promise<void>(() => {}),
        notify: async () => {},
        request: async () => {
          input.handlers.update({
            sessionId: 'native-session',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tool',
              title: 'Run command',
              rawInput: { command: 'printf hello', apiKey: 'synthetic-secret' },
            },
          })
          const result = await input.handlers.permission!({
            sessionId: 'native-session',
            toolCall: { toolCallId: 'tool' },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'deny-once', name: 'Deny', kind: 'reject_once' },
            ],
          }, new AbortController().signal)
          answered(result)
          input.handlers.update({
            sessionId: 'native-session',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool',
              status: 'completed',
            },
          })
          input.handlers.update({
            sessionId: 'native-session',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'done' },
            },
          })
          return { stopReason: 'end_turn' }
        },
      },
    }) as unknown as ChannelAcpWorker
  )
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
  try {
    await f.consumer.policySet({
      enabled: true,
      autoCreate: true,
      autoReply: true,
      rules: [{ id: 'commands', action: 'command', effect: 'allow', userIds: ['alice'] }],
    }, 0)
    await f.consumer.taskSettings.call('task-config-set', {
      config: {
        externalRuntimePermissions: 'runtime-managed',
        defaults: { runtime: 'dsh', providerId: 'service', model: 'model', projectId: 'project' },
      },
      expectedRevision: 0,
    })
    await f.consumer.receive('incoming-permission', message('message-permission', 'hello'))
    await vi.waitFor(() => expect(card).toBeDefined(), { timeout: 5000 })
    expect(JSON.stringify(card)).not.toContain('本次会话均允许')
    expect(JSON.stringify(card)).toContain('printf hello')
    expect(JSON.stringify(card)).not.toContain('synthetic-secret')
    const token = card!.elements.find(row => row.actions)?.actions?.[0]?.value.channelApproval!
    await f.consumer.cardAction(account, {
      messageId: 'approval-card',
      chatId: channel().conversationId,
      operator: { openId: 'alice' },
      action: { tag: 'button', value: { channelApproval: token, decision } },
    })
    await vi.waitFor(() =>
      expect(answered).toHaveBeenCalledWith({ outcome: { outcome: 'selected', optionId: selected } })
    )
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(f.consumer.status().jobs).toEqual(
        expect.arrayContaining([expect.objectContaining({ state: 'completed' })]),
      )
    }, { timeout: 5000 })
  } finally {
    await native.close()
    workerStart.mockRestore()
  }
})

it.each(['consent', 'project'] as const)('rechecks %s after the ACP process starts', async revoked => {
  const f = await fixture(undefined, false)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'service',
      kind: 'model-service' as const,
      displayName: 'Service',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as const],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'synthetic-key', enabled: true }],
  }
  let release!: (session: string) => void
  const creating = new Promise<string>(resolve => {
    release = resolve
  })
  const create = vi.fn(() => creating), prompt = vi.fn(), close = vi.fn(async () => {})
  const worker = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () =>
    ({
      create,
      close,
      transport: { request: prompt, notify: async () => {}, closed: new Promise<void>(() => {}) },
    }) as unknown as ChannelAcpWorker
  )
  let projectAvailable = true
  const native = new ChannelNativeSessions({
    bridge: () => undefined,
    nativeRequest: vi.fn() as never,
    cwd: '/tmp',
    execution: { defaults: async () => ({ settings: { execution: 'workspace-write' } }) } as never,
    configuration: {
      validateProject: async () => {},
      prepareProject: async () => {
        if (!projectAvailable) throw new Error('PROJECT_UNAVAILABLE')
        return { cwd: '/tmp' }
      },
    } as never,
    external: { config: async () => config, env: {} },
  })
  ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
  f.consumer.setNativeExtras(() => native)
  const defaults = { runtime: 'dsh', providerId: 'service', model: 'model', projectId: 'project' }
  try {
    await f.consumer.policySet({ enabled: true, autoCreate: true }, 0)
    await f.consumer.taskSettings.call('task-config-set', {
      config: { externalRuntimePermissions: 'runtime-managed', defaults },
      expectedRevision: 0,
    })
    await f.consumer.receive('revoked-during-start', message('revoked-during-start'))
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    if (revoked === 'consent') {
      await f.consumer.taskSettings.call('task-config-set', { config: { defaults }, expectedRevision: 1 })
    } else projectAvailable = false
    release('native-session')
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(f.consumer.status().jobs).toEqual(expect.arrayContaining([
        expect.objectContaining({ state: 'reconciliation-required', code: 'EXTERNAL_EFFECT_UNCERTAIN' }),
      ]))
    })
    expect(prompt).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  } finally {
    release?.('native-session')
    await native.close()
    worker.mockRestore()
  }
})
