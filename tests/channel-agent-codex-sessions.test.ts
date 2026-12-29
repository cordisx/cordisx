import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { expect, it, vi } from 'vitest'
import { ChannelAgentCodexStore } from '../packages/cli/src/launcher/channel-agent-codex-store.js'
import { ChannelAgentCodexSessions } from '../packages/cli/src/launcher/channel-agent-codex-sessions.js'
import { dispatchUnifiedSession } from '../packages/cli/src/launcher/unified-session-dispatch.js'

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-agent-native-test-'))
  const store = await ChannelAgentCodexStore.open(directory)
  let permitted = true, cwd = '/test/project'
  const selection = { runtime: 'codex', providerId: 'provider', model: 'model', projectId: 'project' }
  const source = {
    application: 'applied',
    turnId: 'turn',
    effective: { sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request', activePermissionProfile: null },
  }
  const suite = {
    nativeEffect: vi.fn(async () => ({ status: 'accepted', value: { thread: { id: 'child' } } })),
    send: vi.fn(async () => ({ status: 'accepted', runtime: 'codex', sessionId: 'child', turnId: 'child-turn' })),
    sendFresh: vi.fn(async () => ({ status: 'accepted', runtime: 'codex', sessionId: 'child', turnId: 'child-turn' })),
    read: vi.fn(async () => ({
      status: 'observed',
      value: { thread: { id: 'child', cwd: '/test/project', modelProvider: 'provider', model: 'model' } },
    })),
    watch: vi.fn(async () => ({ status: 'observed', events: [] })),
    requests: vi.fn(async () => ({ status: 'observed', requests: [] })),
    interrupt: vi.fn(async () => ({ status: 'interrupted' })),
    manage: vi.fn(async () => ({ status: 'accepted' })),
  }
  const configuration = {
    prepareProject: vi.fn(async () => ({
      cwd,
      sandbox: 'workspace-write',
      config: { 'sandbox_workspace_write.writable_roots': [cwd] },
    })),
    bindAgentCreatedProject: vi.fn(async (_id, _project, _source, _turn, before: () => Promise<boolean>) =>
      await before()
    ),
    verifyAgentCreatedProject: vi.fn(async () => true),
  }
  const execution = { read: () => source }
  const manager = new ChannelAgentCodexSessions({
    store,
    suite: suite as never,
    configuration: configuration as never,
    execution: execution as never,
    catalog: async () => [{ providerId: 'provider', models: [{ id: 'model' }] }],
  })
  const scope = {
    owner: 'alice',
    source: 'parent',
    turn: 'turn',
    sourceSelection: selection,
    guard: async () => permitted,
    validate: async (candidate: unknown) => permitted && isDeepStrictEqual(candidate, selection),
  }
  return {
    directory,
    store,
    manager,
    suite,
    configuration,
    scope,
    source,
    revoke: () => {
      permitted = false
    },
    moveProject: () => {
      cwd = '/test/replaced'
    },
    close: () => rm(directory, { recursive: true, force: true }),
  }
}

const create = { runtime: 'codex', kind: 'task', operationId: 'create-1', params: { prompt: 'Evaluate this task.' } }

it('creates a separate project-bound native session, records ownership, and reuses the operation receipt', async () => {
  const f = await fixture()
  try {
    const result = await f.manager.call('create', create, f.scope)
    expect(result).toMatchObject({ status: 'started', sessionId: 'child', turnId: 'child-turn' })
    expect(await f.store.session('child')).toMatchObject({ owner: 'alice', projectId: 'project', cwd: '/test/project' })
    expect(f.suite.nativeEffect.mock.calls).toHaveLength(1)
    expect(f.suite.sendFresh.mock.calls).toHaveLength(1)
    expect(await f.manager.call('create', create, f.scope)).toMatchObject({ status: 'started', repeated: true })
    expect(f.suite.nativeEffect.mock.calls).toHaveLength(1)
    expect(await f.manager.call('create', { ...create, params: { prompt: 'Different.' } }, f.scope))
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(
      await f.manager.call('read', { runtime: 'codex', sessionId: 'child', view: 'thread' }, {
        ...f.scope,
        owner: 'bob',
      }),
    ).toMatchObject({ status: 'rejected', reason: 'session-not-owned' })
    expect(await f.manager.call('list', { runtime: 'codex' }, f.scope)).toMatchObject({
      status: 'observed',
      data: [{ sessionId: 'child' }],
    })
    f.moveProject()
    expect(
      await f.manager.call('send', {
        runtime: 'codex',
        sessionId: 'child',
        mode: 'start',
        operationId: 'next',
        params: { input: [] },
      }, f.scope),
    ).toMatchObject({ status: 'rejected', reason: 'channel-session-selection-denied' })
    expect(f.suite.send).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('persists uncertain native effects across reopen and does not create twice', async () => {
  const f = await fixture()
  try {
    f.suite.nativeEffect.mockRejectedValueOnce(new Error('lost acknowledgement'))
    expect(await f.manager.call('create', create, f.scope)).toMatchObject({ status: 'reconciliation-required' })
    const reopened = await ChannelAgentCodexStore.open(f.directory)
    const prior = await reopened.reserve('alice', create.operationId, { operation: 'create', args: create })
    expect(prior).toMatchObject({ claimed: false, result: { status: 'reconciliation-required', repeated: true } })
    expect(await f.manager.call('create', create, f.scope)).toMatchObject({ status: 'reconciliation-required' })
    expect(f.suite.nativeEffect.mock.calls).toHaveLength(1)
  } finally {
    await f.close()
  }
})

it('blocks later mutations after an unconfirmed send while allowing the owner to inspect the session', async () => {
  const f = await fixture()
  try {
    expect(await f.manager.call('create', create, f.scope)).toMatchObject({ status: 'started' })
    f.suite.send.mockResolvedValueOnce({ status: 'reconciliation-required', reason: 'send-unconfirmed' } as never)
    const send = {
      runtime: 'codex',
      sessionId: 'child',
      mode: 'start',
      operationId: 'send-1',
      params: { input: [{ type: 'text', text: 'follow up' }] },
    }
    expect(await f.manager.call('send', send, f.scope)).toMatchObject({ status: 'reconciliation-required' })
    expect(await f.store.session('child')).toMatchObject({ state: 'uncertain' })
    expect(await f.manager.call('send', { ...send, operationId: 'send-2' }, f.scope))
      .toMatchObject({ status: 'reconciliation-required', reason: 'previous-session-effect-unconfirmed' })
    expect(await f.manager.call('read', { runtime: 'codex', sessionId: 'child', view: 'thread' }, f.scope))
      .toMatchObject({ status: 'observed' })
    expect(f.suite.send).toHaveBeenCalledOnce()
  } finally {
    await f.close()
  }
})

it('records an unconfirmed request answer before submission and never sends it twice after reopen', async () => {
  const f = await fixture()
  try {
    expect(await f.manager.call('create', create, f.scope)).toMatchObject({ status: 'started' })
    f.suite.requests.mockResolvedValueOnce({ status: 'submitted' } as never)
    const answer = {
      runtime: 'codex',
      sessionId: 'child',
      action: 'respond',
      operationId: 'answer-1',
      reference: 'request-1',
      result: { decision: 'accept' },
    }
    expect(await f.manager.call('requests', answer, f.scope)).toMatchObject({ status: 'submitted' })
    const reopened = await ChannelAgentCodexStore.open(f.directory)
    expect(await reopened.session('child')).toMatchObject({ state: 'ready' })
    expect(await reopened.reserve('alice', answer.operationId, { operation: 'requests', args: answer }))
      .toMatchObject({ claimed: false, result: { status: 'submitted', repeated: true } })
    expect(await f.manager.call('requests', answer, f.scope)).toMatchObject({ status: 'submitted', repeated: true })
    expect(f.suite.requests).toHaveBeenCalledOnce()
  } finally {
    await f.close()
  }
})

it('does not submit the first turn when Channel authority is revoked after native creation', async () => {
  const f = await fixture()
  try {
    f.suite.nativeEffect.mockImplementationOnce(async () => {
      f.revoke()
      return { status: 'accepted', value: { thread: { id: 'child' } } }
    })
    expect(await f.manager.call('create', create, f.scope)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'session-project-unconfirmed',
      sessionId: 'child',
    })
    expect(f.configuration.bindAgentCreatedProject).not.toHaveBeenCalled()
    expect(f.suite.sendFresh).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('routes a Channel-origin Codex call through the same scoped manager', async () => {
  const f = await fixture()
  try {
    const channel = vi.fn(async (_operation: string, raw: unknown) => {
      const request = raw as { action: string }
      return request.action === 'resolve'
        ? {
          status: 'ok',
          owner: 'alice',
          threadId: 'parent',
          turnId: 'turn',
          taskRevision: 1,
          policyRevision: 1,
          selectionRevision: 0,
          sourceSelection: f.scope.sourceSelection,
        }
        : { status: 'ok' }
    })
    const result = await dispatchUnifiedSession(
      {
        channel,
        channelCodexSessionTools: async () => f.manager,
        sessionTurnGuard: async () => ({ code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }),
      },
      'create',
      create,
      { 'openai/threadId': 'parent', 'openai/turnId': 'turn' },
      undefined,
      async () => ({}),
    )
    expect(result).toMatchObject({ status: 'started', sessionId: 'child' })
    expect(f.suite.nativeEffect).toHaveBeenCalledOnce()
  } finally {
    await f.close()
  }
})

it('rejects a forged or expired delegated runtime origin before creating a native session', async () => {
  const f = await fixture()
  try {
    const result = await dispatchUnifiedSession(
      {
        channel: async () => ({
          status: 'ok',
          owner: 'alice',
          threadId: 'parent',
          turnId: 'turn',
          taskRevision: 1,
          policyRevision: 1,
          selectionRevision: 0,
          sourceSelection: f.scope.sourceSelection,
        }),
        channelCodexSessionTools: async () => f.manager,
        externalSessionTools: async () => ({ validDelegation: () => false }) as never,
        sessionTurnGuard: async () => ({ code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }),
      },
      'create',
      create,
      {
        'cordisx/channelContext': 'token',
        'cordisx/delegatedRuntimeSession': 'external',
        'cordisx/delegatedRuntimeToken': 'expired',
      },
      undefined,
      async () => ({}),
    )
    expect(result).toMatchObject({ status: 'rejected', reason: 'channel-session-authority-changed' })
    expect(f.suite.nativeEffect).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('normalizes plain-string params.input for Channel-owned Codex sessions and rejects empty or oversized strings', async () => {
  const f = await fixture()
  try {
    const created = await f.manager.call('create', create, f.scope) as { sessionId: string }
    const sent = await f.manager.call('send', {
      runtime: 'codex',
      sessionId: created.sessionId,
      operationId: 'send-plain-string',
      mode: 'start',
      params: { input: 'plain text report' },
    }, f.scope)
    expect(sent).toMatchObject({ status: 'accepted', sessionId: created.sessionId })
    expect(f.suite.send).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { input: [{ type: 'text', text: 'plain text report', text_elements: [] }] },
      }),
      f.scope.source,
      expect.any(Function),
    )
    expect(
      await f.manager.call('send', {
        runtime: 'codex',
        sessionId: created.sessionId,
        operationId: 'send-empty-string',
        mode: 'start',
        params: { input: '' },
      }, f.scope),
    ).toMatchObject({ status: 'rejected', reason: 'channel-session-input-unsupported' })
    expect(
      await f.manager.call('send', {
        runtime: 'codex',
        sessionId: created.sessionId,
        operationId: 'send-too-long',
        mode: 'start',
        params: { input: 'x'.repeat(100_001) },
      }, f.scope),
    ).toMatchObject({ status: 'rejected', reason: 'channel-session-input-unsupported' })
  } finally {
    await f.close()
  }
})
