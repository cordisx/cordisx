import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { installIndependentHostBindings } from '../packages/cli/src/independent-manager/host-bindings.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'

type TestWindow = Window & Record<string, any>
const token = 'b'.repeat(64)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('independent host bindings: read-only platform-tasks 503 retry', () => {
  it.each(['list', 'models', 'read', 'runtime-targets'] as const)(
    'retries transient 503 RENDERER_BINDING_UNAVAILABLE for read-only platform-tasks %s',
    async operation => {
      const receive = vi.fn()
      const lost = vi.fn()
      const fetch = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'RENDERER_BINDING_UNAVAILABLE' }), { status: 503 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ requestId: `pt-${operation}`, ok: true, value: { ok: true } })),
        )
      const target = { fetch, __cordisxPlatformTasksReceiveV1: receive } as unknown as TestWindow
      const dispose = installIndependentHostBindings({
        window: target,
        sessionToken: token,
        channels: ['platform-tasks'],
        rendererAdmission: Promise.resolve(true),
        onSessionLost: lost,
      })
      try {
        target.__cordisxPlatformTasksRequestV1(JSON.stringify({ requestId: `pt-${operation}`, operation }))
        await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(JSON.parse(receive.mock.calls[0]![0])).toMatchObject({ requestId: `pt-${operation}`, ok: true })
        expect(lost).not.toHaveBeenCalled()
      } finally {
        dispose()
      }
    },
  )

  it.each(['create', 'submit', 'control-task', 'control-turn'] as const)(
    'never retries 503 RENDERER_BINDING_UNAVAILABLE for mutating platform-tasks %s',
    async operation => {
      const receive = vi.fn()
      const lost = vi.fn()
      const fetch = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'RENDERER_BINDING_UNAVAILABLE' }), { status: 503 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ requestId: `pt-${operation}`, ok: true, value: { ok: true } })),
        )
      const target = { fetch, __cordisxPlatformTasksReceiveV1: receive } as unknown as TestWindow
      const dispose = installIndependentHostBindings({
        window: target,
        sessionToken: token,
        channels: ['platform-tasks'],
        rendererAdmission: Promise.resolve(true),
        onSessionLost: lost,
      })
      try {
        target.__cordisxPlatformTasksRequestV1(JSON.stringify({ requestId: `pt-${operation}`, operation }))
        await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(JSON.parse(receive.mock.calls[0]![0])).toMatchObject({
          requestId: `pt-${operation}`,
          ok: false,
          code: 'INDEPENDENT_HOST_RESULT_UNKNOWN',
        })
        expect(lost).toHaveBeenCalledOnce()
      } finally {
        dispose()
      }
    },
  )
})

describe('service-codex-platform: coalesced catalog() in listModels', () => {
  it('coalesces redundant catalog() fan-out across multiple providers in listModels()', async () => {
    const directory = await makeTempDir('cx-coalesce-models-')
    let version = 1
    const models = vi.fn(async (_op: string, opts: { readonly includeSpeed?: boolean }) => ({
      providers: [
        { providerId: 'aiden', models: [{ id: `aiden-v${version}`, label: `Aiden v${version}` }] },
        { providerId: 'provider-b', models: [{ id: `b-v${version}`, label: `B v${version}` }] },
        { providerId: 'provider-c', models: [{ id: `c-v${version}`, label: `C v${version}` }] },
        { providerId: 'provider-d', models: [{ id: `d-v${version}`, label: `D v${version}` }] },
        ...(opts.includeSpeed
          ? [{
            providerId: 'openai',
            models: [{ id: `gpt-v${version}`, label: `GPT v${version}`, supportsFastMode: true }],
          }]
          : [{ providerId: 'openai', models: [{ id: `gpt-v${version}`, label: `GPT v${version}` }] }]),
      ],
    }))
    const platform = createServiceCodexPlatform({
      backend: {
        models,
        nativeRequest: vi.fn(async () => ({ data: [], nextCursor: null })) as never,
      },
      stateDirectory: directory,
      generation: 'owner',
    })
    try {
      const first = await platform.listModels({})
      expect(first.ok).toBe(true)
      if (first.ok) {
        expect(first.value.providerIds).toHaveLength(5)
        expect(first.value.models.map(m => m.ref.modelId)).toEqual([
          'aiden-v1',
          'gpt-v1',
          'b-v1',
          'c-v1',
          'd-v1',
        ])
      }
      // Without coalescing this would invoke backend.models 6+ times (ensure + 5 providers).
      // With coalescing: 1 call for includeSpeed=false (shared by ensure + 4 providers) + 1 call for openai includeSpeed=true.
      expect(models).toHaveBeenCalledTimes(2)
      expect(models).toHaveBeenNthCalledWith(1, 'list', {})
      expect(models).toHaveBeenNthCalledWith(2, 'list', { includeSpeed: true })

      // Subsequent listModels() calls must still observe fresh backend updates (no stale cross-call cache).
      version = 2
      models.mockClear()
      const second = await platform.listModels({ providerIds: ['aiden', 'provider-b', 'provider-c', 'provider-d'] })
      expect(second.ok).toBe(true)
      if (second.ok) {
        expect(second.value.models.map(m => m.ref.modelId)).toEqual(['aiden-v2', 'b-v2', 'c-v2', 'd-v2'])
      }
      expect(models).toHaveBeenCalledTimes(1)
    } finally {
      await platform.close()
    }
  })
})

describe('service-local-history-router: large-transcript supportedControlActions preservation', () => {
  it('preserves live supportedControlActions when reading a >512 KB local Codex rollout whose provider is live in fleet', async () => {
    const root = await makeTempDir('cx-large-rollout-actions-')
    const codexHome = path.join(root, '.codex')
    const cacheDir = path.join(root, 'cache')
    const sessionId = '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4'
    const rolloutPath = path.join(
      codexHome,
      `sessions/2026/12/03/rollout-2026-12-03T16-13-49-${sessionId}.jsonl`,
    )
    await mkdir(path.dirname(rolloutPath), { recursive: true })
    const filler = 'Z'.repeat(600 * 1024)
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: '2026-12-03T08:13:49.000Z',
          type: 'session_meta',
          payload: {
            id: sessionId,
            cwd: root,
            model_provider: 'aiden',
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'turn-1' },
        }),
        JSON.stringify({
          type: 'world_state',
          payload: { blob: filler },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id: 'turn-1',
            item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'hello large session' }] },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' },
        }),
      ].join('\n') + '\n',
    )

    const localHistory = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      cacheDir,
      agyHome: path.join(root, '.agy-missing'),
      claudeHome: path.join(root, '.claude-missing'),
      aidenHome: path.join(root, '.aiden-missing'),
    })
    const liveActions = ['fork', 'archive', 'restore', 'rename-v1', 'delete'] as const
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'aiden', models: [{ id: 'gpt-6.1-terra', label: 'GPT 6.1 Terra' }] }],
        }),
        nativeRequest: vi.fn(async () => ({ data: [], nextCursor: null })) as never,
        sessionActions: liveActions,
      },
      stateDirectory: root,
      generation: 'owner',
      localHistory,
    })

    try {
      // Warm fleet so `aiden` is live & ready in ProviderFleet.
      expect((await platform.listModels({})).ok).toBe(true)

      const read = await platform.readTask({
        session: { providerId: 'aiden', remoteSessionId: sessionId },
      })
      expect(read.ok).toBe(true)
      if (read.ok) {
        expect(read.value.historySource).toBe('raw-transcript')
        expect(read.value.supportedControlActions).toEqual([...liveActions])
      }

      // Also verify exact-provider readTask preserves supportedControlActions on large rollout.
      const exactRead = await platform.withExactProviderGeneration!(
        'aiden',
        async adapter => await adapter.readTask({ session: { providerId: 'aiden', remoteSessionId: sessionId } }),
      )
      expect(exactRead.ok).toBe(true)
      if (exactRead.ok) {
        expect(exactRead.value.historySource).toBe('raw-transcript')
        expect(exactRead.value.supportedControlActions).toEqual([...liveActions])
      }
    } finally {
      await platform.close()
      localHistory.close()
    }
  })

  it('does NOT advertise supportedControlActions when reading a large local rollout whose provider is offline', async () => {
    const root = await makeTempDir('cx-large-rollout-offline-')
    const codexHome = path.join(root, '.codex')
    const cacheDir = path.join(root, 'cache')
    const sessionId = '01a23af7-859e-74b0-a5f1-48f2a0ffb9a5'
    const rolloutPath = path.join(
      codexHome,
      `sessions/2026/12/03/rollout-2026-12-03T16-13-49-${sessionId}.jsonl`,
    )
    await mkdir(path.dirname(rolloutPath), { recursive: true })
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: '2026-12-03T08:13:49.000Z',
          type: 'session_meta',
          payload: { id: sessionId, cwd: root, model_provider: 'offline-provider' },
        }),
        JSON.stringify({ type: 'world_state', payload: { blob: 'Z'.repeat(600 * 1024) } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'turn-1' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'offline' },
        }),
      ].join('\n') + '\n',
    )

    const localHistory = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      cacheDir,
      agyHome: path.join(root, '.agy-missing'),
      claudeHome: path.join(root, '.claude-missing'),
      aidenHome: path.join(root, '.aiden-missing'),
    })
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'aiden', models: [{ id: 'gpt-6.1-terra', label: 'GPT 6.1 Terra' }] }],
        }),
        nativeRequest: vi.fn(async () => ({ data: [], nextCursor: null })) as never,
        sessionActions: ['fork', 'archive', 'restore', 'rename-v1', 'delete'],
      },
      stateDirectory: root,
      generation: 'owner',
      localHistory,
    })

    try {
      expect((await platform.listModels({})).ok).toBe(true)
      const read = await platform.readTask({
        session: { providerId: 'offline-provider', remoteSessionId: sessionId },
      })
      expect(read.ok).toBe(true)
      if (read.ok) {
        expect(read.value.historySource).toBe('raw-transcript')
        expect(read.value.supportedControlActions).toBeUndefined()
      }
    } finally {
      await platform.close()
      localHistory.close()
    }
  })

  it('enriches local Codex list summaries with liveControlActions without overwriting existing actions or offline providers', async () => {
    const root = await makeTempDir('cx-list-control-actions-')
    const codexHome = path.join(root, '.codex')
    const cacheDir = path.join(root, 'cache')
    const liveSessionId = '01a23af7-859e-74b0-a5f1-48f2a0ffb9b1'
    const offlineSessionId = '01a23af7-859e-74b0-a5f1-48f2a0ffb9b2'
    const sessionsDir = path.join(codexHome, 'sessions/2026/12/03')
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(
      path.join(sessionsDir, `rollout-2026-12-03T16-13-49-${liveSessionId}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-12-03T08:13:49.000Z',
          type: 'session_meta',
          payload: { id: liveSessionId, cwd: root, model_provider: 'aiden' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'ok' },
        }),
      ].join('\n') + '\n',
    )
    await writeFile(
      path.join(sessionsDir, `rollout-2026-12-03T16-13-50-${offlineSessionId}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-12-03T08:13:50.000Z',
          type: 'session_meta',
          payload: { id: offlineSessionId, cwd: root, model_provider: 'offline-provider' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'ok' },
        }),
      ].join('\n') + '\n',
    )

    const localHistory = new LocalMultiRuntimeHistoryCatalog({
      codexHome,
      cacheDir,
      agyHome: path.join(root, '.agy-missing'),
      claudeHome: path.join(root, '.claude-missing'),
      aidenHome: path.join(root, '.aiden-missing'),
    })
    const liveActions = ['rename-v1', 'fork', 'archive', 'delete'] as const
    const platform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'aiden', models: [{ id: 'gpt-6.1-terra', label: 'GPT 6.1 Terra' }] }],
        }),
        nativeRequest: vi.fn(async () => ({ data: [], nextCursor: null })) as never,
        sessionActions: liveActions,
      },
      stateDirectory: root,
      generation: 'owner',
      localHistory,
    })

    try {
      expect((await platform.listModels({})).ok).toBe(true)
      const list = await platform.listTasks({ limit: 20 })
      expect(list.ok).toBe(true)
      if (list.ok) {
        const liveRow = list.value.sessions.find(s => s.ref.remoteSessionId === liveSessionId)
        const offlineRow = list.value.sessions.find(s => s.ref.remoteSessionId === offlineSessionId)
        expect(liveRow?.supportedControlActions).toEqual([...liveActions])
        expect(offlineRow?.supportedControlActions).toBeUndefined()
      }
    } finally {
      await platform.close()
      localHistory.close()
    }
  })

  it('listServicePlatformTasks preserves pre-existing supportedControlActions and skips when liveControlActions returns undefined', async () => {
    const { listServicePlatformTasks } = await import('../packages/cli/src/cli/service-local-history-router.js')
    const baseSummary = {
      contract: 'cordisx.platform-session/v1' as const,
      schemaVersion: 1 as const,
      hostId: 'local',
      runtimeId: 'codex',
      model: { providerId: 'openai', modelId: 'gpt-5-codex' },
      cwd: '/tmp',
      state: 'active' as const,
    }
    const existing = {
      ...baseSummary,
      ref: { providerId: 'openai', remoteSessionId: 's-existing' },
      supportedControlActions: ['archive'] as const,
    }
    const missing = { ...baseSummary, ref: { providerId: 'openai', remoteSessionId: 's-missing' } }
    const offline = { ...baseSummary, ref: { providerId: 'offline', remoteSessionId: 's-offline' } }

    const res = await listServicePlatformTasks({
      localHistory: undefined,
      query: {},
      externalSummaries: () => [],
      activeMeshProviderIds: () => [],
      warmFleetInBackground: () => {},
      liveControlActions: s => (s.ref.providerId === 'openai' ? ['rename-v1', 'fork', 'archive', 'delete'] : undefined),
      fallbackList: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: {},
          snapshotId: 'snap-1',
          sessions: [existing, missing, offline],
          totalCount: 3,
        },
      }),
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.sessions.find(s => s.ref.remoteSessionId === 's-existing')?.supportedControlActions).toEqual([
        'archive',
      ])
      expect(res.value.sessions.find(s => s.ref.remoteSessionId === 's-missing')?.supportedControlActions).toEqual([
        'rename-v1',
        'fork',
        'archive',
        'delete',
      ])
      expect(res.value.sessions.find(s => s.ref.remoteSessionId === 's-offline')?.supportedControlActions)
        .toBeUndefined()
    }
  })
})
