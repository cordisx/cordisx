import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChannelAcpSessions } from '../packages/cli/src/launcher/channel-acp-sessions.js'
import { ChannelAcpWorker } from '../packages/cli/src/launcher/channel-acp-worker.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { channelExternalTaskRead } from '../packages/cli/src/launcher/channel-external-platform.js'

afterEach(() => vi.restoreAllMocks())

it.each(['unchanged', 'credential', 'gateway'] as const)(
  'reuses a prepared managed worker only when its %s connection is unchanged',
  async change => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-managed-reuse-'))
    const store = await ChannelConversationStore.open(path.join(root, 'state.json'))
    const releases: ReturnType<typeof vi.fn>[] = []
    const workers: { close: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }[] = []
    const start = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () => {
      const worker = { close: vi.fn(async () => {}), resume: vi.fn(async () => {}) }
      workers.push(worker)
      return {
        ...worker,
        create: async () => 'native-session',
        transport: {
          request: async () => ({ stopReason: 'end_turn' }),
          notify: async () => {},
          closed: new Promise<void>(() => {}),
        },
      } as unknown as ChannelAcpWorker
    })
    const connect = vi.fn(async () => {
      const dispose = vi.fn()
      releases.push(dispose)
      return {
        baseUrl: `http://127.0.0.1:${change === 'gateway' && releases.length > 1 ? 12346 : 12345}/v1`,
        headers: {
          authorization: `Bearer synthetic-${change === 'credential' && releases.length > 1 ? 'rotated' : 'original'}`,
        },
        protocols: ['openai-responses'],
        dispose,
      }
    })
    const sessions = new ChannelAcpSessions({
      store,
      config: async () => createDefaultHomeConfig(),
      env: {},
      managed: id => id === 'managed',
      connect,
      onDispatch: () => {},
    })
    try {
      const prepared = await sessions.prepareSwitch({
        operationId: 'handoff',
        runtime: 'dsh',
        providerId: 'managed',
        model: 'model',
        cwd: root,
        projectId: 'project',
        allowed: async () => true,
        current: () => true,
        signal: new AbortController().signal,
      })
      expect(prepared.state).toBe('prepared')
      const sent = await sessions.start({
        operationId: 'handoff',
        sessionId: prepared.sessionId,
        cwd: root,
        prompt: 'hello',
      })
      expect(sent.state).toBe('running')
      await vi.waitFor(() => expect(sessions.completion(sent.sessionId!, sent.turnId!, false).state).toBe('completed'))
      expect(start).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 2)
      expect(workers[0]!.close).toHaveBeenCalledTimes(change === 'unchanged' ? 0 : 1)
      expect(releases[0]).toHaveBeenCalledTimes(change === 'unchanged' ? 0 : 1)
      expect(releases[1]).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0)
    } finally {
      await sessions.close()
      await store.close()
      await rm(root, { recursive: true, force: true })
    }
    expect(releases.every(dispose => dispose.mock.calls.length === 1)).toBe(true)
  },
)

it('keeps an explicit Claude effort through selection and cold resume', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-claude-effort-'))
  const file = path.join(root, 'state.json')
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'fixture',
      kind: 'model-service' as const,
      displayName: 'Fixture',
      baseUrl: 'https://fixture.example/v1',
      apiKeyEnv: 'KEY',
      protocols: ['anthropic-messages' as const],
      models: { claude: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'synthetic', enabled: true }],
  }
  const resume = vi.fn(async () => {})
  const start = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () =>
    ({
      create: async () => 'native-session',
      resume,
      close: async () => {},
      transport: {
        request: async () => ({ stopReason: 'end_turn' }),
        notify: async () => {},
        closed: new Promise<void>(() => {}),
      },
    }) as unknown as ChannelAcpWorker
  )
  let store = await ChannelConversationStore.open(file)
  let sessions = new ChannelAcpSessions({ store, config: async () => config, env: {}, onDispatch: () => {} })
  try {
    const first = await sessions.start({
      operationId: 'first-effort',
      runtime: 'claude-code',
      providerId: 'fixture',
      model: 'model',
      effort: 'high',
      cwd: root,
      prompt: 'first',
    })
    await vi.waitFor(() => expect(sessions.completion(first.sessionId!, first.turnId!, false).state).toBe('completed'))
    expect(start.mock.calls.at(-1)?.[0].effort).toBe('high')
    expect(store.snapshot().schemaVersion).toBe(5)
    expect(await sessions.select(first.sessionId!, { providerId: 'fixture', model: 'model', effort: 'low' }))
      .toMatchObject({ status: 'selected', application: 'applied' })
    expect(start.mock.calls.at(-1)?.[0].effort).toBe('low')
    await sessions.close()
    await store.close()
    store = await ChannelConversationStore.open(file)
    sessions = new ChannelAcpSessions({ store, config: async () => config, env: {}, onDispatch: () => {} })
    const second = await sessions.start({
      operationId: 'second-effort',
      sessionId: first.sessionId,
      cwd: root,
      prompt: 'next',
    })
    expect(second.state).toBe('running')
    expect(start.mock.calls.at(-1)?.[0].effort).toBe('low')
    expect(sessions.selection(first.sessionId!)?.effort).toBe('low')
    expect(resume).toHaveBeenCalledTimes(2)
    await vi.waitFor(() =>
      expect(sessions.completion(second.sessionId!, second.turnId!, false).state).toBe('completed')
    )
  } finally {
    await sessions.close()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('retains an AGY session data identity after the CordisX home path changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-move-'))
  const file = path.join(root, 'state.json')
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'fixture',
      kind: 'model-service' as const,
      displayName: 'Fixture',
      baseUrl: 'https://example.test',
      apiKeyEnv: 'KEY',
      protocols: ['google-generative-ai' as const],
      models: { shared: ['model'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'synthetic', enabled: true }],
  }
  const resume = vi.fn(async () => {})
  const start = vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async () =>
    ({
      create: async () => 'native-session',
      resume,
      close: async () => {},
      transport: {
        request: async () => ({ stopReason: 'end_turn' }),
        notify: async () => {},
        closed: new Promise<void>(() => {}),
      },
    }) as unknown as ChannelAcpWorker
  )
  let store = await ChannelConversationStore.open(file)
  let sessions = new ChannelAcpSessions({
    store,
    config: async () => config,
    env: {},
    agyAppDataDir: 'original-profile',
    onDispatch: () => {},
  })
  try {
    const first = await sessions.start({
      operationId: 'first',
      runtime: 'agy',
      providerId: 'fixture',
      model: 'model',
      cwd: root,
      prompt: 'first',
    })
    await vi.waitFor(() => expect(sessions.completion(first.sessionId!, first.turnId!, false).state).toBe('completed'))
    await sessions.close()
    await store.close()
    store = await ChannelConversationStore.open(file)
    sessions = new ChannelAcpSessions({
      store,
      config: async () => config,
      env: {},
      agyAppDataDir: 'relocated-profile',
      onDispatch: () => {},
    })
    expect(await sessions.resume(first.sessionId!, async () => false)).toEqual({ status: 'unavailable' })
    expect(resume).not.toHaveBeenCalled()
    expect(await sessions.resume(first.sessionId!, async () => true)).toEqual({ status: 'ready' })
    expect(resume).toHaveBeenCalledOnce()
    const second = await sessions.start({
      operationId: 'second',
      sessionId: first.sessionId,
      cwd: root,
      prompt: 'continue',
    })
    expect(second.state).toBe('running')
    expect(start.mock.calls.at(-1)?.[0].agyAppDataDir).toBe('original-profile')
    expect(resume).toHaveBeenCalledOnce()
    await vi.waitFor(() =>
      expect(sessions.completion(second.sessionId!, second.turnId!, false).state).toBe('completed')
    )
  } finally {
    await sessions.close()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-acp-session-'))
  const file = path.join(root, 'state.json')
  const store = await ChannelConversationStore.open(file)
  const config = {
    ...createDefaultHomeConfig(),
    providers: [{
      id: 'fixture',
      kind: 'model-service' as const,
      displayName: 'Fixture',
      baseUrl: 'https://fixture.example/v1',
      apiKeyEnv: 'KEY',
      protocols: ['openai-completions' as const],
      models: { shared: ['model', 'model-2'] },
    }],
    environmentVariables: [{ name: 'KEY', value: 'PRIVATE_TEST_KEY', enabled: true }],
  }
  let resolve!: (value: { stopReason: string }) => void
  let reject!: (error: Error) => void
  const prompt = new Promise<{ stopReason: string }>((yes, no) => {
    resolve = yes
    reject = no
  })
  const request = vi.fn(() => prompt)
  let handlers: Parameters<typeof ChannelAcpWorker.start>[0]['handlers'] | undefined
  const close = vi.fn(async () => {})
  const worker = {
    create: vi.fn(async () => 'native-session'),
    resume: vi.fn(async () => {}),
    close,
    transport: { request, notify: vi.fn(async () => {}), closed: new Promise<void>(() => {}) },
  } as unknown as ChannelAcpWorker
  vi.spyOn(ChannelAcpWorker, 'start').mockImplementation(async input => {
    handlers = input.handlers
    return worker
  })
  const dispatched = vi.fn()
  const sessions = new ChannelAcpSessions({ store, config: async () => config, env: {}, onDispatch: dispatched })
  const start = () =>
    sessions.start({
      operationId: 'operation',
      runtime: 'dsh',
      providerId: 'fixture',
      model: 'model',
      cwd: root,
      prompt: 'hello',
    })
  return {
    root,
    file,
    store,
    sessions,
    worker,
    request,
    dispatched,
    start,
    resolve,
    reject,
    get handlers() {
      return handlers!
    },
  }
}

it('prepares an ACP destination without sending a prompt and reuses it for the handoff', async () => {
  const f = await fixture()
  try {
    const prepared = await f.sessions.prepareSwitch({
      operationId: 'handoff',
      runtime: 'dsh',
      providerId: 'fixture',
      model: 'model',
      cwd: f.root,
      projectId: 'project',
      allowed: async () => true,
      current: () => true,
      signal: new AbortController().signal,
    })
    expect(prepared.state).toBe('prepared')
    expect(f.request).not.toHaveBeenCalled()
    expect(f.store.snapshot().externalSessions?.[prepared.sessionId!]).toMatchObject({ state: 'ready' })
    const started = await f.sessions.start({
      operationId: 'handoff',
      sessionId: prepared.sessionId,
      cwd: f.root,
      prompt: 'continue the task',
    })
    expect(started).toMatchObject({ state: 'running', sessionId: prepared.sessionId })
    expect(f.request).toHaveBeenCalledOnce()
    f.resolve({ stopReason: 'end_turn' })
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('does not prompt or retry when authority changes during ACP session creation', async () => {
  const f = await fixture()
  let allowed = true
  vi.mocked(f.worker.create).mockImplementationOnce(async () => {
    allowed = false
    return 'native-session'
  })
  try {
    const prepared = await f.sessions.prepareSwitch({
      operationId: 'revoked-handoff',
      runtime: 'dsh',
      providerId: 'fixture',
      model: 'model',
      cwd: f.root,
      projectId: 'project',
      allowed: async () => allowed,
      current: () => allowed,
      signal: new AbortController().signal,
    })
    expect(prepared.state).toBe('unknown')
    expect(f.store.snapshot().externalSessions?.[prepared.sessionId!]?.state).toBe('unknown')
    expect(f.request).not.toHaveBeenCalled()
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('records a turn before dispatch, stores only its final segment, and refuses duplicate operations', async () => {
  const f = await fixture()
  try {
    const started = await f.start()
    expect(started.state).toBe('running')
    const sessionId = started.sessionId!, turnId = started.turnId!
    expect(f.store.snapshot().externalTurns?.[turnId]).toMatchObject({ state: 'dispatching', operationId: 'operation' })
    expect(f.dispatched).toHaveBeenCalledWith('operation', sessionId, turnId)
    f.handlers.update({
      sessionId: 'native-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'intermediate' } },
    })
    f.handlers.update({
      sessionId: 'native-session',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Tool' },
    })
    f.handlers.update({
      sessionId: 'native-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final' } },
    })
    f.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(f.sessions.completion(sessionId, turnId, true)).toEqual({ state: 'completed', text: 'final' })
    )
    expect(await readFile(f.file, 'utf8')).not.toContain('PRIVATE_TEST_KEY')
    const duplicate = await f.sessions.start({ operationId: 'operation', sessionId, cwd: f.root, prompt: 'duplicate' })
    expect(duplicate.state).not.toBe('running')
    expect(f.request).toHaveBeenCalledTimes(1)
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('interrupts only the authorized active turn and waits for the runtime confirmation', async () => {
  const f = await fixture()
  try {
    const started = await f.start()
    const sessionId = started.sessionId!, turnId = started.turnId!
    expect(await f.sessions.interrupt(sessionId, 'another-turn', () => true)).toEqual({ status: 'unavailable' })
    expect(await f.sessions.interrupt(sessionId, turnId, () => false)).toEqual({ status: 'unavailable' })
    expect(f.worker.transport.notify).not.toHaveBeenCalled()
    f.handlers.update({
      sessionId: 'native-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial answer' } },
    })
    const stopping = f.sessions.interrupt(sessionId, turnId, () => true)
    expect(f.worker.transport.notify).toHaveBeenCalledWith('session/cancel', { sessionId: 'native-session' })
    expect(await f.sessions.interrupt(sessionId, turnId, () => true)).toEqual({ status: 'unavailable' })
    f.resolve({ stopReason: 'cancelled' })
    expect(await stopping).toEqual({ status: 'interrupted', turnId })
    expect(f.sessions.completion(sessionId, turnId, false)).toEqual({ state: 'failed', code: 'CANCELLED' })
    const restored = JSON.parse(await readFile(f.file, 'utf8')) as ReturnType<typeof f.store.snapshot>
    expect(channelExternalTaskRead(restored, { providerId: 'fixture', remoteSessionId: sessionId })?.turns)
      .toMatchObject([{
        id: turnId,
        state: 'interrupted',
        items: [{ kind: 'assistant-message', text: 'partial answer' }],
      }])
  } finally {
    f.resolve({ stopReason: 'cancelled' })
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('does not claim an interruption when the runtime finishes normally', async () => {
  const f = await fixture()
  try {
    const started = await f.start()
    const stopping = f.sessions.interrupt(started.sessionId!, started.turnId!, () => true)
    f.resolve({ stopReason: 'end_turn' })
    expect(await stopping).toEqual({ status: 'unknown' })
    expect(f.sessions.completion(started.sessionId!, started.turnId!, false)).toEqual({ state: 'completed' })
    expect(f.worker.transport.notify).toHaveBeenCalledOnce()
  } finally {
    f.resolve({ stopReason: 'end_turn' })
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it.each([true, false])('checks native image support before dispatch: %s', async supported => {
  const f = await fixture()
  ;(f.worker as unknown as { supportsImageInput: () => boolean }).supportsImageInput = () => supported
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'cHJpdmF0ZS1pbWFnZQ==' }
  try {
    const started = await f.sessions.start({
      operationId: 'image-operation',
      runtime: 'dsh',
      providerId: 'fixture',
      model: 'model',
      cwd: f.root,
      prompt: 'describe',
      images: [image],
    })
    if (supported) {
      expect(started.state).toBe('running')
      expect(f.request).toHaveBeenCalledWith('session/prompt', {
        sessionId: 'native-session',
        prompt: [{ type: 'text', text: 'describe' }, image],
      })
      f.resolve({ stopReason: 'end_turn' })
      await vi.waitFor(() =>
        expect(f.sessions.completion(started.sessionId!, started.turnId!, false).state).toBe('completed')
      )
      expect(await readFile(f.file, 'utf8')).not.toContain(image.data)
    } else {
      expect(started).toMatchObject({ state: 'failed', code: 'EXTERNAL_IMAGE_INPUT_UNAVAILABLE' })
      expect(f.dispatched).not.toHaveBeenCalled()
      expect(f.request).not.toHaveBeenCalled()
    }
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('keeps a lost native result uncertain and does not dispatch another message to that session', async () => {
  const f = await fixture()
  try {
    const started = await f.start()
    const sessionId = started.sessionId!, turnId = started.turnId!
    f.handlers.update({
      sessionId: 'native-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial before disconnect' } },
    })
    f.reject(new Error('connection lost'))
    await vi.waitFor(() => expect(f.sessions.completion(sessionId, turnId, false).state).toBe('uncertain'))
    expect(channelExternalTaskRead(f.store.snapshot(), { providerId: 'fixture', remoteSessionId: sessionId })?.turns)
      .toMatchObject([{
        id: turnId,
        state: 'unknown',
        items: [{ kind: 'assistant-message', text: 'partial before disconnect' }],
      }])
    const next = await f.sessions.start({ operationId: 'next', sessionId, cwd: f.root, prompt: 'continue' })
    expect(next.state).toBe('failed')
    expect(f.request).toHaveBeenCalledTimes(1)
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('does not send a prompt when the persisted session selection changes before dispatch', async () => {
  const f = await fixture()
  try {
    const started = await f.start()
    f.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(f.sessions.completion(started.sessionId!, started.turnId!, false).state).toBe('completed')
    )
    await f.store.mutate(state => {
      state.taskConfig = { ...state.taskConfig, externalRuntimePermissions: 'runtime-managed' }
    })
    let fences = 0
    const result = await f.sessions.start({
      operationId: 'changed-session',
      sessionId: started.sessionId,
      cwd: f.root,
      prompt: 'continue',
      beforePrompt: async () => {
        if (++fences === 3) {
          await f.store.mutate(state => {
            state.externalSessions![started.sessionId!]!.model = 'model-2'
          })
        }
        const state = f.store.snapshot()
        return { revision: state.taskConfigRevision, policyRevision: state.policyRevision }
      },
    })
    expect(result).toMatchObject({ state: 'failed', code: 'EXTERNAL_AUTHORITY_CHANGED' })
    expect(f.request).toHaveBeenCalledOnce()
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('does not invoke the runtime when the client authorization is revoked at dispatch', async () => {
  const f = await fixture()
  try {
    const first = await f.start()
    f.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(f.sessions.completion(first.sessionId!, first.turnId!, false).state).toBe('completed')
    )
    const result = await f.sessions.start({
      operationId: 'revoked',
      sessionId: first.sessionId,
      cwd: f.root,
      prompt: 'must not run',
      beforeDispatch: () => false,
    })
    expect(result).toMatchObject({ state: 'failed', code: 'EXTERNAL_AUTHORITY_CHANGED' })
    expect(f.request).toHaveBeenCalledOnce()
    expect(Object.values(f.store.snapshot().externalTurns ?? {}).find(turn => turn.operationId === 'revoked'))
      .toMatchObject({ state: 'failed', code: 'EXTERNAL_AUTHORITY_CHANGED' })
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('reports a setup failure before dispatch without inventing an uncertain turn', async () => {
  const f = await fixture()
  try {
    vi.mocked(ChannelAcpWorker.start).mockRejectedValueOnce(new Error('ACP_MCP_HTTP_UNSUPPORTED'))
    expect(await f.start()).toEqual({ state: 'failed', code: 'ACP_MCP_HTTP_UNSUPPORTED' })
    expect(f.dispatched).not.toHaveBeenCalled()
    expect(Object.values(f.store.snapshot().externalTurns ?? {})).toHaveLength(0)
    expect(Object.values(f.store.snapshot().externalSessions ?? {})[0]).toMatchObject({ state: 'unknown' })
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

it('rechecks Channel authority after starting the replacement worker and before resuming a session', async () => {
  const f = await fixture()
  try {
    const started = await f.start()
    f.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(f.sessions.completion(started.sessionId!, started.turnId!, false).state).toBe('completed')
    )
    const fence = vi.fn(async () => {
      expect(f.sessions.selection(started.sessionId!)?.model).toBe('model')
      return fence.mock.calls.length === 1
    })
    const selected = await f.sessions.select(started.sessionId!, { providerId: 'fixture', model: 'model-2' }, fence)
    expect(selected).toEqual({ status: 'rejected', reason: 'selection-busy' })
    expect(fence).toHaveBeenCalledTimes(2)
    expect(f.worker.resume).not.toHaveBeenCalled()
    expect(f.sessions.record(started.sessionId!)).toMatchObject({ state: 'ready', model: 'model' })
  } finally {
    await f.sessions.close()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})
