import { mkdtemp, rm } from 'node:fs/promises'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SessionEventLog } from '../packages/cli/src/launcher/session-event-log.js'
import { SessionNativeOperations } from '../packages/cli/src/launcher/session-native-operations.js'
import { createNativeAgentModelsHandler } from '../packages/cli/src/launcher/native-agent-models.js'
import { SessionOperationStore } from '../packages/cli/src/launcher/session-operation-store.js'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'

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
  const makeSuite = (storage?: { root: string; namespace: string }) =>
    new SessionNativeOperations({ nativeRequest }, controller, catalog, events, undefined, false, storage)
  const suite = makeSuite()
  return {
    suite,
    makeSuite,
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
  it('forwards image bytes on start, steer and fresh send while retaining target model validation', async () => {
    const f = fixture()
    const image = {
      type: 'image',
      url:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGP4qJZAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULACU23EzyKFLPAAAAAElFTkSuQmCC',
    }
    const base = { runtime: 'codex', sessionId: 'target', mode: 'start', params: { model: 'model', input: [image] } }
    expect(
      await f.suite.send(
        { ...base, operationId: 'image-wrong', params: { ...base.params, model: 'other' } },
        'source',
        async () => true,
      ),
    )
      .toMatchObject({ status: 'rejected', reason: 'selection-outside-catalog' })
    expect(f.nativeRequest.mock.calls.some(([method]) => method === 'turn/start')).toBe(false)
    expect(await f.suite.send({ ...base, operationId: 'image-start' }, 'source', async () => true))
      .toMatchObject({ status: 'accepted' })
    expect(f.nativeRequest.mock.calls.find(([method]) => method === 'turn/start')?.[1].input)
      .toEqual([expect.anything(), image])
    f.setState('active')
    expect(
      await f.suite.send(
        { ...base, mode: 'steer', turnId: 'turn', operationId: 'image-steer' },
        'source',
        async () => true,
      ),
    )
      .toMatchObject({ status: 'accepted', turnId: 'turn' })
    expect(f.nativeRequest.mock.calls.find(([method]) => method === 'turn/steer')?.[1].input)
      .toEqual([expect.anything(), image])
    f.setState('idle')
    expect(
      await f.suite.sendFresh(
        { ...base, operationId: 'image-fresh', params: { input: [image] } },
        'source',
        async () => true,
      ),
    )
      .toMatchObject({ status: 'accepted' })
    f.events.close()
  })
  it.each(
    [
      ['send', 'read'],
      ['send', 'write'],
      ['sendFresh', 'read'],
      ['sendFresh', 'write'],
    ] as const,
  )('recovers a real owner crash during %s %s without replaying a possible write', async (method, stopAt) => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-send-crash-'))
    const storage = { root, namespace: 'desktop' }, f = fixture()
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'crash-send',
      mode: 'start',
      params: { input: [{ type: 'text', text: 'synthetic', text_elements: [] }] },
    }
    const child = fork(path.resolve('tests/fixtures/session-send-preflight-crash.ts'), [root, method, stopAt], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    try {
      const ready = await Promise.race([
        once(child, 'message'),
        once(child, 'exit').then(() => {
          throw Error('synthetic owner exited early')
        }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(Error('synthetic owner timeout')), 10_000)
          timer.unref()
        }),
      ])
      expect(ready[0]).toMatchObject({ ready: true, phase: stopAt })
      expect(await f.makeSuite(storage)[method](args, 'source', async () => true))
        .toMatchObject({ status: 'unavailable', reason: 'operation-in-progress' })
      expect(await f.makeSuite(storage)[method]({ ...args, sessionId: 'different-target' }, 'source', async () => true))
        .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
      expect(f.nativeRequest.mock.calls.filter(([name]) => name === 'turn/start')).toHaveLength(0)
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
      const recovered = await f.makeSuite(storage)[method](args, 'source', async () => true)
      if (stopAt === 'read') {
        expect(recovered).toMatchObject({ status: 'accepted' })
        expect(f.nativeRequest.mock.calls.filter(([name]) => name === 'turn/start')).toHaveLength(1)
      } else {
        expect(recovered).toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown' })
        expect(f.nativeRequest.mock.calls.filter(([name]) => name === 'turn/start')).toHaveLength(0)
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      f.events.close()
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
  it('allows the same operation after a proven pre-dispatch unavailable target recovers', async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-read-recover-'))
    const f = fixture(), storage = { root, namespace: 'desktop' }
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'recover-op',
      mode: 'start',
      params: { input: [{ type: 'text', text: 'synthetic', text_elements: [] }], model: 'model' },
    }
    try {
      f.setState('systemError')
      expect(await f.makeSuite(storage).send(args, 'source', async () => true)).toMatchObject({
        status: 'unavailable',
        reason: 'session-state-changed',
        dispatch: 'not-dispatched',
      })
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(0)
      f.setState('idle')
      expect(await f.makeSuite(storage).send(args, 'source', async () => true)).toMatchObject({ status: 'accepted' })
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    } finally {
      f.events.close()
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('auto-resumes a notLoaded thread on send(start) and keeps not-dispatched on pre-resume failure', async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-auto-resume-'))
    const f = fixture(), storage = { root, namespace: 'desktop' }
    const original = f.nativeRequest.getMockImplementation()!
    f.nativeRequest.mockImplementation(async (method, params, overrides) => {
      if (method === 'thread/resume') {
        f.setState('idle')
        return {
          thread: { id: params.threadId, status: { type: 'idle' } },
          modelProvider: 'configured',
          model: 'model',
        }
      }
      return await original(method, params, overrides)
    })
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'auto-resume-op',
      mode: 'start',
      params: { input: [{ type: 'text', text: 'hello unloaded', text_elements: [] }], model: 'model' },
    }
    try {
      f.setState('notLoaded')
      f.controller.prepareThreadResume.mockResolvedValueOnce({
        kind: 'reject' as never,
        reason: 'unavailable' as never,
      })
      expect(await f.makeSuite(storage).send(args, 'source', async () => true)).toMatchObject({
        status: 'unavailable',
        reason: 'provider-preparation-failed',
        dispatch: 'not-dispatched',
      })
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(0)

      // Retry same operationId once provider preparation is healthy -> auto-resumes and starts turn
      expect(await f.makeSuite(storage).send(args, 'source', async () => true)).toMatchObject({
        status: 'accepted',
        sessionId: 'target',
        turnId: 'new-turn',
      })
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume')).toHaveLength(1)
      expect(f.nativeRequest.mock.calls.find(([method]) => method === 'thread/resume')?.[1]).toEqual({
        threadId: 'target',
        excludeTurns: true,
      })
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
      expect(f.controller.completeThreadResume).toHaveBeenCalledWith({
        threadId: 'target',
        resumeToken: 'lease',
        succeeded: true,
      })
    } finally {
      f.events.close()
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['send', 'sendFresh'] as const)(
    'distinguishes a %s read or authority failure from a failed native write',
    async method => {
      const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-prewrite-'))
      const f = fixture(), storage = { root, namespace: 'desktop' }
      const args = {
        runtime: 'codex',
        sessionId: 'target',
        operationId: 'read-failure',
        mode: 'start',
        params: { input: [{ type: 'text', text: 'synthetic', text_elements: [] }] },
      }
      const original = f.nativeRequest.getMockImplementation()!
      try {
        f.nativeRequest.mockImplementation(async (name, params, overrides) => {
          if (name === 'thread/read') throw Error('synthetic-read-failure')
          return await original(name, params, overrides)
        })
        const readFailure = await f.makeSuite(storage)[method](args, 'source', async () => true)
        expect(readFailure).toMatchObject({ dispatch: 'not-dispatched' })
        expect(f.nativeRequest.mock.calls.filter(([name]) => name === 'turn/start')).toHaveLength(0)
        f.nativeRequest.mockImplementation(original)
        expect(await f.makeSuite(storage)[method](args, 'source', async () => true)).toMatchObject({
          status: 'accepted',
        })

        const authority = { ...args, operationId: 'authority-failure' }
        expect(
          await f.makeSuite(storage)[method](authority, 'source', async () => {
            throw Error('synthetic')
          }),
        )
          .toMatchObject({ status: 'unavailable', dispatch: 'not-dispatched' })
        expect(await f.makeSuite(storage)[method](authority, 'source', async () => true)).toMatchObject({
          status: 'accepted',
        })

        const unknown = { ...args, operationId: 'unknown-write' }
        f.nativeRequest.mockImplementation(async (name, params, overrides) => {
          if (name === 'turn/start') throw Error('synthetic-disconnect')
          return await original(name, params, overrides)
        })
        expect(await f.makeSuite(storage)[method](unknown, 'source', async () => true)).toMatchObject({
          status: 'reconciliation-required',
          reason: 'send-unconfirmed',
        })
        expect(await f.makeSuite(storage)[method](unknown, 'source', async () => true)).toMatchObject({
          status: 'reconciliation-required',
          repeated: true,
        })
        expect(f.nativeRequest.mock.calls.filter(([name]) => name === 'turn/start')).toHaveLength(3)
      } finally {
        f.events.close()
        await SessionOperationStore.waitForMaintenance()
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it('keeps start and steer operation identity across owners without replaying unknown or changed requests', async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-native-persist-'))
    const f = fixture(), storage = { root, namespace: 'desktop' }
    const start = {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'start-op',
      mode: 'start',
      params: { input: [{ type: 'text', text: 'synthetic', text_elements: [] }], model: 'model' },
    }
    const steer = { ...start, operationId: 'steer-op', mode: 'steer', turnId: 'turn' }
    try {
      expect(await f.makeSuite(storage).send(start, 'source', async () => true)).toMatchObject({ status: 'accepted' })
      expect(await f.makeSuite(storage).send(start, 'source', async () => true))
        .toMatchObject({ status: 'reconciliation-required', repeated: true })
      expect(await f.makeSuite(storage).send({ ...start, sessionId: 'other' }, 'source', async () => true))
        .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
      expect(
        await f.makeSuite(storage).send(
          { ...start, params: { ...start.params, model: 'other' } },
          'source',
          async () => true,
        ),
      )
        .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
      f.setState('active')
      expect(await f.makeSuite(storage).send(steer, 'source', async () => true)).toMatchObject({ status: 'accepted' })
      expect(await f.makeSuite(storage).send(steer, 'source', async () => true))
        .toMatchObject({ status: 'reconciliation-required', repeated: true })
      expect(await f.makeSuite(storage).send({ ...steer, turnId: 'other-turn' }, 'source', async () => true))
        .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
      f.setState('idle')
      const previous = f.nativeRequest.getMockImplementation()!
      f.nativeRequest.mockImplementation(async (method, params, overrides) => {
        if (method === 'turn/start') throw Error('synthetic-disconnect')
        return await previous(method, params, overrides)
      })
      const unknown = { ...start, operationId: 'unknown-op' }
      expect(await f.makeSuite(storage).send(unknown, 'source', async () => true))
        .toMatchObject({ status: 'reconciliation-required' })
      expect(await f.makeSuite(storage).send(unknown, 'source', async () => true))
        .toMatchObject({ status: 'reconciliation-required', repeated: true })
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(2)
      expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1)
    } finally {
      f.events.close()
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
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

  it('forwards native text and turn settings, marks delegated origin and never repeats an uncertain send', async () => {
    const f = fixture()
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'send-1',
      mode: 'start',
      params: {
        input: [{ type: 'text', text: 'hello', text_elements: [] }],
        model: 'model',
        effort: 'high',
        serviceTier: 'priority',
      },
    }
    const external = {
      ...args,
      operationId: 'external-image',
      params: {
        ...args.params,
        input: [{ type: 'image', url: 'https://example.test/image' }],
      },
    }
    expect(await f.suite.send(external, 'source', async () => true)).toMatchObject({
      status: 'rejected',
      reason: 'session-image-input-unsupported',
      dispatch: 'not-dispatched',
    })
    expect(f.nativeRequest.mock.calls.some(([method]) => method === 'turn/start')).toBe(false)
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

  it.each([
    ['CX-SEND-EXACT-AUTH', 'send-association-unavailable'],
    ['CX-SEND-PROVIDER', 'provider-state-unavailable'],
    ['CX-SEND-CONFIRM', 'provider-switch-unconfirmed'],
    ['CX-SEND-BUSY', 'provider-switch-in-progress'],
  ])('preserves the specific pre-dispatch refusal %s instead of reporting uncertain delivery', async (code, reason) => {
    const f = fixture()
    const native = f.nativeRequest.getMockImplementation()!
    f.nativeRequest.mockImplementation(async (method, params, overrides) =>
      method === 'turn/start' ? { cordisxSendRejected: code } : await native(method, params, overrides)
    )
    const args = {
      mode: 'start',
      runtime: 'codex',
      sessionId: 'target',
      operationId: 'op1',
      params: { input: [{ type: 'text', text: 'synthetic' }] },
    }
    const expected = { status: 'rejected', reason, code }
    expect(await f.suite.send(args, 'source', async () => true)).toEqual(expected)
    expect(await f.suite.send(args, 'source', async () => true)).toEqual({ ...expected, repeated: true })
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1)
    f.events.close()
  })

  it('keeps a bounded association diagnosis and rejects injected details', async () => {
    const { delegatedTurnRefusal } = await import('../packages/cli/src/launcher/session-turn-control.js')
    expect(delegatedTurnRefusal({
      cordisxSendRejected: 'CX-SEND-EXACT-AUTH',
      cordisxSendRejectedDetail: 'desktop-decision-unavailable',
    })).toMatchObject({ associationDetail: 'desktop-decision-unavailable' })
    expect(delegatedTurnRefusal({
      cordisxSendRejected: 'CX-SEND-EXACT-AUTH',
      cordisxSendRejectedDetail: 'synthetic sensitive content',
    })).not.toHaveProperty('associationDetail')
    expect(delegatedTurnRefusal({
      cordisxSendRejected: 'CX-SEND-PROVIDER',
      cordisxSendRejectedDetail: 'same-owner-or-provider-unavailable',
    })).toMatchObject({ reason: 'session-scope-or-provider-unavailable' })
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
  it('preserves allowlisted native failure reasons instead of masking them as native-session-operation-unavailable', async () => {
    const f = fixture()
    const baseImpl = f.nativeRequest.getMockImplementation()!
    for (
      const [index, error, expectedReason] of [
        [
          1,
          Object.assign(new Error('Native request rejected: thread-not-found'), { reason: 'thread-not-found' }),
          'thread-not-found',
        ],
        [
          2,
          Object.assign(new Error('Native request rejected: execution-settings-changed'), {
            reason: 'execution-settings-changed',
          }),
          'execution-settings-changed',
        ],
        [3, new Error('Native switch timed out'), 'native-request-timeout'],
        [4, new Error('Native intermediary unavailable'), 'native-intermediary-unavailable'],
        [5, new Error('unrecognized internal failure'), 'native-session-operation-unavailable'],
      ] as const
    ) {
      f.nativeRequest.mockImplementation(async (method, params, overrides) => {
        if (method === 'thread/resume') throw error
        return await baseImpl(method, params, overrides)
      })
      const outcome = await f.suite.manage(
        { runtime: 'codex', action: 'resume', sessionId: 'target', operationId: `resume-reason-${index}` },
        'source',
        async () => true,
      )
      expect(outcome).toMatchObject({ status: 'reconciliation-required', reason: expectedReason })
    }
    f.nativeRequest.mockImplementation(baseImpl)
    f.events.close()
  })

  it('defaults excludeTurns to true for manage resume and fork while preserving explicit values', async () => {
    const f = fixture()
    const baseImpl = f.nativeRequest.getMockImplementation()!
    f.nativeRequest.mockImplementation(async (method, params, overrides) => {
      if (method === 'thread/resume') {
        return {
          thread: { id: params.threadId, status: { type: 'idle' } },
          modelProvider: 'configured',
          model: 'model',
        }
      }
      return await baseImpl(method, params, overrides)
    })

    expect(
      await f.suite.manage(
        { runtime: 'codex', action: 'resume', sessionId: 'target', operationId: 'resume-default' },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.suite.manage(
        { runtime: 'codex', action: 'fork', sessionId: 'target', operationId: 'fork-default' },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.suite.manage(
        {
          runtime: 'codex',
          action: 'resume',
          sessionId: 'target',
          operationId: 'resume-explicit-false',
          params: { excludeTurns: false },
        },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.suite.manage(
        {
          runtime: 'codex',
          action: 'fork',
          sessionId: 'target',
          operationId: 'fork-explicit-false',
          params: { excludeTurns: false },
        },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.suite.manage(
        {
          runtime: 'codex',
          action: 'rename',
          sessionId: 'target',
          operationId: 'rename-no-exclude',
          params: { name: 'renamed' },
        },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })

    const resumeCalls = f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume')
    const forkCalls = f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/fork')
    const renameCall = f.nativeRequest.mock.calls.find(([method]) => method === 'thread/name/set')
    expect(resumeCalls.map(call => call[1])).toEqual([
      { threadId: 'target', excludeTurns: true },
      { threadId: 'target', excludeTurns: false },
    ])
    expect(forkCalls.map(call => call[1])).toEqual([
      { threadId: 'target', excludeTurns: true },
      { threadId: 'target', excludeTurns: false },
    ])
    expect(renameCall?.[1]).toEqual({ threadId: 'target', name: 'renamed' })
    f.events.close()
  })

  it('retries once without excludeTurns on legacy rejection and does not retry unrelated errors', async () => {
    const f = fixture()
    const baseImpl = f.nativeRequest.getMockImplementation()!
    const overridesExpected = { 'model_providers.configured': 'private' }
    let resumeAttempts = 0
    let forkAttempts = 0
    f.nativeRequest.mockImplementation(async (method, params, overrides) => {
      if (method === 'thread/resume') {
        resumeAttempts += 1
        if (resumeAttempts === 1) {
          throw new JsonLineRpcError('unknown field `excludeTurns`, expected one of `threadId`', -32602)
        }
        return {
          thread: { id: params.threadId, status: { type: 'idle' } },
          modelProvider: 'configured',
          model: 'model',
        }
      }
      if (method === 'thread/fork') {
        forkAttempts += 1
        if (forkAttempts === 1) {
          throw new JsonLineRpcError('invalid params: excludeTurns is not supported', -32602)
        }
        return { thread: { id: 'created' }, modelProvider: 'configured', model: 'model' }
      }
      return await baseImpl(method, params, overrides)
    })

    expect(
      await f.suite.manage(
        {
          runtime: 'codex',
          action: 'resume',
          sessionId: 'target',
          operationId: 'resume-legacy-retry',
          params: { excludeTurns: undefined },
        },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.suite.manage(
        { runtime: 'codex', action: 'fork', sessionId: 'target', operationId: 'fork-legacy-retry' },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'accepted' })

    const resumeCalls = f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume')
    const forkCalls = f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/fork')
    expect(resumeCalls).toHaveLength(2)
    expect(resumeCalls[0]?.[1]).toEqual({ threadId: 'target', excludeTurns: true })
    expect(resumeCalls[0]?.[2]).toEqual(overridesExpected)
    expect(resumeCalls[1]?.[1]).toEqual({ threadId: 'target' })
    expect('excludeTurns' in (resumeCalls[1]?.[1] ?? {})).toBe(false)
    expect(resumeCalls[1]?.[2]).toEqual(overridesExpected)

    expect(forkCalls).toHaveLength(2)
    expect(forkCalls[0]?.[1]).toEqual({ threadId: 'target', excludeTurns: true })
    expect(forkCalls[0]?.[2]).toEqual(overridesExpected)
    expect(forkCalls[1]?.[1]).toEqual({ threadId: 'target' })
    expect('excludeTurns' in (forkCalls[1]?.[1] ?? {})).toBe(false)
    expect(forkCalls[1]?.[2]).toEqual(overridesExpected)

    // Non-legacy rejection must not retry
    f.nativeRequest.mockImplementation(async (method, params, overrides) => {
      if (method === 'thread/resume') {
        throw new JsonLineRpcError('thread not found', -32600)
      }
      return await baseImpl(method, params, overrides)
    })
    const callsBefore = f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume').length
    expect(
      await f.suite.manage(
        { runtime: 'codex', action: 'resume', sessionId: 'target', operationId: 'resume-non-legacy' },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'reconciliation-required', reason: 'native-session-operation-unavailable' })
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume')).toHaveLength(callsBefore + 1)

    // Explicit excludeTurns: true must not retry even on legacy rejection
    f.nativeRequest.mockImplementation(async (method, params, overrides) => {
      if (method === 'thread/resume') {
        throw new JsonLineRpcError('unknown field `excludeTurns`', -32602)
      }
      return await baseImpl(method, params, overrides)
    })
    const callsBeforeExplicit = f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume').length
    expect(
      await f.suite.manage(
        {
          runtime: 'codex',
          action: 'resume',
          sessionId: 'target',
          operationId: 'resume-explicit-true-no-retry',
          params: { excludeTurns: true },
        },
        'source',
        async () => true,
      ),
    ).toMatchObject({ status: 'reconciliation-required', reason: 'native-session-operation-unavailable' })
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'thread/resume')).toHaveLength(
      callsBeforeExplicit + 1,
    )
    f.events.close()
  })
})
