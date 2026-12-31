import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'
import { LocalAcpProvider } from '../packages/cli/src/providers/local-acp-provider.js'

it('routes platform-owned ACP sessions independently of Channel sessions with the same ID format', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-acp-routing-'))
  const localRef = { providerId: 'agy-local', remoteSessionId: 'cx-acp-00000000-0000-0000-0000-000000000001' }
  const channelRef = { providerId: 'agy-local', remoteSessionId: 'cx-acp-00000000-0000-0000-0000-000000000002' }
  const summary = (ref: typeof localRef) => ({
    contract: 'cordisx.platform-session/v1' as const,
    schemaVersion: 1 as const,
    ref,
    hostId: 'agy-local',
    model: { providerId: ref.providerId, modelId: 'gemini' },
    cwd: directory,
    state: 'active' as const,
  })
  const localRead = vi.fn(async () => ({ ok: true as const, value: { ...summary(localRef), turns: [] } }))
  const localSubmit = vi.fn(async () => ({ ok: true as const, value: { turnId: 'local-turn' } }))
  const local = {
    providerId: 'agy-local',
    generation: 'local-generation',
    listModels: async () => ({
      ok: true as const,
      value: [{
        contract: 'cordisx.platform-model/v1' as const,
        schemaVersion: 1 as const,
        ref: { providerId: 'agy-local', modelId: 'gemini' },
        hostId: 'agy-local',
        label: 'Gemini',
      }],
    }),
    listSessions: async () => ({ ok: true as const, value: { sessions: [summary(localRef)] } }),
    readSession: localRead,
    createSession: async () => ({ ok: true as const, value: summary(localRef) }),
    submitTurn: localSubmit,
    close: async () => {},
  }
  const opened = vi.spyOn(LocalAcpProvider, 'open').mockResolvedValue(local as never)
  const channelSubmit = vi.fn(async () => ({ ok: true as const, value: { turnId: 'channel-turn' } }))
  const owner = {
    externalTaskSummaries: () => [summary(channelRef)],
    externalTaskRead: async () => ({ ...summary(channelRef), turns: [] }),
    externalTaskSubmit: channelSubmit,
  }
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'codex', models: [{ id: 'gpt', label: 'GPT' }] }] }),
      nativeRequest: vi.fn(async () => ({ data: [], nextCursor: null })) as never,
    },
    stateDirectory: directory,
    generation: 'owner',
    localRuntime: {
      kind: 'local-acp',
      id: 'agy-local',
      displayName: 'AGY',
      enabled: true,
      stateDirectory: directory,
    },
    externalTasks: () => owner,
  })
  const fence = { source: 'web' as const, isCurrent: () => true }
  try {
    expect(await platform.listModels({})).toMatchObject({
      ok: true,
      value: { providerIds: ['codex'] },
    })
    expect(await platform.listRuntimeTargets!()).toMatchObject({
      ok: true,
      value: {
        targets: expect.arrayContaining([
          expect.objectContaining({ runtimeId: 'codex', serviceId: 'codex' }),
          expect.objectContaining({ runtimeId: 'agy', serviceId: 'native:agy' }),
        ]),
      },
    })
    expect(await platform.listTasks({})).toMatchObject({
      ok: true,
      value: {
        sessions: expect.arrayContaining([
          expect.objectContaining({ ref: localRef }),
          expect.objectContaining({ ref: channelRef }),
        ]),
      },
    })
    expect(await platform.readTask({ session: localRef })).toMatchObject({ ok: true, value: { ref: localRef } })
    expect(await platform.submitTurn({ session: localRef, message: 'local' }, fence)).toMatchObject({
      ok: true,
      value: { turnId: 'local-turn' },
    })
    expect(await platform.submitTurn({ session: channelRef, message: 'channel' }, fence)).toMatchObject({
      ok: true,
      value: { turnId: 'channel-turn' },
    })
    expect(
      await platform.withExactProviderGeneration!(
        'agy-local',
        async adapter => await adapter.submitTurn({ session: localRef, message: 'exact' }, fence),
      ),
    ).toMatchObject({ ok: true, value: { turnId: 'local-turn' } })
    expect(localRead).toHaveBeenCalledTimes(1)
    expect(localSubmit).toHaveBeenCalledTimes(2)
    expect(channelSubmit).toHaveBeenCalledTimes(1)
  } finally {
    await platform.close()
    opened.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not hide Codex models when optional AGY discovery fails', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-acp-unavailable-'))
  const opened = vi.spyOn(LocalAcpProvider, 'open').mockResolvedValue({
    providerId: 'agy-local',
    generation: 'local-generation',
    listModels: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'unavailable' } }),
    close: async () => {},
  } as never)
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'codex', models: [{ id: 'gpt', label: 'GPT' }] }] }),
      nativeRequest: vi.fn() as never,
    },
    stateDirectory: directory,
    generation: 'owner',
    localRuntime: {
      kind: 'local-acp',
      id: 'agy-local',
      displayName: 'AGY',
      enabled: true,
      stateDirectory: directory,
    },
  })
  try {
    expect(await platform.listModels({})).toMatchObject({
      ok: true,
      value: { providerIds: ['codex'], models: [{ ref: { providerId: 'codex', modelId: 'gpt' } }] },
    })
    expect(await platform.listModels({ providerIds: ['agy-local'] })).toMatchObject({ ok: false })
    expect(await platform.listRuntimeTargets!()).toMatchObject({
      ok: true,
      value: { targets: [expect.objectContaining({ runtimeId: 'codex' })] },
    })
  } finally {
    await platform.close()
    opened.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps Codex available if the optional AGY owner cannot start', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-acp-open-failed-'))
  const opened = vi.spyOn(LocalAcpProvider, 'open').mockRejectedValue(new Error('runtime unavailable'))
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'codex', models: [{ id: 'gpt', label: 'GPT' }] }] }),
      nativeRequest: vi.fn(async () => ({ data: [], nextCursor: null })) as never,
    },
    stateDirectory: directory,
    generation: 'owner',
    localRuntime: {
      kind: 'local-acp',
      id: 'agy-local',
      displayName: 'AGY',
      enabled: true,
      stateDirectory: directory,
    },
  })
  try {
    expect(await platform.listModels({})).toMatchObject({ ok: true, value: { providerIds: ['codex'] } })
    expect(await platform.listTasks({})).toMatchObject({ ok: true, value: { sessions: [] } })
  } finally {
    await platform.close()
    opened.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps an existing Channel task readable when the Codex backend is unavailable', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-acp-offline-'))
  const ref = { providerId: 'agy-local', remoteSessionId: 'cx-acp-00000000-0000-0000-0000-000000000003' }
  const summary = {
    contract: 'cordisx.platform-session/v1' as const,
    schemaVersion: 1 as const,
    ref,
    hostId: 'channel-agy',
    model: { providerId: 'agy-local', modelId: 'gemini' },
    cwd: directory,
    state: 'active' as const,
  }
  const owner = {
    externalTaskSummaries: () => [summary],
    externalTaskRead: async () => ({ ...summary, turns: [] }),
  }
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => {
        throw new Error('offline')
      },
      nativeRequest: vi.fn() as never,
    },
    stateDirectory: directory,
    generation: 'owner',
    localRuntime: {
      kind: 'local-acp',
      id: 'agy-local',
      displayName: 'AGY',
      enabled: true,
      stateDirectory: directory,
    },
    externalTasks: () => owner,
  })
  try {
    expect(await platform.readTask({ session: ref })).toMatchObject({ ok: true, value: { ref } })
    expect(
      await platform.withExactProviderGeneration!(
        'agy-local',
        async adapter => await adapter.readTask({ session: ref }),
      ),
    ).toMatchObject({ ok: true, value: { ref } })
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('routes task operations through the Channel-owned backend without starting another runtime', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-platform-'))
  const nativeRequest = vi.fn(async (method: string, params: Readonly<Record<string, unknown>>) => {
    if (method === 'thread/list') return { data: [], nextCursor: null }
    if (method === 'thread/start') {
      return {
        thread: { id: 'session-1', cwd: params.cwd, modelProvider: params.modelProvider },
      }
    }
    if (method === 'thread/read') {
      return { thread: { id: params.threadId, cwd: directory, modelProvider: 'provider-b', turns: [] } }
    }
    if (method === 'thread/archive') return {}
    if (method === 'turn/start') return { turn: { id: 'turn-1' } }
    throw new Error('unexpected request')
  })
  const backend = {
    models: vi.fn(async () => ({
      providers: [
        { providerId: 'provider-a', models: [{ id: 'model-a', label: 'Model A' }], defaultModelId: 'model-a' },
        { providerId: 'provider-b', models: [{ id: 'model-b', label: 'Model B' }] },
      ],
    })),
    nativeRequest: nativeRequest as never,
  }
  const platform = createServiceCodexPlatform({ backend, stateDirectory: directory, generation: 'owner-1' })
  try {
    expect(await platform.listModels({ providerIds: ['provider-b'] })).toMatchObject({
      ok: true,
      value: { models: [{ ref: { providerId: 'provider-b', modelId: 'model-b' } }] },
    })
    expect(platform.status().supportedCapabilities).toContain('tasks.create')
    expect(platform.status().supportedCapabilities).toContain('tasks.control')
    const created = await platform.createTask({
      model: { providerId: 'provider-b', modelId: 'model-b' },
      cwd: directory,
    })
    expect(created).toMatchObject({
      ok: true,
      value: { ref: { providerId: 'provider-b', remoteSessionId: 'session-1' } },
    })
    if (!created.ok) throw new Error('fixture task was not created')
    expect(await platform.controlTask({ session: created.value.ref, action: 'archive' })).toMatchObject({
      ok: true,
      value: { action: 'archive', session: { ref: created.value.ref, state: 'archived' } },
    })
    expect(nativeRequest).toHaveBeenCalledWith('thread/archive', { threadId: 'session-1' })
    expect(await platform.submitTurn({ session: created.value.ref, message: 'hello' })).toMatchObject({
      ok: true,
      value: { turnId: 'turn-1' },
    })
    expect(nativeRequest).toHaveBeenCalledWith(
      'thread/start',
      expect.objectContaining({
        model: 'model-b',
        modelProvider: 'provider-b',
        cwd: directory,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
      }),
    )
    expect(nativeRequest).toHaveBeenCalledWith('turn/start', expect.objectContaining({ threadId: 'session-1' }))
    expect(await platform.listTasks({ providerIds: ['provider-a'], limit: 10 })).toMatchObject({ ok: true })
    expect(nativeRequest).toHaveBeenCalledWith(
      'thread/list',
      expect.objectContaining({ modelProviders: ['provider-a'] }),
    )
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('respects an explicit service approval setting for newly created tasks', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-approval-policy-'))
  const nativeRequest = vi.fn(async (_method: string, params: Readonly<Record<string, unknown>>) => ({
    thread: { id: 'task', cwd: params.cwd, modelProvider: params.modelProvider },
  }))
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'provider', models: [{ id: 'model', label: 'Model' }] }] }),
      nativeRequest: nativeRequest as never,
    },
    stateDirectory: directory,
    generation: 'owner',
    taskApproval: async () => 'never',
  })
  try {
    expect((await platform.createTask({ model: { providerId: 'provider', modelId: 'model' }, cwd: directory })).ok)
      .toBe(true)
    expect(nativeRequest).toHaveBeenCalledWith(
      'thread/start',
      expect.objectContaining({
        sandbox: 'read-only',
        approvalPolicy: 'never',
      }),
    )
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not create a task after its authorization is revoked during preparation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-task-revoked-'))
  let release!: () => void
  let entered!: () => void
  const preparing = new Promise<void>(resolve => entered = resolve)
  const resumed = new Promise<void>(resolve => release = resolve)
  let current = true
  const nativeRequest = vi.fn()
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'provider', models: [{ id: 'model', label: 'Model' }] }] }),
      nativeRequest: nativeRequest as never,
    },
    stateDirectory: directory,
    generation: 'owner',
    taskApproval: async () => {
      entered()
      await resumed
      return 'on-request'
    },
  })
  try {
    const pending = platform.withExactProviderGeneration!('provider', async adapter =>
      await adapter.createTask(
        { model: { providerId: 'provider', modelId: 'model' }, cwd: directory },
        { isCurrent: () => current, source: 'web' },
      ))
    await preparing
    current = false
    release()
    expect(await pending).toMatchObject({ ok: false })
    expect(nativeRequest).not.toHaveBeenCalled()
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it.each(
  [
    ['task', 'direct'],
    ['task', 'exact'],
    ['turn', 'direct'],
    ['turn', 'exact'],
  ] as const,
)('rechecks a %s control authorization before dispatch through %s routing', async (kind, routing) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-control-revoked-'))
  let release!: () => void
  let entered!: () => void
  const preparing = new Promise<void>(resolve => entered = resolve)
  const resumed = new Promise<void>(resolve => release = resolve)
  let blocked = true
  let current = true
  const nativeRequest = vi.fn(async (method: string, params: Readonly<Record<string, unknown>>) => {
    if (method === 'thread/read') {
      if (blocked) {
        entered()
        await resumed
      }
      return {
        thread: {
          id: params.threadId,
          cwd: directory,
          modelProvider: 'provider',
          model: 'model',
          turns: [{ id: 'turn', status: 'inProgress', items: [] }],
        },
      }
    }
    if (method === 'thread/archive' || method === 'turn/interrupt') return {}
    throw new Error('unexpected request')
  })
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'provider', models: [{ id: 'model', label: 'Model' }] }] }),
      nativeRequest: nativeRequest as never,
    },
    stateDirectory: directory,
    generation: 'owner',
  })
  const session = { providerId: 'provider', remoteSessionId: 'task' }
  const fence = { isCurrent: () => current, source: 'web' as const }
  const control = async () => {
    const call = async (adapter: Pick<typeof platform, 'controlTask' | 'controlTurn'>) =>
      kind === 'task'
        ? await adapter.controlTask({ session, action: 'archive' }, fence)
        : await adapter.controlTurn({ session, action: 'interrupt' }, fence)
    return routing === 'direct'
      ? await call(platform)
      : await platform.withExactProviderGeneration!('provider', async adapter => await call(adapter))
  }
  try {
    const pending = control()
    await preparing
    current = false
    blocked = false
    release()
    expect(await pending).toMatchObject({ ok: false })
    expect(nativeRequest.mock.calls.map(([method]) => method)).toEqual(['thread/read'])
    current = true
    expect(await control()).toMatchObject({ ok: true })
    expect(nativeRequest.mock.calls.map(([method]) => method)).toContain(
      kind === 'task' ? 'thread/archive' : 'turn/interrupt',
    )
  } finally {
    release()
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('fences an old task lease when its shared backend is replaced', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-generation-'))
  let instance: string | undefined = 'first'
  const nativeRequest = vi.fn(async () => ({ turn: { id: 'turn' } }))
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'provider', models: [{ id: 'model', label: 'Model' }] }] }),
      nativeRequest: nativeRequest as never,
      instance: () => instance,
    },
    stateDirectory: directory,
    generation: 'owner',
  })
  const session = { providerId: 'provider', remoteSessionId: 'task' }
  try {
    const stale = await platform.withExactProviderGeneration!('provider', async adapter => {
      instance = 'replacement'
      return await adapter.submitTurn({ session, message: 'must not be replayed' })
    })
    expect(stale).toMatchObject({ ok: false })
    expect(nativeRequest).not.toHaveBeenCalled()
    expect(
      await platform.withExactProviderGeneration!(
        'provider',
        adapter => adapter.submitTurn({ session, message: 'new request' }),
      ),
    ).toMatchObject({ ok: true, value: { turnId: 'turn' } })
    expect(nativeRequest).toHaveBeenCalledTimes(1)
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not retry a task write whose backend disconnected after dispatch', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-uncertain-'))
  let instance: string | undefined = 'first'
  let finish!: (result: unknown) => void
  const dispatched = vi.fn(() => new Promise(resolve => finish = resolve))
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'provider', models: [{ id: 'model', label: 'Model' }] }] }),
      nativeRequest: dispatched as never,
      instance: () => instance,
    },
    stateDirectory: directory,
    generation: 'owner',
  })
  try {
    const pending = platform.withExactProviderGeneration!('provider', adapter =>
      adapter.submitTurn({
        session: { providerId: 'provider', remoteSessionId: 'task' },
        message: 'one message',
      }))
    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce())
    instance = undefined
    finish({ turn: { id: 'turn' } })
    expect(await pending).toMatchObject({ ok: false, error: { code: 'adapter-failure' } })
    const result = await pending
    expect(!result.ok && result.error.retryable).not.toBe(true)
    expect(dispatched).toHaveBeenCalledOnce()
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('classifies deterministic pre-dispatch RPC errors instead of masking them as SERVICE_RUNTIME_RESULT_UNKNOWN', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-predispatch-'))
  let mode: 'not-found' | 'locked' | 'transport-drop' = 'not-found'
  const nativeRequest = vi.fn(async (method: string) => {
    if (method === 'turn/start' && mode === 'not-found') {
      throw new JsonLineRpcError('turn/start failed: thread not found: task-1', -32600)
    }
    if (method === 'thread/resume' && mode === 'not-found') {
      throw new JsonLineRpcError('thread/resume failed: thread not found: task-1', -32600)
    }
    if (method === 'thread/resume' && mode === 'locked') {
      throw new JsonLineRpcError(
        'thread/resume failed: failed to acquire thread-writer-lock: held by another process',
        -32600,
      )
    }
    if (method === 'turn/start' && mode === 'transport-drop') {
      throw new JsonLineRpcError('RPC input ended')
    }
    throw new Error(`unexpected ${method}`)
  })
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'aiden', models: [{ id: 'gpt', label: 'GPT' }] }] }),
      nativeRequest: nativeRequest as never,
    },
    stateDirectory: directory,
    generation: 'owner',
  })
  const session = { providerId: 'aiden', remoteSessionId: 'task-1' }
  try {
    const notFound = await platform.submitTurn({ session, message: 'hello' })
    expect(notFound).toMatchObject({
      ok: false,
      error: { code: 'task-not-found' },
    })

    mode = 'locked'
    const locked = await platform.controlTask({ session, action: 'continue' })
    expect(locked).toMatchObject({
      ok: false,
      error: {
        code: 'adapter-unavailable',
        retryable: true,
        message: expect.stringContaining('Codex Desktop'),
      },
    })

    mode = 'transport-drop'
    const uncertain = await platform.submitTurn({ session, message: 'hello' })
    expect(uncertain).toMatchObject({
      ok: false,
      error: {
        code: 'adapter-failure',
        message: 'The service could not confirm whether the task operation completed.',
      },
    })
    expect(!uncertain.ok && uncertain.error.retryable).not.toBe(true)
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})
