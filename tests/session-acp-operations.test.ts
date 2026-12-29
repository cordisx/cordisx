import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { SessionAcpOperations } from '../packages/cli/src/launcher/session-acp-operations.js'
import { createNativeAgentModelsHandler } from '../packages/cli/src/launcher/native-agent-models.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import { parseChannelTaskConfig } from '../packages/cli/src/launcher/channel-task-config.js'
import { eventThread } from '../packages/cli/src/launcher/channel-conversation-refs.js'
import { fixture as channelFixture, message } from './helpers/channel-conversation-fixture.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agent-acp-'))
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'provider',
      kind: 'model-service' as const,
      displayName: 'Provider',
      baseUrl: 'https://fixture.invalid/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-responses' as const, 'anthropic-messages' as const],
      models: { dsh: ['model', 'next'], claude: ['model', 'next'] },
      runtimeProtocols: { dsh: 'openai-responses' as const },
    }],
    environmentVariables: [{ name: 'KEY', value: 'synthetic-secret', enabled: true }],
  }
  let execution = {
    application: 'applied',
    turnId: 'turn-source',
    effective: {
      sandbox: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
      modelProvider: 'provider',
      model: 'model',
    },
  }
  const preferences = { read: () => execution }
  const project = { cwd: root }
  const configuration = {
    prepareProject: vi.fn(async () => project),
    call: vi.fn(async () => ({ effective: { projectId: 'project' } })),
  }
  let handlers: Parameters<typeof ChannelAcpWorker.start>[0]['handlers'] | undefined
  let resolvePrompt!: (value: { stopReason: string }) => void
  const prompt = new Promise<{ stopReason: string }>(resolve => {
    resolvePrompt = resolve
  })
  const request = vi.fn(() => prompt)
  const notify = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const agentCall = vi.fn(async () => ({ status: 'observed' }))
  const start = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input => {
    handlers = input.handlers
    return {
      create: async () => 'native-session',
      resume: async () => {},
      close,
      transport: { request, notify, closed: new Promise<void>(() => {}) },
    } as unknown as ChannelAcpWorker
  })
  const options = {
    home: root,
    profile: 'default',
    configuration: configuration as never,
    execution: preferences as never,
    external: { config: async () => config, env: {} },
    agentCall,
    catalog: async () => ({ providers: [{ providerId: 'provider', models: [{ id: 'model' }, { id: 'next' }] }] }),
  }
  let manager = await SessionAcpOperations.open(options)
  return {
    root,
    options,
    configuration,
    start,
    request,
    notify,
    close,
    agentCall,
    resolvePrompt,
    get manager() {
      return manager
    },
    get handlers() {
      return handlers!
    },
    restrict() {
      execution = { ...execution, effective: { ...execution.effective, sandbox: { type: 'workspaceWrite' } } }
    },
    sourceSettings(settings: Record<string, unknown>) {
      execution = { ...execution, effective: { ...execution.effective, ...settings } }
    },
    async reopen() {
      await manager.close()
      manager = await SessionAcpOperations.open(options)
    },
    async cleanup() {
      resolvePrompt({ stopReason: 'cancelled' })
      await manager.close()
      start.mockRestore()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('inherits a compatible source effort for Claude and rejects it for unsupported runtimes', async () => {
  const f = await fixture()
  try {
    f.sourceSettings({ reasoningEffort: 'high' })
    expect(
      await f.manager.call(
        'create',
        { runtime: 'dsh', kind: 'task', operationId: 'effort-dsh', params: { prompt: 'task' } },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'source-settings-not-equivalent' })
    const result = await f.manager.call(
      'create',
      { runtime: 'claude-code', kind: 'task', operationId: 'effort-claude', params: { prompt: 'task' } },
      'source',
      'turn-source',
      async () => true,
    )
    expect(result).toMatchObject({ status: 'started', runtime: 'claude-code' })
    expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ runtime: 'claude-code', effort: 'high' }))
    expect(
      await f.manager.call(
        'read',
        { runtime: 'claude-code', sessionId: result.sessionId, view: 'thread' },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ session: { effort: 'high' } })
    f.resolvePrompt({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect(
        await f.manager.call(
          'read',
          { runtime: 'claude-code', sessionId: result.sessionId, view: 'turn-status' },
          'source',
          'turn-source',
          async () => true,
        ),
      ).toMatchObject({ turn: { state: 'completed' } })
    )
    expect(
      await f.manager.call(
        'update',
        {
          runtime: 'claude-code',
          sessionId: result.sessionId,
          action: 'settings',
          operationId: 'effort-update',
          params: { effort: 'low' },
        },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'selected', application: 'applied' })
    expect(f.start).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: 'claude-code', effort: 'low' }))
  } finally {
    await f.cleanup()
  }
})

it('inherits an authorized source project and compatible model, with owner-scoped history', async () => {
  const f = await fixture()
  try {
    const created = await f.manager.call(
      'create',
      { runtime: 'dsh', kind: 'task', operationId: 'create-1', params: { prompt: 'synthetic task' } },
      'source',
      'turn-source',
      async () => true,
    )
    expect(created).toMatchObject({ status: 'started', runtime: 'dsh' })
    expect(f.start).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: f.root, providerId: 'provider', model: 'model' }),
    )
    const sessionId = String(created.sessionId), turnId = String(created.turnId)
    expect(
      await f.manager.call(
        'read',
        { runtime: 'dsh', sessionId, view: 'turns' },
        'other',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session-not-owned' })
    expect(
      await f.manager.call(
        'read',
        { runtime: 'dsh', sessionId, view: 'turn-status', params: { turnId } },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ turn: { inputText: 'synthetic task', state: 'dispatching' } })
    f.handlers.update({
      sessionId: 'native-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
    })
    f.resolvePrompt({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect(
        await f.manager.call(
          'read',
          { runtime: 'dsh', sessionId, view: 'turn-status' },
          'source',
          'turn-source',
          async () => true,
        ),
      ).toMatchObject({ turn: { state: 'completed', text: 'answer' } })
    )
    await f.reopen()
    const turns = await f.manager.call(
      'read',
      { runtime: 'dsh', sessionId, view: 'turns', params: { limit: 1 } },
      'source',
      'turn-source',
      async () => true,
    )
    expect(turns).toMatchObject({
      status: 'observed',
      historyComplete: false,
      data: [{ inputText: 'synthetic task', text: 'answer' }],
    })
    const file = path.join(f.root, 'apps', 'codex', 'profiles', 'default', 'agent-external', 'sessions.json')
    expect((await readFile(file, 'utf8')).includes('synthetic-secret')).toBe(false)
    expect(
      await f.manager.call(
        'create',
        { runtime: 'dsh', kind: 'task', operationId: 'create-1', params: { prompt: 'synthetic task' } },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ repeated: true, sessionId, turnId })
  } finally {
    await f.cleanup()
  }
})

it('routes an authorized runtime session through the actual unified tool handler', async () => {
  const f = await fixture()
  let blocked = false
  const handler = createNativeAgentModelsHandler({
    catalog: async () => [],
    controller: {} as never,
    switchThread: async () => {},
    reserve: () => true,
    commit: () => {},
    release: () => {},
    sessionTools: {
      once: async (_kind: string, _args: unknown, _source: string, effect: () => Promise<unknown>) => await effect(),
    } as never,
    externalSessionTools: async () => f.manager,
    externalSessionToolsAvailable: () => true,
    sessionTurnGuard: async () => blocked ? { status: 'rejected', reason: 'guarded' } : undefined,
  })
  const args = { runtime: 'dsh', kind: 'task', operationId: 'handler', params: { prompt: 'task' } }
  const metadata = { 'openai/threadId': 'source', 'openai/turnId': 'turn-source' }
  try {
    expect(await handler('capabilities', {})).toMatchObject({ capabilities: { unifiedSessions: { dsh: true } } })
    expect(await handler('unified-session:create', args)).toMatchObject({ reason: 'session-source-unavailable' })
    blocked = true
    expect(await handler('unified-session:create', args, metadata)).toMatchObject({ reason: 'guarded' })
    expect(f.start).not.toHaveBeenCalled()
    blocked = false
    const created = await handler('unified-session:create', args, metadata) as Record<string, unknown>
    expect(created).toMatchObject({ status: 'started', runtime: 'dsh' })
    expect(
      await handler('unified-session:read', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        view: 'turn-status',
      }, metadata),
    ).toMatchObject({ status: 'observed', turn: { inputText: 'task' } })
  } finally {
    await f.cleanup()
  }
})

it('requires the Channel source and field authorization for delegated runtime sessions', async () => {
  const f = await fixture()
  let permitted = false, actor = 'alice', revision = 1
  const handler = createNativeAgentModelsHandler({
    catalog: async () => [],
    controller: {} as never,
    switchThread: async () => {},
    reserve: () => true,
    commit: () => {},
    release: () => {},
    sessionTools: {
      once: async (_kind: string, _args: unknown, _source: string, effect: () => Promise<unknown>) => await effect(),
    } as never,
    externalSessionTools: async () => f.manager,
    sessionTurnGuard: async () => ({ status: 'rejected', code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }),
    channel: async (_operation, raw, metadata) => {
      const input = raw as Record<string, unknown>
      if ((metadata as Record<string, unknown>)['cordisx/channelContext'] !== 'verified') {
        return { status: 'rejected' }
      }
      if (input.action === 'resolve') {
        return {
          status: 'ok',
          owner: actor,
          threadId: 'source',
          turnId: 'turn-source',
          taskRevision: revision,
          policyRevision: 0,
          sourceSelection: { runtime: 'dsh', providerId: 'provider', model: 'model', projectId: 'project' },
        }
      }
      return { status: permitted && input.owner === actor && input.taskRevision === revision ? 'ok' : 'rejected' }
    },
  })
  const metadata = { 'cordisx/channelContext': 'verified' }
  const args = { runtime: 'dsh', kind: 'task', operationId: 'channel-task', params: { prompt: 'task' } }
  try {
    f.restrict()
    expect(await handler('unified-session:create', args, metadata))
      .toMatchObject({ status: 'rejected', reason: 'channel-session-selection-denied' })
    expect(f.start).not.toHaveBeenCalled()
    permitted = true
    const created = await handler('unified-session:create', args, metadata) as Record<string, unknown>
    expect(created).toMatchObject({ status: 'started', runtime: 'dsh' })
    actor = 'bob'
    expect(
      await handler('unified-session:read', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        view: 'thread',
      }, metadata),
    ).toMatchObject({ status: 'rejected', reason: 'session-not-owned' })
    actor = 'alice'
    revision++
    permitted = false
    expect(
      await handler('unified-session:send', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        operationId: 'send',
        mode: 'start',
        params: { input: [{ type: 'text', text: 'next' }] },
      }, metadata),
    ).toMatchObject({ status: 'rejected', reason: 'channel-session-selection-denied' })
    permitted = true
    f.resolvePrompt({ stopReason: 'end_turn' })
    await vi.waitFor(async () => {
      const read = await handler('unified-session:read', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        view: 'turn-status',
      }, metadata) as { status?: string; turn?: { state?: string } }
      expect(read.status).toBe('observed')
      expect(read.turn?.state).toBe('completed')
    })
    expect(
      await handler('unified-session:send', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        operationId: 'send-plain',
        mode: 'start',
        params: { input: 'plain text follow-up' },
      }, metadata),
    ).toMatchObject({ status: 'started', sessionId: created.sessionId })
    expect(
      await handler('unified-session:send', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        operationId: 'send-empty',
        mode: 'start',
        params: { input: '' },
      }, metadata),
    ).toMatchObject({ status: 'rejected', reason: 'invalid-session-send' })
  } finally {
    await f.cleanup()
  }
})

it('routes a real Channel consumer context through the unified handler and prevents cross-actor access', async () => {
  const f = await fixture(), channel = await channelFixture(undefined, false)
  const sourceId = 'cx-acp-00000000-0000-4000-8000-000000000000'
  const input = message('channel-agent-input')
  const event = input.source.event
  const native = {
    sourceFor: (thread: string, turn: string) => thread === sourceId && turn === 'turn-source' ? event : undefined,
    contextFor: (token: string) =>
      token === 'context'
        ? { source: event, threadId: sourceId, turnId: 'turn-source' }
        : undefined,
    taskSelection: async () => ({ runtime: 'dsh', providerId: 'provider', model: 'model', projectId: 'project' }),
    contextObservations: () => undefined,
    hasPreparation: () => false,
    isPreparing: () => false,
  }
  channel.consumer.setNativeExtras(() => native as never)
  const store = channel.consumer.profileLogicalOwner().store
  await channel.consumer.policySet({ enabled: true }, 0)
  await store.mutate(state => {
    state.inputs.input = {
      recordId: 'input',
      input,
      sequence: 1,
      persisted: true,
      accepted: true,
      routed: true,
      mentionedBot: false,
    }
    state.bindings.binding = {
      id: 'binding',
      sessionId: sourceId,
      hostId: 'local',
      profileId: 'fixture',
      channel: eventThread(event),
      state: 'active',
      createdAt: new Date().toISOString(),
      fromSequence: 1,
      mode: 'deliver',
      autoReply: false,
    }
    state.taskConfig = parseChannelTaskConfig({
      externalRuntimePermissions: 'runtime-managed',
      permissions: [{
        id: 'owner',
        effect: 'allow',
        userIds: ['alice'],
        fields: ['runtime', 'providerId', 'model', 'projectId'],
      }],
    })
  })
  const tools = new ChannelConversationTools(() => channel.access, channel.consumer)
  const handler = createNativeAgentModelsHandler({
    catalog: async () => [],
    controller: {} as never,
    switchThread: async () => {},
    reserve: () => true,
    commit: () => {},
    release: () => {},
    sessionTools: {
      once: async (_kind: string, _args: unknown, _source: string, effect: () => Promise<unknown>) => await effect(),
    } as never,
    externalSessionTools: async () => f.manager,
    sessionTurnGuard: (args, metadata) => tools.executionGuard('session-turn-control', args, metadata),
    channel: (operation, value, metadata) => tools.call(operation, value, metadata),
  })
  f.agentCall.mockImplementation(async (operation, value, metadata) =>
    await handler(operation, value, metadata) as never
  )
  let child: ReturnType<typeof spawn> | undefined
  try {
    f.restrict()
    const metadata = { 'cordisx/channelContext': 'context' }
    const args = { runtime: 'dsh', kind: 'task', operationId: 'channel-real', params: { prompt: 'task' } }
    const created = await handler('unified-session:create', args, metadata) as Record<string, unknown>
    expect(created).toMatchObject({ status: 'started', runtime: 'dsh' })
    const mcp = f.start.mock.calls[0]![0].additionalMcp
    if (!mcp || !('command' in mcp)) throw new Error('MCP_UNAVAILABLE')
    child = spawn(mcp.command, mcp.args, { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr?.resume()
    const reader = createInterface({ input: child.stdout! })
    const request = async (method: string, params: unknown) => {
      const result = new Promise<Record<string, unknown>>(resolve =>
        reader.once('line', line => resolve(JSON.parse(line).result))
      )
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n')
      return await result
    }
    const listed = await request('tools/list', {})
    expect((listed.tools as { name: string }[]).map(tool => tool.name)).toContain('channel_history')
    const history = await request('tools/call', { name: 'channel_history', arguments: { afterSequence: 0, limit: 20 } })
    expect(history).not.toHaveProperty('isError', true)
    expect(JSON.stringify(history)).toContain('hello')
    reader.close()
    expect(
      await handler('unified-session:read', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        view: 'thread',
      }, { 'cordisx/channelContext': 'forged' }),
    ).toMatchObject({ status: 'rejected' })
    await store.mutate(state => {
      state.taskConfigRevision++
    })
    const read = await handler('unified-session:read', {
      runtime: 'dsh',
      sessionId: created.sessionId,
      view: 'thread',
    }, metadata)
    expect(read).toMatchObject({ status: 'observed' })
    await store.mutate(state => {
      state.taskConfig = parseChannelTaskConfig({ externalRuntimePermissions: 'runtime-managed', permissions: [] })
      state.taskConfigRevision++
    })
    expect(
      await handler('unified-session:read', {
        runtime: 'dsh',
        sessionId: created.sessionId,
        view: 'thread',
      }, metadata),
    ).toMatchObject({ status: 'rejected', reason: 'channel-session-selection-denied' })
  } finally {
    child?.stdin?.end()
    child?.kill('SIGTERM')
    await f.cleanup()
  }
})

it('injects session tools with the original owner and turn instead of caller-supplied metadata', async () => {
  const f = await fixture()
  let child: ReturnType<typeof spawn> | undefined
  try {
    const created = await f.manager.call(
      'create',
      {
        runtime: 'dsh',
        kind: 'task',
        operationId: 'create-tools',
        params: { prompt: 'task' },
      },
      'source',
      'turn-source',
      async () => true,
    )
    const mcp = f.start.mock.calls[0]![0].additionalMcp
    if (!mcp || !('command' in mcp)) throw new Error('MCP_UNAVAILABLE')
    child = spawn(mcp.command, mcp.args, { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr?.resume()
    const reader = createInterface({ input: child.stdout! })
    const next = async (method: string, params: unknown) => {
      const result = new Promise<Record<string, unknown>>(resolve =>
        reader.once('line', line => resolve(JSON.parse(line).result))
      )
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n')
      return await result
    }
    const listed = await next('tools/list', {})
    const names = (listed.tools as { name: string }[]).map(tool => tool.name)
    expect(names).toContain('session_read')
    expect(names).toContain('cordisx_skill_read')
    expect(names).not.toContain('channel_send')
    await next('tools/call', {
      name: 'session_read',
      arguments: { runtime: 'codex', sessionId: 'source', view: 'turns' },
      _meta: { 'openai/threadId': 'forged', 'openai/turnId': 'forged' },
    })
    expect(f.agentCall).toHaveBeenCalledExactlyOnceWith(
      'unified-session:read',
      {
        runtime: 'codex',
        sessionId: 'source',
        view: 'turns',
      },
      expect.objectContaining({
        'openai/threadId': 'source',
        'openai/turnId': 'turn-source',
        'cordisx/delegatedRuntimeSession': created.sessionId,
        'cordisx/delegatedRuntimeToken': expect.any(String),
      }),
    )
    const metadata = f.agentCall.mock.calls[0]![2] as Record<string, string>
    const nested = { runtime: 'dsh', kind: 'task', operationId: 'nested', params: { prompt: 'nested task' } }
    expect(
      await f.manager.call('create', nested, 'source', 'turn-source', async () => true, {
        session: created.sessionId,
        token: 'forged',
      }),
    ).toMatchObject({ status: 'rejected', reason: 'session-source-unavailable' })
    const result = await f.manager.call('create', nested, 'source', 'turn-source', async () => true, {
      session: created.sessionId,
      token: metadata['cordisx/delegatedRuntimeToken'],
    })
    expect(result).toMatchObject({ status: 'started', runtime: 'dsh' })
    expect(JSON.stringify(f.request.mock.calls)).toContain(String(created.sessionId))
    f.resolvePrompt({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect(
        await f.manager.call(
          'read',
          { runtime: 'dsh', sessionId: created.sessionId, view: 'turn-status' },
          'source',
          'turn-source',
          async () => true,
        ),
      ).toMatchObject({ turn: { state: 'completed' } })
    )
    expect(
      await next('tools/call', {
        name: 'session_read',
        arguments: { runtime: 'codex', sessionId: 'source', view: 'turns' },
      }),
    ).toMatchObject({ isError: true })
    reader.close()
  } finally {
    child?.kill('SIGTERM')
    await f.cleanup()
  }
})

it('does not start a worker when the caller permissions are restricted or unverified', async () => {
  const f = await fixture()
  try {
    const input = { runtime: 'dsh', kind: 'task', operationId: 'create-2', params: { prompt: 'task' } }
    expect(await f.manager.call('create', input, 'source', undefined, async () => true)).toMatchObject({
      reason: 'source-execution-not-equivalent',
    })
    f.restrict()
    expect(await f.manager.call('create', input, 'source', 'turn-source', async () => true)).toMatchObject({
      reason: 'source-execution-not-equivalent',
    })
    expect(f.start).not.toHaveBeenCalled()
  } finally {
    await f.cleanup()
  }
})

it('rejects inherited source settings and project paths that cannot be preserved', async () => {
  const f = await fixture()
  const create = () =>
    f.manager.call(
      'create',
      { runtime: 'dsh', kind: 'task', operationId: 'settings', params: { prompt: 'task' } },
      'source',
      'turn-source',
      async () => true,
    )
  try {
    f.sourceSettings({ reasoningEffort: 'high' })
    expect(await create()).toMatchObject({ reason: 'source-settings-not-equivalent' })
    f.sourceSettings({ reasoningEffort: undefined, serviceTier: 'priority' })
    expect(await create()).toMatchObject({ reason: 'source-settings-not-equivalent' })
    f.sourceSettings({ serviceTier: undefined, workMode: 'plan' })
    expect(await create()).toMatchObject({ reason: 'source-settings-not-equivalent' })
    f.sourceSettings({ workMode: 'default', cwd: path.join(f.root, 'different-project') })
    expect(await create()).toMatchObject({ reason: 'source-project-changed' })
    expect(f.start).not.toHaveBeenCalled()
  } finally {
    await f.cleanup()
  }
})

it('relays the exact pending ACP approval and requests cancellation of the exact turn', async () => {
  const f = await fixture()
  try {
    const created = await f.manager.call(
      'create',
      { runtime: 'dsh', kind: 'task', operationId: 'create-3', params: { prompt: 'task' } },
      'source',
      'turn-source',
      async () => true,
    )
    const sessionId = String(created.sessionId), turnId = String(created.turnId)
    const approval = f.handlers.permission!({
      sessionId: 'native-session',
      toolCall: { toolCallId: 'tool', title: 'Synthetic tool' },
      options: [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }, {
        optionId: 'no',
        name: 'Reject once',
        kind: 'reject_once',
      }],
    }, new AbortController().signal)
    const listed = await f.manager.call(
      'requests',
      { runtime: 'dsh', sessionId, action: 'list' },
      'source',
      'turn-source',
      async () => true,
    )
    const reference = String((listed.requests as { reference: string }[])[0]!.reference)
    expect(
      await f.manager.call(
        'requests',
        {
          runtime: 'dsh',
          sessionId,
          action: 'respond',
          reference,
          result: { outcome: { outcome: 'selected', optionId: 'no' } },
        },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'submitted' })
    expect(await approval).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(
      await f.manager.call(
        'interrupt',
        { runtime: 'dsh', sessionId, turnId: 'wrong', operationId: 'interrupt-wrong' },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'rejected' })
    expect(
      await f.manager.call(
        'interrupt',
        { runtime: 'dsh', sessionId, turnId, operationId: 'interrupt-1' },
        'source',
        'turn-source',
        async () => true,
      ),
    ).toMatchObject({ status: 'submitted' })
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('session/cancel', { sessionId: 'native-session' })
  } finally {
    await f.cleanup()
  }
})

it('retains one process owner for the session store', async () => {
  const f = await fixture()
  try {
    await expect(SessionAcpOperations.open(f.options)).rejects.toThrow()
  } finally {
    await f.cleanup()
  }
})
