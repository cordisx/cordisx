import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'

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
