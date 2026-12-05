import { describe, expect, it, vi } from 'vitest'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'
import { createNativeAgentModelsHandler } from '../packages/cli/src/launcher/native-agent-models.js'

function fixture() {
  let listener: (value: Record<string, unknown>) => void = () => {}
  let state = 'idle'
  const nativeRequest = vi.fn(
    async (method: string, params: Record<string, unknown>, _overrides?: unknown): Promise<unknown> => {
      if (method === 'thread/list') {
        return {
          data: [{ id: 'allowed' }, { id: 'protected' }],
          readStates: { allowed: {}, protected: {} },
          nextCursor: 'next',
        }
      }
      if (method === 'thread/read') {
        return { thread: { id: params.threadId, status: { type: state }, modelProvider: 'configured', model: 'model' } }
      }
      if (method === 'thread/turns/list') {
        return { data: state === 'active' ? [{ id: 'turn', status: 'inProgress' }] : [] }
      }
      if (method === 'turn/start') return { turn: { id: 'new-turn' } }
      if (method === 'turn/steer') return { turnId: params.expectedTurnId }
      if (method === 'thread/start' || method === 'thread/fork') {
        return { thread: { id: 'created' }, modelProvider: 'configured', model: 'model' }
      }
      return { ok: true }
    },
  )
  const respondSessionRequest = vi.fn(async () => ({ status: 'submitted' }))
  const events = new SessionEventLog({
    subscribeSessionEvents: callback => {
      listener = callback
      return () => {}
    },
    respondSessionRequest,
  })
  const controller = {
    prepareThreadResume: vi.fn(async () => ({
      kind: 'resume' as const,
      resumeToken: 'lease',
      configOverrides: { 'model_providers.configured': 'private' },
    })),
    completeThreadResume: vi.fn(async () => true),
  }
  const catalog =
    async () => [{ providerId: 'configured', pluginId: 'test', models: [{ id: 'model', label: 'Model', aliases: [] }] }]
  const suite = new SessionNativeOperations({ nativeRequest }, controller, catalog, events)
  return {
    suite,
    nativeRequest,
    controller,
    events,
    respondSessionRequest,
    emit: (value: Record<string, unknown>) => listener(value),
    setState: (value: string) => {
      state = value
    },
  }
}

describe('unified native session operations', () => {
  it('fences the CLI route and shares the unified send receipt with MCP', async () => {
    const f = fixture()
    f.setState('active')
    const handler = createNativeAgentModelsHandler({
      catalog: async () => [],
      controller: f.controller,
      sessionTools: f.suite,
      switchThread: async () => {},
      reserve: () => true,
      commit: () => {},
      release: () => {},
      sessionTurnGuard: async args =>
        args.sessionId === 'protected'
          ? { status: 'rejected', code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }
          : undefined,
    })
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      turnId: 'turn',
      mode: 'steer',
      operationId: 'cli-op',
      params: { input: [{ type: 'text', text: 'adjust' }] },
    }
    const meta = { 'openai/threadId': 'source' }
    expect(await handler('session-cli:send', args)).toMatchObject({ status: 'rejected' })
    expect(await handler('session-cli:send', args, { 'openai/threadId': 'target' }))
      .toMatchObject({ reason: 'session-turn-source-unavailable' })
    expect(await handler('session-cli:send', args, { ...meta, 'cordisx/channelContext': 'token' }))
      .toMatchObject({ status: 'rejected' })
    expect(await handler('session-cli:send', { ...args, sessionId: 'protected' }, meta))
      .toMatchObject({ code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' })
    expect(await handler('session-cli:send', { ...args, mode: 'start' }, meta))
      .toMatchObject({ reason: 'invalid-session-turn-request' })
    expect(await handler('session-cli:send', args, meta)).toMatchObject({ status: 'accepted' })
    expect(await handler('unified-session:send', args, meta)).toMatchObject({ status: 'accepted', repeated: true })
    expect(await handler('session-cli:send', { ...args, params: { input: [{ type: 'text', text: 'changed' }] } }, meta))
      .toMatchObject({ reason: 'operation-id-conflict' })
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1)
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(0)
    f.events.close()
  })

  it('retains an uncertain CLI steer without replaying its native effect', async () => {
    const f = fixture()
    f.setState('active')
    const original = f.nativeRequest.getMockImplementation()!
    f.nativeRequest.mockImplementation(async (method, params, overrides) => {
      if (method === 'turn/steer') throw new Error('connection lost after dispatch')
      return await original(method, params, overrides)
    })
    const handler = createNativeAgentModelsHandler({
      catalog: async () => [],
      controller: f.controller,
      sessionTools: f.suite,
      switchThread: async () => {},
      reserve: () => true,
      commit: () => {},
      release: () => {},
    })
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      turnId: 'turn',
      mode: 'steer',
      operationId: 'uncertain',
      params: { input: [{ type: 'text', text: 'adjust' }] },
    }
    const meta = { 'openai/threadId': 'source' }
    expect(await handler('session-cli:send', args, meta)).toMatchObject({ status: 'reconciliation-required' })
    expect(await handler('session-cli:send', args, meta)).toMatchObject({
      status: 'reconciliation-required',
      repeated: true,
    })
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1)
    f.events.close()
  })

  it('forwards list filters and removes inaccessible data and read states', async () => {
    const f = fixture()
    const response = await f.suite.list({
      view: 'all',
      params: { cursor: 'c', sortKey: 'updated_at', archived: false },
    }, async id => id === 'allowed')
    expect(f.nativeRequest).toHaveBeenCalledWith('thread/list', { cursor: 'c', sortKey: 'updated_at', archived: false })
    expect(response).toMatchObject({
      status: 'observed',
      data: [{ id: 'allowed' }],
      readStates: { allowed: {} },
      nextCursor: 'next',
    })
    expect(JSON.stringify(response)).not.toContain('protected')
    f.events.close()
  })

  it('forwards all native input and turn settings, marks delegated origin and never repeats an uncertain send', async () => {
    const f = fixture()
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'send-1',
      mode: 'start',
      params: {
        input: [{ type: 'text', text: 'hello', text_elements: [] }, {
          type: 'image',
          url: 'https://example.test/image',
        }],
        model: 'model',
        effort: 'high',
        serviceTier: 'priority',
      },
    }
    expect(await f.suite.send(args, 'source', async () => true)).toMatchObject({
      status: 'accepted',
      turnId: 'new-turn',
      origin: 'agent-delegated',
    })
    expect(await f.suite.send(args, 'source', async () => true)).toMatchObject({ status: 'accepted', repeated: true })
    const call = f.nativeRequest.mock.calls.find(([method]) => method === 'turn/start')!
    expect(call[1]).toMatchObject({
      threadId: 'target',
      model: 'model',
      effort: 'high',
      serviceTier: 'priority',
      clientUserMessageId: 'send-1',
    })
    expect((call[1].input as unknown[]).slice(1)).toEqual(args.params.input)
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    expect(await f.suite.send({ ...args, params: { ...args.params, effort: 'low' } }, 'source', async () => true))
      .toMatchObject({ reason: 'operation-id-conflict' })
    f.setState('active')
    const steer = {
      ...args,
      params: { input: args.params.input, additionalContext: { source: 'test' } },
      mode: 'steer',
    }
    expect(await f.suite.send({ ...steer, turnId: 'wrong', operationId: 'send-2' }, 'source', async () => true))
      .toMatchObject({ reason: 'session-state-changed' })
    expect(await f.suite.send({ ...steer, turnId: 'turn', operationId: 'send-3' }, 'source', async () => true))
      .toMatchObject({ status: 'accepted', turnId: 'turn' })
    expect(f.nativeRequest.mock.calls.find(([method]) => method === 'turn/steer')?.[1]).toMatchObject({
      expectedTurnId: 'turn',
      additionalContext: { source: 'test' },
    })
    f.events.close()
  })

  it('prepares the configured provider and binds the native creation to its returned session', async () => {
    const f = fixture()
    const args = {
      runtime: 'codex',
      kind: 'native',
      operationId: 'create-1',
      params: { modelProvider: 'configured', model: 'model', cwd: '/tmp', ephemeral: true, serviceTier: 'priority' },
    }
    const result = await f.suite.once(
      'create',
      args,
      'source',
      () => f.suite.nativeEffect('thread/start', args, 'source', async () => true),
    )
    expect(result).toMatchObject({ status: 'accepted', value: { thread: { id: 'created' } } })
    expect(f.nativeRequest).toHaveBeenCalledWith('thread/start', args.params, {
      'model_providers.configured': 'private',
    })
    expect(f.controller.completeThreadResume).toHaveBeenCalledWith({
      threadId: 'source',
      resumeToken: 'lease',
      succeeded: true,
      createdThreadId: 'created',
    })
    expect(JSON.stringify(result)).not.toContain('private')
    f.events.close()
  })

  it('applies creation defaults before preparing the provider credential', async () => {
    const f = fixture()
    const catalog = async () => [{
      providerId: 'configured',
      pluginId: 'test',
      models: [{ id: 'model', label: 'Model', aliases: [] }],
    }]
    const suite = new SessionNativeOperations(
      { nativeRequest: f.nativeRequest },
      f.controller,
      catalog,
      f.events,
      async params => ({ ...params, modelProvider: 'configured', model: 'model', serviceTier: 'priority' }),
    )
    expect(await suite.nativeEffect('thread/start', { params: { cwd: '/tmp' } }, 'source', async () => true))
      .toMatchObject({ status: 'accepted' })
    expect(f.controller.prepareThreadResume).toHaveBeenCalledWith({
      threadId: 'source',
      providerId: 'configured',
      model: 'model',
    })
    expect(f.nativeRequest).toHaveBeenCalledWith('thread/start', {
      cwd: '/tmp',
      modelProvider: 'configured',
      model: 'model',
      serviceTier: 'priority',
    }, { 'model_providers.configured': 'private' })
    f.events.close()
  })

  it('relays an explicit response to the exact pending request after checking authority', async () => {
    const f = fixture()
    f.emit({
      type: 'native-session-request-event',
      event: 'requested',
      reference: 'approval-1',
      requestId: 7,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'target',
        turnId: 'turn',
        itemId: 'item',
        questions: [{ id: 'q', header: 'h', question: 'Choose' }],
      },
    })
    expect(f.events.listRequests('other')).toEqual([])
    const args = {
      sessionId: 'target',
      action: 'respond',
      reference: 'approval-1',
      result: { answers: { q: { answers: ['yes'] } } },
    }
    expect(await f.suite.requests({ ...args, sessionId: 'other' }, async () => true))
      .toMatchObject({ status: 'expired' })
    expect(await f.suite.requests(args, async () => false)).toMatchObject({
      reason: 'session-authority-changed',
    })
    expect(f.respondSessionRequest).not.toHaveBeenCalled()
    expect(await f.suite.requests(args, async () => true)).toMatchObject({
      status: 'submitted',
    })
    expect(f.respondSessionRequest).toHaveBeenCalledWith({
      requestId: 7,
      reference: 'approval-1',
      threadId: 'target',
      result: args.result,
    })
    f.emit({ type: 'native-session-request-event', event: 'resolved', reference: 'approval-1', threadId: 'target' })
    expect(f.events.listRequests('target')).toEqual([])
    expect(await f.suite.requests(args, async () => true)).toMatchObject({ status: 'expired' })
    expect(f.respondSessionRequest).toHaveBeenCalledOnce()
    f.events.close()
  })

  it('keeps watching the requested session when another session emits an event', async () => {
    const f = fixture()
    const initial = await f.events.watch('target', undefined, 10, 0)
    let settled = false
    const waiting = f.events.watch('target', initial.nextCursor, 10, 1000).then(value => {
      settled = true
      return value
    })
    f.emit({ type: 'native-session-event', method: 'turn/started', params: { threadId: 'other' } })
    await Promise.resolve()
    expect(settled).toBe(false)
    f.emit({ type: 'native-session-event', method: 'turn/completed', params: { threadId: 'target' } })
    expect(await waiting).toMatchObject({ status: 'observed', events: [{ method: 'turn/completed' }] })
    f.events.close()
  })

  it('does not apply a response to a request replaced while authority is checked', async () => {
    const f = fixture()
    const incoming = {
      type: 'native-session-request-event',
      event: 'requested',
      reference: 'approval-1',
      requestId: 7,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'target', turnId: 'turn', itemId: 'item' },
    }
    f.emit(incoming)
    const args = { sessionId: 'target', action: 'respond', reference: 'approval-1', result: { decision: 'accept' } }
    let release!: () => void
    const waiting = new Promise<void>(resolve => {
      release = resolve
    })
    const response = f.suite.requests(args, async () => {
      await waiting
      return true
    })
    f.emit({ type: 'native-session-disconnected' })
    f.emit({ ...incoming, requestId: 8 })
    release()
    expect(await response).toMatchObject({ status: 'expired' })
    expect(f.respondSessionRequest).not.toHaveBeenCalled()
    f.events.close()
  })

  it('enforces source and target authorization on the unified handler', async () => {
    const f = fixture()
    const authority = {
      catalog: async () => [],
      controller: f.controller,
      sessionTools: f.suite,
      switchThread: async () => {},
      reserve: () => true,
      commit: () => {},
      release: () => {},
      sessionTurnGuard: async (args: Record<string, unknown>) =>
        args.sessionId === 'protected' ? { status: 'rejected' } : undefined,
    }
    const handler = createNativeAgentModelsHandler(authority)
    expect(await handler('unified-session:read', { runtime: 'codex', sessionId: 'target', view: 'thread' }))
      .toMatchObject({ reason: 'session-source-unavailable' })
    expect(
      await handler('unified-session:read', { runtime: 'codex', sessionId: 'protected', view: 'thread' }, {
        'openai/threadId': 'source',
      }),
    ).toMatchObject({ status: 'rejected' })
    const result = await handler('unified-session:list', { runtime: 'codex' }, { 'openai/threadId': 'source' })
    expect(result).toMatchObject({ data: [{ id: 'allowed' }] })
    expect(await handler('unified-session:list', { runtime: 'agy' }, { 'openai/threadId': 'source' })).toMatchObject({
      status: 'unavailable',
    })
    f.events.close()
  })

  it('routes session and profile defaults through their existing revision-aware authorities', async () => {
    const f = fixture()
    const configuration = vi.fn(async (operation: string, input: unknown) => ({ status: 'ok', operation, input }))
    const execution = vi.fn(async (operation: string, input: unknown) => ({ status: 'ok', operation, input }))
    const handler = createNativeAgentModelsHandler({
      catalog: async () => [],
      controller: f.controller,
      sessionTools: f.suite,
      configuration,
      execution,
      switchThread: async () => {},
      reserve: () => true,
      commit: () => {},
      release: () => {},
    })
    const metadata = { 'openai/threadId': 'source' }
    const updated = await handler('unified-session:update', {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'settings-1',
      action: 'execution',
      params: { settings: { approval: 'on-request' }, expectedRevision: 3 },
    }, metadata)
    expect(updated).toMatchObject({
      status: 'ok',
      operation: 'execution-settings-set',
      input: { sessionId: 'target', expectedRevision: 3 },
    })
    expect(await handler('unified-session:read', { runtime: 'codex', view: 'model-defaults' }, metadata))
      .toMatchObject({ status: 'ok', operation: 'model-defaults', input: {} })
    expect(
      await handler('unified-session:update', {
        runtime: 'codex',
        operationId: 'defaults-1',
        action: 'model-defaults',
        params: { settings: { model: 'model' }, expectedRevision: 4 },
      }, metadata),
    ).toMatchObject({ status: 'ok', operation: 'model-defaults-set', input: { expectedRevision: 4 } })
    expect(
      await handler(
        'unified-session:read',
        { runtime: 'codex', sessionId: 'target', view: 'model-defaults' },
        metadata,
      ),
    )
      .toMatchObject({ reason: 'defaults-are-not-session-settings' })
    expect(configuration).toHaveBeenCalledTimes(2)
    expect(execution).toHaveBeenCalledOnce()
    f.events.close()
  })
})
