import { expect, it, vi } from 'vitest'
import { ServiceExternalTaskPages, type ServiceExternalTasks } from '../packages/cli/src/cli/service-external-tasks.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { channelExternalTaskRead } from '../packages/cli/src/launcher/channel-external-platform.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import type { CordisXSessionSummary, CordisXTasksListInput } from '../packages/cli/src/contracts.js'

const ref = { providerId: 'shared', remoteSessionId: 'cx-acp-00000000-0000-0000-0000-000000000001' }
const task = (providerId: string, remoteSessionId: string, cwd = '/allowed'): CordisXSessionSummary => ({
  contract: 'cordisx.platform-session/v1',
  schemaVersion: 1,
  ref: { providerId, remoteSessionId },
  hostId: 'test',
  model: { providerId, modelId: 'model' },
  cwd,
  state: 'active',
})

it('keeps Channel and client turns in dispatch order after a store round trip', () => {
  const ids = ['cx-turn-ffffffff', 'cx-turn-00000000', 'cx-turn-eeeeeeee']
  const state = {
    externalSessions: {
      [ref.remoteSessionId]: {
        id: ref.remoteSessionId,
        runtime: 'dsh',
        providerId: 'shared',
        model: 'model',
        cwd: '/allowed',
        state: 'ready',
      },
    },
    externalTurns: Object.fromEntries(ids.map((id, index) => [id, {
      id,
      sessionId: ref.remoteSessionId,
      operationId: ['channel-first', 'cx-platform:second', 'channel-third'][index],
      state: 'completed',
      text: `reply-${index}`,
    }])),
    jobs: {
      'channel-first': { turnId: ids[0], sessionId: ref.remoteSessionId, recordId: 'first' },
      'channel-third': { turnId: ids[2], sessionId: ref.remoteSessionId, recordId: 'third' },
    },
    inputs: {
      first: { accepted: true, sequence: 1, input: { content: [{ type: 'text', text: 'first' }] } },
      third: { accepted: true, sequence: 2, input: { content: [{ type: 'text', text: 'third' }] } },
    },
  }
  const restored = JSON.parse(JSON.stringify(state)) as Parameters<typeof channelExternalTaskRead>[0]
  expect(channelExternalTaskRead(restored, ref)?.turns.map(turn => turn.id)).toEqual(ids)
})

it('merges Channel tasks with the service task cursor and rejects cursor replay or owner replacement', async () => {
  const external = task(ref.providerId, ref.remoteSessionId)
  let owner = { externalTaskSummaries: () => [external], externalTaskRead: () => ({ ...external, turns: [] }) }
  const listBase = vi.fn(async (input: CordisXTasksListInput) => ({
    ok: true as const,
    value: {
      contract: 'cordisx.platform-session-page/v1' as const,
      schemaVersion: 1 as const,
      query: { providerIds: ['codex'], limit: input.limit },
      snapshotId: 'base',
      ...(!input.cursor ? { nextCursor: 'second' } : {}),
      sessions: [input.cursor ? task('codex', 'b') : task('codex', 'a')],
    },
  }))
  const pages = new ServiceExternalTaskPages({ owner: () => owner, baseProviders: async () => ['codex'], listBase })
  const first = await pages.list({ limit: 1 })
  expect(first.ok && first.value.sessions[0]?.ref).toEqual({ providerId: 'codex', remoteSessionId: 'a' })
  const cursor1 = first.ok ? first.value.nextCursor! : ''
  const second = await pages.list({ limit: 1, cursor: cursor1 })
  expect(second.ok && second.value.sessions[0]?.ref).toEqual({ providerId: 'codex', remoteSessionId: 'b' })
  const cursor2 = second.ok ? second.value.nextCursor! : ''
  const third = await pages.list({ limit: 1, cursor: cursor2 })
  expect(third.ok && third.value.sessions[0]?.ref).toEqual(ref)
  expect(third.ok && third.value.nextCursor).toBeUndefined()
  expect(await pages.list({ limit: 1, cursor: cursor1 })).toMatchObject({
    ok: false,
    error: { code: 'invalid-request' },
  })
  const pending = await pages.list({ limit: 1 })
  owner = { ...owner }
  expect(await pages.list({ limit: 1, cursor: pending.ok ? pending.value.nextCursor : '' })).toMatchObject({
    ok: false,
    error: { code: 'invalid-request' },
  })
  expect(listBase).toHaveBeenCalled()
})

it('keeps Channel tasks inside the requesting plugin scope', async () => {
  const allowed = task(ref.providerId, ref.remoteSessionId)
  const other = task('other', 'cx-acp-00000000-0000-0000-0000-000000000002', '/private')
  const owner = { externalTaskSummaries: () => [allowed, other], externalTaskRead: () => undefined }
  const pages = new ServiceExternalTaskPages({
    owner: () => owner,
    baseProviders: async () => [],
    listBase: vi.fn(),
  })
  const result = await executeServiceTaskRequest({
    request: parseServiceTaskRequest('list', {}),
    scope: { providers: ['shared'], cwdRoots: ['/allowed'] },
    platform: { listTasks: input => pages.list(input) } as never,
    current: () => true,
    markEffect: vi.fn(),
  })
  expect(result).toMatchObject({ ok: true, value: { sessions: [{ ref }] } })
  expect(JSON.stringify(result)).not.toContain('/private')
  expect(JSON.stringify(result)).not.toContain('other')
})

it('uses the Channel owner even when Codex has a provider with the same name', async () => {
  const external = task(ref.providerId, ref.remoteSessionId)
  let owner = {
    externalTaskSummaries: () => [external],
    externalTaskRead: (requested: typeof ref) =>
      requested.providerId === ref.providerId && requested.remoteSessionId === ref.remoteSessionId
        ? { ...external, turns: [] }
        : undefined,
  }
  const nativeRequest = vi.fn(async () => {
    throw new Error('must not reach Codex')
  })
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({ providers: [{ providerId: 'shared', models: [{ id: 'model', label: 'Model' }] }] }),
      nativeRequest,
    },
    stateDirectory: '/tmp/unused-external-platform',
    generation: 'owner',
    externalTasks: () => owner,
  })
  try {
    const read = await platform.withExactProviderGeneration!('shared', adapter => adapter.readTask({ session: ref }))
    expect(read).toMatchObject({ ok: true, value: { ref } })
    const retired = await platform.withExactProviderGeneration!('shared', adapter => {
      owner = { ...owner }
      return adapter.readTask({ session: ref })
    })
    expect(retired).toMatchObject({ ok: false, error: { code: 'adapter-unavailable' } })
    expect(nativeRequest).not.toHaveBeenCalled()
  } finally {
    await platform.close()
  }
})

it('routes an authorized client interruption to the exact Channel owner', async () => {
  const external = task(ref.providerId, ref.remoteSessionId)
  const control = vi.fn<NonNullable<ServiceExternalTasks['externalTaskControl']>>(async (_input, fence) => {
    expect(fence.source).toBe('web')
    expect(fence.isCurrent()).toBe(true)
    return { ok: true as const, value: { action: 'interrupt' as const, session: ref, turnId: 'turn' } }
  })
  let owner = {
    externalTaskSummaries: () => [external],
    externalTaskRead: () => ({ ...external, turns: [] }),
    externalTaskControl: control,
  }
  const platform = createServiceCodexPlatform({
    backend: { models: async () => ({ providers: [] }), nativeRequest: vi.fn() as never },
    stateDirectory: '/tmp/unused-external-platform',
    generation: 'owner',
    externalTasks: () => owner,
  })
  try {
    const request = parseServiceTaskRequest('control-turn', { action: 'interrupt', session: ref, turnId: 'turn' })
    const run = (current: () => boolean, scope: { sessions: (typeof ref)[] }) =>
      platform.withExactProviderGeneration!('shared', adapter =>
        executeServiceTaskRequest({
          request,
          scope,
          platform: { ...adapter, listTasks: value => platform.listTasks(value) },
          current,
          source: 'web',
          markEffect: vi.fn(),
        }))
    expect(await run(() => false, { sessions: [ref] })).toMatchObject({ ok: false })
    expect(await run(() => true, { sessions: [{ ...ref, remoteSessionId: 'different' }] })).toMatchObject({ ok: false })
    expect(control).not.toHaveBeenCalled()
    expect(await run(() => true, { sessions: [ref] })).toMatchObject({ ok: true, value: { action: 'interrupt' } })
    expect(control).toHaveBeenCalledOnce()
    const stale = await platform.withExactProviderGeneration!('shared', adapter => {
      owner = { ...owner }
      return adapter.controlTurn({ action: 'interrupt', session: ref }, { source: 'web', isCurrent: () => true })
    })
    expect(stale).toMatchObject({ ok: false })
    expect(control).toHaveBeenCalledOnce()
  } finally {
    await platform.close()
  }
})

it('keeps existing external tasks accessible when the Codex catalog is unavailable', async () => {
  const external = task(ref.providerId, ref.remoteSessionId)
  const submit = vi.fn<NonNullable<ServiceExternalTasks['externalTaskSubmit']>>(async (request, fence) => {
    expect(fence.source).toBe('web')
    expect(fence.isCurrent()).toBe(true)
    return { ok: true, value: { session: request.session, turnId: 'turn' } }
  })
  const owner = {
    externalTaskSummaries: () => [external],
    externalTaskRead: () => ({ ...external, turns: [] }),
    externalTaskSubmit: submit,
  }
  const nativeRequest = vi.fn()
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => {
        throw new Error('offline')
      },
      nativeRequest: nativeRequest as never,
    },
    stateDirectory: '/tmp/unused-external-platform',
    generation: 'owner',
    externalTasks: () => owner,
  })
  try {
    expect(platform.status()).toMatchObject({
      mode: 'read-write',
      supportedCapabilities: ['tasks.content.read', 'turns.submit'],
    })
    expect(await platform.withExactProviderGeneration!('shared', adapter => adapter.readTask({ session: ref })))
      .toMatchObject({ ok: true, value: { ref } })
    expect(
      await platform.withExactProviderGeneration!(
        'shared',
        adapter =>
          adapter.submitTurn({ session: ref, message: 'continue' }, {
            source: 'web',
            isCurrent: () => true,
          }),
      ),
    )
      .toMatchObject({ ok: true, value: { session: ref } })
    expect(submit).toHaveBeenCalledOnce()
    expect(
      await platform.withExactProviderGeneration!(
        'shared',
        adapter => adapter.readTask({ session: { ...ref, remoteSessionId: 'codex-thread' } }),
      ),
    )
      .toMatchObject({ ok: false })
    await expect(platform.withExactProviderGeneration!('other', adapter => adapter.readTask({ session: ref })))
      .rejects.toThrow('offline')
    expect(nativeRequest).not.toHaveBeenCalled()
  } finally {
    await platform.close()
  }
})
