import { expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { runConfiguredChannelCommand } from '../packages/cli/src/cli/channel-configured-command.js'
import { configuredChannelManagementToolHandler } from '../packages/cli/src/cli/channel-consumer-composition.js'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { prepareChannelRuntimeDestination } from '../packages/cli/src/launcher/channel-runtime-switch-prepare.js'
import { headlessSessionToolCall } from '../packages/cli/src/launcher/headless-session-dynamic-tools.js'
import { identity as channelIdentity } from '../packages/cli/src/launcher/channel-conversation-refs.js'
import { a, channel, fixture, message, settle } from './helpers/channel-conversation-fixture.js'

const target = 'cx-acp-00000000-0000-4000-8000-000000000001'

async function setup() {
  const f = await fixture(undefined, false)
  await f.consumer.policySet({ enabled: true, autoReply: false }, 0)
  await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
  await f.consumer.taskSettings.call('task-config-set', {
    config: {
      externalRuntimePermissions: 'runtime-managed',
      permissions: [{
        id: 'alice',
        effect: 'allow',
        userIds: ['alice'],
        fields: ['runtime', 'providerId', 'model', 'projectId'],
      }],
    },
    expectedRevision: 0,
  })
  const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
  const reactions: string[] = []
  ;(f.access as any).feedbackReact = vi.fn(async (_event, emoji) => {
    reactions.push(emoji)
    return { reactionId: emoji, emojiType: emoji }
  })
  ;(f.access as any).feedbackRemove = vi.fn(async () => ({ removed: true }))
  const native = {
    ...f.native,
    idle: vi.fn(async () => true),
    modelOperation: vi.fn(async () => ({
      providers: [{
        providerId: 'service',
        models: [{ id: 'gemini-neon', label: 'Gemini Neon' }],
      }],
    })),
    taskSelection: vi.fn(async () => ({ providerId: 'old', model: 'old', projectId: 'project' })),
    projects: vi.fn(async () => [{ projectId: 'project', name: 'source-project' }]),
    validateTaskConfiguration: vi.fn(async () => {}),
    prepareRuntimeSwitch: vi.fn(async (input: any) => {
      expect(input.current(store.snapshot())).toBe(true)
      expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
      expect(reactions).not.toContain('DONE')
      return { state: 'prepared' as const, sessionId: target }
    }),
    start: vi.fn(
      async (
        _id,
        _message,
        sessionId,
        _signal,
        _reply,
        _context,
        _selection,
        _overrides,
        _continuation,
        _history,
        _handoff,
        allowed,
      ) => {
        expect(f.consumer.bindings()[0]?.sessionId).toBe(target)
        expect(await allowed()).toBe(true)
        return { state: 'running' as const, sessionId, turnId: 'target-turn' }
      },
    ),
    hasPreparation: () => false,
    isPreparing: () => false,
  }
  f.consumer.setNativeExtras(() => native as never)
  return { ...f, store, native, reactions }
}

it('routes a quoted command through preparation, binding, handoff and success reaction', async () => {
  const f = await setup()
  await f.consumer.receive('switch-command', message('switch-command', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
  })
  await vi.waitFor(() => expect(f.reactions).toContain('DONE'))
  expect(f.native.prepareRuntimeSwitch).toHaveBeenCalledOnce()
  expect(f.native.start).toHaveBeenCalledOnce()
  expect(f.consumer.bindings()[0]?.sessionId).toBe(target)
  const prompt = f.native.start.mock.calls[0]![1]
  expect(prompt.content[0].text).toContain(`Source session: ${a}`)
  const event = message('switch-command').source.event
  expect(f.consumer.runtimeSwitchStatus(event)).toMatchObject({ status: 'ok', state: 'applied', runtime: 'agy' })
  expect(f.consumer.runtimeSwitchStatus({ ...event, actor: { ...event.actor!, userId: 'bob' } }))
    .toEqual({ status: 'not-found' })
})

it('does not silently send a saved checkpoint to the new model service', async () => {
  const f = await setup()
  await f.store.mutate(state => {
    state.continuations[a] = {
      checkpoint: {
        threadId: a,
        goal: 'private-checkpoint-marker',
        constraints: 'constraints',
        completed: 'completed',
        remaining: 'remaining',
        history: 'history',
        continueAtIdle: false,
        revision: 1,
      },
    }
  })
  await f.consumer.receive('no-checkpoint', message('no-checkpoint', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
  })
  const prompt = f.native.start.mock.calls[0]![1].content[0].text
  expect(prompt).not.toContain('private-checkpoint-marker')
  expect(prompt).toContain('No task summary was supplied')
  expect(prompt).toContain('authorized Channel history')
})

it('lets the target use the scoped headless tool to read the sender’s confirmed prior reply', async () => {
  const f = await setup()
  await f.consumer.policySet({ enabled: true, autoReply: true }, 1)
  f.native.start.mockImplementationOnce(async (_id, _message, sessionId) => ({
    state: 'running',
    sessionId,
    turnId: 'prior-turn',
  }))
  f.native.completion.mockResolvedValue({ state: 'completed', text: 'Confirmed earlier answer' } as never)
  await f.consumer.receive('previous', message('previous', 'What was completed?'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.recordId === 'previous' && job.state === 'completed'))
      .toBe(true)
  })
  const previous = Object.values(f.store.snapshot().jobs).find(job => job.recordId === 'previous')!
  const previousEvent = f.store.snapshot().inputs.previous!.input.source.event
  const expectedDelivery = `delivery:${channelIdentity([previous.id, previousEvent])}`
  Object.assign(f.runtime, {
    confirmedDeliveryTexts: vi.fn((requests: { id: string }[]) =>
      requests.map(request =>
        request.id === expectedDelivery ? { text: 'Confirmed earlier answer', truncated: false } : undefined
      )
    ),
  })
  f.native.completion.mockImplementation(async sessionId =>
    sessionId === target
      ? { state: 'running' } as never
      : { state: 'completed', text: 'Confirmed earlier answer' } as never
  )
  const switching = message('history-switch', '/runtime agy --model "Gemini Neon"')
  await f.consumer.receive('history-switch', switching)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
  })
  Object.assign(f.native, { sourceFor: (session: string) => session === target ? switching.source.event : undefined })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    const result = await headlessSessionToolCall(
      {
        tool: 'channel_runtime_switch_history',
        threadId: target,
        turnId: 'target-turn',
        arguments: { limit: 8 },
      },
      async () => ({ status: 'unavailable' }),
      (operation, value, metadata) => tools.call(operation, value, metadata),
    )
    expect(result).toMatchObject({ success: true })
    expect(JSON.stringify(result)).toContain('What was completed?')
    expect(JSON.stringify(result)).toContain('Confirmed earlier answer')
    expect(JSON.stringify(result)).toContain('confirmed-channel-exchanges')
    expect(f.native.start.mock.calls.at(-1)?.[1].content[0].text).toContain('/runtime agy')
  } finally {
    tools.dispose()
  }
})

it('reserves the switch and consumes its command in the same durable update', async () => {
  const f = await setup()
  let resume!: () => void
  const gate = new Promise<void>(resolve => {
    resume = resolve
  })
  const catalog = f.native.modelOperation.getMockImplementation()!
  f.native.modelOperation.mockImplementationOnce(async (...args) => {
    await gate
    return await catalog(...args)
  })
  await f.consumer.receive('atomic', message('atomic', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(() => expect(f.native.modelOperation).toHaveBeenCalledOnce())
  const pending = f.store.snapshot()
  expect(pending.inputs.atomic?.accepted).toBe(true)
  expect(pending.inputs.atomic?.routed).toBe(false)
  expect(Object.values(pending.runtimeSwitches ?? {})).toHaveLength(0)
  resume()
  await vi.waitFor(async () => {
    await settle(f.consumer)
    const state = f.store.snapshot()
    expect(state.inputs.atomic?.routed).toBe(true)
    expect(Object.values(state.runtimeSwitches ?? {})[0]?.state).toBe('applied')
  })
})

it('holds the source write fence while preparing a target and releases it afterwards', async () => {
  const f = await setup(), releaseSource = vi.fn(async () => true)
  const lease = vi.fn(async () => ({ state: 'acquired' as const, releaseSource }))
  Object.assign(f.native, { logicalMigrationLease: lease })
  const prepare = f.native.prepareRuntimeSwitch.getMockImplementation()!
  f.native.prepareRuntimeSwitch.mockImplementationOnce(async input => {
    expect(f.consumer.isNativeSourceMigrating(a)).toBe(true)
    expect(() => f.consumer.enterNativeSourceOperation('turn/start', { threadId: a })).toThrow('CONTINUATION_PENDING')
    return await prepare(input)
  })
  await f.consumer.receive('fenced', message('fenced', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
  })
  expect(lease).toHaveBeenCalledOnce()
  expect(releaseSource).toHaveBeenCalledOnce()
  expect(f.consumer.isNativeSourceMigrating(a)).toBe(false)
})

it('does not retry when acquiring the native source fence has an uncertain result', async () => {
  const f = await setup(),
    lease = vi.fn(async () => {
      throw new Error('disconnected')
    })
  Object.assign(f.native, { logicalMigrationLease: lease })
  await f.consumer.receive('fence-unknown', message('fence-unknown', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
      state: 'unknown',
      code: 'NATIVE_SOURCE_FENCE_UNCERTAIN',
    })
  })
  await settle(f.consumer)
  expect(lease).toHaveBeenCalledOnce()
  expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
  expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
})

it('retains the original binding and reports failure when target preparation fails', async () => {
  const f = await setup()
  f.native.prepareRuntimeSwitch.mockResolvedValueOnce({ state: 'failed', code: 'MODEL_SERVICE_UNAVAILABLE' } as never)
  await f.consumer.receive('switch-failed', message('switch-failed', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('failed')
  })
  await vi.waitFor(() => expect(f.reactions).toContain('CrossMark'))
  expect(f.reactions).not.toContain('DONE')
  expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
  expect(f.native.start).not.toHaveBeenCalled()
})

it('shows a failure reaction when a command names an unavailable model', async () => {
  const f = await setup()
  await f.consumer.receive('bad-model', message('bad-model', '/runtime agy --model missing'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(f.reactions).toContain('CrossMark')
  })
  expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
  expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
})

it('accepts a natural-language switch only from the bound Agent and waits for the source turn', async () => {
  const f = await setup()
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('natural', '我要切换到 agy 和 Gemini Neon 来干活')
  await f.consumer.receive('natural', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (token: string) =>
      token === 'current'
        ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' }
        : undefined,
  })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    const result = await tools.call('runtime-switch', {
      settings: { runtime: 'agy', model: 'Gemini Neon' },
      summary: '已完成准备，还需继续任务。',
    }, { 'cordisx/channelContext': 'current' })
    expect(result).toMatchObject({ status: 'accepted', state: 'queued' })
    await settle(f.consumer)
    expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
    })
    expect(f.native.start.mock.calls[0]![1].content[0].text).toContain('已完成准备，还需继续任务。')
  } finally {
    tools.dispose()
  }
})

it.each([
  ['the agent provides the ID', { runtime: 'agy', model: 'Gemini Neon', projectId: 'headless-123' }],
  ['the agent supplies the visible name', { runtime: 'agy', model: 'Gemini Neon', projectId: 'alpha-repo' }],
  ['the agent omits the ID', { runtime: 'agy', model: 'Gemini Neon' }],
  ['the agent supplies the source project', { runtime: 'agy', model: 'Gemini Neon', projectId: 'project' }],
])('switches to the uniquely named project when %s', async (_description, settings) => {
  const f = await setup()
  f.native.projects.mockResolvedValue([{ projectId: 'headless-123', name: 'alpha-repo' }])
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('named-project', '请切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续工作')
  await f.consumer.receive('named-project', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (token: string) =>
      token === 'current'
        ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' }
        : undefined,
  })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    expect(
      await tools.call('runtime-switch', { settings }, { 'cordisx/channelContext': 'current' }),
    ).toMatchObject({ status: 'accepted' })
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
        state: 'applied',
        selection: { projectId: 'headless-123' },
      })
    })
    expect(f.native.projects.mock.calls.length).toBeGreaterThanOrEqual(3)
  } finally {
    tools.dispose()
  }
})

it.each([
  ['without a project field', { runtime: 'agy', model: 'Gemini Neon' }],
  ['with the display name', { runtime: 'agy', model: 'Gemini Neon', projectId: 'alpha-repo' }],
])('does not let a unique project name bypass the actor’s project grant %s', async (_description, settings) => {
  const f = await setup()
  await f.store.mutate(state => {
    state.taskConfig = {
      ...state.taskConfig,
      permissions: [{ id: 'alice', effect: 'allow', userIds: ['alice'], fields: ['runtime', 'providerId', 'model'] }],
    }
  })
  f.native.projects.mockResolvedValue([{ projectId: 'headless-123', name: 'alpha-repo' }])
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('named-project-denied', '切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续')
  await f.consumer.receive('named-project-denied', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (token: string) =>
      token === 'current' ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' } : undefined,
  })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    expect(
      await tools.call('runtime-switch', { settings }, { 'cordisx/channelContext': 'current' }),
    ).toMatchObject({ status: 'rejected', code: 'RUNTIME_SWITCH_PERMISSION_DENIED' })
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})).toHaveLength(0)
    expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
  } finally {
    tools.dispose()
  }
})

it('fails before target creation if a named project becomes ambiguous while the source turn runs', async () => {
  const f = await setup()
  f.native.projects.mockResolvedValue([{ projectId: 'headless-123', name: 'alpha-repo' }])
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('named-project-changed', '请切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续工作')
  await f.consumer.receive('named-project-changed', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (token: string) =>
      token === 'current'
        ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' }
        : undefined,
  })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    expect(
      await tools.call('runtime-switch', {
        settings: { runtime: 'agy', model: 'Gemini Neon', projectId: 'headless-123' },
      }, { 'cordisx/channelContext': 'current' }),
    ).toMatchObject({ status: 'accepted' })
    f.native.projects.mockResolvedValue([
      { projectId: 'headless-123', name: 'alpha-repo' },
      { projectId: 'headless-456', name: 'alpha-repo' },
    ])
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
        state: 'failed',
        code: 'EXPLICIT_PROJECT_SELECTION_REQUIRED',
      })
    })
    expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
    expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
  } finally {
    tools.dispose()
  }
})

it('retains an uncertain prepared target if the named project changes before binding', async () => {
  const f = await setup()
  f.native.projects.mockResolvedValue([{ projectId: 'headless-123', name: 'alpha-repo' }])
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('named-project-prepared', '切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续')
  await f.consumer.receive('named-project-prepared', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (token: string) =>
      token === 'current' ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' } : undefined,
  })
  f.native.prepareRuntimeSwitch.mockImplementationOnce(async () => {
    f.native.projects.mockResolvedValue([
      { projectId: 'headless-123', name: 'alpha-repo' },
      { projectId: 'headless-456', name: 'alpha-repo' },
    ])
    return { state: 'prepared', sessionId: target }
  })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    await tools.call('runtime-switch', {
      settings: { runtime: 'agy', model: 'Gemini Neon', projectId: 'headless-123' },
    }, { 'cordisx/channelContext': 'current' })
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
        state: 'unknown',
        code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED',
        targetSessionId: target,
      })
    })
    expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
    expect(f.native.start).not.toHaveBeenCalled()
  } finally {
    tools.dispose()
  }
})

it.each(['before-prompt', 'after-dispatch'] as const)(
  'keeps the target uncertain when named-project authority changes %s',
  async phase => {
    const f = await setup()
    f.native.projects.mockResolvedValue([{ projectId: 'headless-123', name: 'alpha-repo' }])
    f.native.completion.mockResolvedValue({ state: 'running' } as never)
    const incoming = message('named-project-prompt', '切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续')
    await f.consumer.receive('named-project-prompt', incoming)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running'))
        .toBe(true)
    })
    Object.assign(f.native, {
      sourceFor: () => incoming.source.event,
      contextFor: (token: string) =>
        token === 'current' ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' } : undefined,
    })
    f.native.prepareRuntimeSwitch.mockResolvedValueOnce({
      state: 'prepared',
      sessionId: target,
      authority: async () => true,
    } as never)
    let dispatched = false
    f.native.start.mockImplementationOnce(async (
      _id,
      _message,
      sessionId,
      _signal,
      _reply,
      _context,
      _selection,
      _overrides,
      _continuation,
      _history,
      _handoff,
      allowed,
    ) => {
      const makeAmbiguous = () =>
        f.native.projects.mockResolvedValue([
          { projectId: 'headless-123', name: 'alpha-repo' },
          { projectId: 'headless-456', name: 'alpha-repo' },
        ])
      if (phase === 'before-prompt') makeAmbiguous()
      if (!await allowed()) return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
      dispatched = true
      makeAmbiguous()
      return { state: 'running', sessionId, turnId: 'target-turn' }
    })
    const tools = new ChannelConversationTools(() => f.access, f.consumer)
    try {
      await tools.call('runtime-switch', {
        settings: { runtime: 'agy', model: 'Gemini Neon', projectId: 'headless-123' },
      }, { 'cordisx/channelContext': 'current' })
      f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
      await vi.waitFor(async () => {
        await settle(f.consumer)
        expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
          state: 'unknown',
          targetSessionId: target,
          ...(phase === 'after-dispatch' ? { targetTurnId: 'target-turn' } : {}),
        })
      })
      expect(dispatched).toBe(phase === 'after-dispatch')
      expect(Object.values(f.store.snapshot().jobs).some(job => job.state === 'reconciliation-required')).toBe(true)
      expect(f.native.prepareRuntimeSwitch).toHaveBeenCalledOnce()
    } finally {
      tools.dispose()
    }
  },
)

it('accepts an external-to-Codex request with an explicit project ID and no further question', async () => {
  const f = await setup()
  const source = 'cx-acp-00000000-0000-4000-8000-000000000002', codexTarget = 'codex-target'
  await f.store.mutate(state => {
    Object.values(state.bindings)[0]!.sessionId = source
  })
  f.native.projects.mockResolvedValue([{ projectId: 'headless-123', name: 'alpha-repo' }])
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message(
    'explicit-project-no-question',
    '请切换回 Codex，使用 Gemini Neon，在项目 ID headless-123 继续；按照已授权的权限工作，不需要询问。',
  )
  await f.consumer.receive('explicit-project-no-question', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === source && job.state === 'running'))
      .toBe(true)
  })
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (token: string) =>
      token === 'current' ? { source: incoming.source.event, threadId: source, turnId: 'turn-1' } : undefined,
  })
  f.native.prepareRuntimeSwitch.mockResolvedValueOnce({ state: 'prepared', sessionId: codexTarget })
  f.native.start.mockImplementationOnce(async (
    _id,
    _message,
    sessionId,
    _signal,
    _reply,
    _context,
    _selection,
    _overrides,
    _continuation,
    _history,
    _handoff,
    allowed,
  ) => {
    expect(await allowed()).toBe(true)
    return { state: 'running', sessionId, turnId: 'target-turn' }
  })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    expect(
      await tools.call('runtime-switch', {
        settings: { runtime: 'codex', model: 'Gemini Neon', projectId: 'headless-123' },
      }, { 'cordisx/channelContext': 'current' }),
    ).toMatchObject({ status: 'accepted' })
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
        state: 'applied',
        selection: { projectId: 'headless-123' },
        targetSessionId: codexTarget,
      })
    })
  } finally {
    tools.dispose()
  }
})

it('accepts a natural-language switch through the headless native dynamic-tool entry', async () => {
  const f = await setup()
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('headless-natural', '我要切换到 agy 和 Gemini Neon 来干活')
  await f.consumer.receive('headless-natural', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  Object.assign(f.native, { sourceFor: () => incoming.source.event })
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  try {
    const result = await headlessSessionToolCall(
      {
        tool: 'channel_runtime_switch',
        threadId: a,
        turnId: 'turn-1',
        arguments: { settings: { runtime: 'agy', model: 'Gemini Neon' }, summary: '继续已开始的工作。' },
      },
      async () => ({ status: 'unavailable' }),
      (operation, value, metadata) => tools.call(operation, value, metadata),
    )
    expect(result).toMatchObject({ success: true })
    expect(JSON.stringify(result)).toContain('accepted')
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
    })
  } finally {
    tools.dispose()
  }
})

it('accepts a scoped natural-language switch through the configured CLI and management RPC', async () => {
  const f = await setup()
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  const incoming = message('cli-natural', '我要切换到 agy 和 Gemini Neon 来干活')
  await f.consumer.receive('cli-natural', incoming)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.sessionId === a && job.state === 'running')).toBe(
      true,
    )
  })
  const token = 'a'.repeat(48)
  Object.assign(f.native, {
    sourceFor: () => incoming.source.event,
    contextFor: (value: string) =>
      value === token ? { source: incoming.source.event, threadId: a, turnId: 'turn-1' } : undefined,
  })
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-switch-cli-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const tools = new ChannelConversationTools(() => f.access, f.consumer)
  const channel = configuredChannelManagementToolHandler(tools).channel!
  const identity = await processStartIdentity(process.pid)
  const server = await startPluginManagementRpcServer({
    homeDir: root,
    appId: 'codex',
    profileId: 'default',
    configPath,
    generation: 'fixture-launch',
    processStartedAt: identity!,
    service: {} as PluginManagementService,
    channel,
  })
  const oldHome = process.env.CORDISX_HOME, oldThread = process.env.CODEX_THREAD_ID
  process.env.CORDISX_HOME = root
  process.env.CODEX_THREAD_ID = a
  try {
    const lines: string[] = []
    const run = (operation: string, value: unknown, scope?: string) =>
      runConfiguredChannelCommand([
        operation,
        '--profile',
        'default',
        ...(scope ? ['--context', scope] : []),
        '--input',
        JSON.stringify(value),
      ], line => lines.push(line))
    const input = { settings: { runtime: 'agy', model: 'Gemini Neon' }, summary: '继续已开始的工作。' }
    await expect(run('runtime-switch', input)).rejects.toThrow('CHANNEL_OPERATION_REJECTED')
    await expect(run('runtime-switch', input, 'b'.repeat(48))).rejects.toThrow('CHANNEL_OPERATION_REJECTED')
    await run('runtime-switch', input, token)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ status: 'accepted', state: 'queued' })
    await run('runtime-switch-status', {}, token)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ status: 'ok', state: 'queued', runtime: 'agy' })
    expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
    f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
    })
    Object.assign(f.runtime, { confirmedDeliveryTexts: vi.fn(() => []) })
    Object.assign(f.native, {
      sourceFor: () => incoming.source.event,
      contextFor: (value: string) =>
        value === token ? { source: incoming.source.event, threadId: target, turnId: 'target-turn' } : undefined,
    })
    process.env.CODEX_THREAD_ID = target
    await expect(run('runtime-switch-history', {})).rejects.toThrow('CHANNEL_OPERATION_REJECTED')
    await run('runtime-switch-history', { limit: 8 }, token)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ status: 'ok', sourceSessionId: a, historyComplete: false })
  } finally {
    if (oldHome === undefined) delete process.env.CORDISX_HOME
    else process.env.CORDISX_HOME = oldHome
    if (oldThread === undefined) delete process.env.CODEX_THREAD_ID
    else process.env.CODEX_THREAD_ID = oldThread
    await server.close()
    tools.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps later messages queued during the handoff and moves them to the new binding', async () => {
  const f = await setup()
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  await f.consumer.receive('before', message('before', 'earlier work'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.recordId === 'before' && job.state === 'running'))
      .toBe(true)
  })
  await f.consumer.receive('switch-wait', message('switch-wait', '/runtime agy --model "Gemini Neon"'))
  await f.consumer.receive('after', message('after', 'later work'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).find(job => job.recordId === 'after')?.state).toBe('queued')
  })
  expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
  f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('applied')
  })
  expect(Object.values(f.store.snapshot().jobs).find(job => job.recordId === 'after')?.sessionId).toBe(target)
})

it('honors a revoked runtime grant while an earlier turn is finishing', async () => {
  const f = await setup()
  f.native.completion.mockResolvedValue({ state: 'running' } as never)
  await f.consumer.receive('prior', message('prior', 'earlier work'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().jobs).some(job => job.recordId === 'prior' && job.state === 'running'))
      .toBe(true)
  })
  await f.consumer.receive('revoked', message('revoked', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('queued')
  })
  await f.store.mutate(state => {
    state.taskConfig = { ...state.taskConfig, permissions: [] }
  })
  f.native.completion.mockResolvedValue({ state: 'completed', text: 'ready' } as never)
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('failed')
  })
  expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
  expect(f.native.prepareRuntimeSwitch).not.toHaveBeenCalled()
})

it('does not replay or reconcile an uncertain target dispatch as ordinary work', async () => {
  const f = await setup()
  f.native.start.mockResolvedValueOnce({
    state: 'reconciliation-required',
    sessionId: target,
    code: 'NATIVE_EFFECT_UNCERTAIN',
  } as never)
  await f.consumer.receive('unknown', message('unknown', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('unknown')
  })
  await settle(f.consumer)
  await settle(f.consumer)
  expect(f.native.start).toHaveBeenCalledOnce()
  expect(f.native.reconcile).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(f.reactions).toContain('OneSecond'))
  expect(f.reactions).not.toContain('DONE')
})

it('does not attach a prepared target when the user grant is revoked during preparation', async () => {
  const f = await setup()
  f.native.prepareRuntimeSwitch.mockImplementationOnce(async () => {
    await f.store.mutate(state => {
      state.taskConfig = { ...state.taskConfig, permissions: [] }
    })
    return { state: 'prepared', sessionId: target }
  })
  await f.consumer.receive('revoke-inflight', message('revoke-inflight', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('unknown')
  })
  expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
  expect(f.native.start).not.toHaveBeenCalled()
  expect(f.reactions).not.toContain('DONE')
})

it('restores the source binding if the target turn definitively fails before dispatch', async () => {
  const f = await setup()
  f.native.start.mockResolvedValueOnce({ state: 'failed', code: 'EXTERNAL_RUNTIME_UNAVAILABLE' } as never)
  await f.consumer.receive('target-refused', message('target-refused', '/runtime agy --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]?.state).toBe('failed')
  })
  expect(f.consumer.bindings()[0]?.sessionId).toBe(a)
  expect(f.reactions).not.toContain('DONE')
})

it.each(
  [
    ['profile', 'before-install', false],
    ['channel', 'before-install', false],
    ['profile', 'before-prompt', false],
    ['channel', 'before-prompt', false],
    ['profile', 'before-prompt', true],
    ['channel', 'before-prompt', true],
    ['profile', 'after-dispatch', false],
    ['channel', 'after-dispatch', false],
  ] as const,
)('keeps the created full-access target unknown when %s authorization changes %s', async (kind, phase, restore) => {
  const f = await setup()
  const source = 'cx-acp-00000000-0000-4000-8000-000000000002', preparedTarget = a
  await f.store.mutate(state => {
    Object.values(state.bindings)[0]!.sessionId = source
  })
  let revision = 0
  let defaults: Record<string, unknown> = { execution: 'full-access', approval: 'never', networkAccess: true }
  let dispatched = false
  const revoke = async () => {
    if (kind === 'profile') {
      const original = defaults
      defaults = { execution: 'workspace-write' }
      revision++
      if (restore) {
        defaults = original
        revision++
      }
    } else {
      await f.store.mutate(state => {
        const original = state.creationDefaults.settings
        state.creationDefaults = {
          revision: state.creationDefaults.revision + 1,
          settings: restore ? original : { execution: 'workspace-write' },
        }
      })
    }
  }
  const execution = {
    defaults: async () => ({ revision, settings: defaults }),
    read: () => undefined,
    set: async (_host: string, _id: string, settings: unknown) => ({ override: settings }),
    recordModelSelection: async () => {},
  }
  const bridge = {
    prepareChannelSession: async (request: { fullAccessProject?: boolean }, allowed: () => Promise<boolean>) => {
      expect(request.fullAccessProject).toBe(true)
      expect(await allowed()).toBe(true)
      return { state: 'prepared' as const, sessionId: preparedTarget }
    },
  }
  f.native.prepareRuntimeSwitch.mockImplementationOnce(async args => {
    const result = await prepareChannelRuntimeDestination(
      f.native as never,
      {
        execution,
        configuration: { prepareProject: async () => ({ cwd: '/project' }) },
        bridge: () => bridge,
      } as never,
      undefined,
      {
        ...args,
        selection: { ...args.selection, runtime: 'codex', projectId: 'project' },
      },
    )
    expect(result.state).toBe('prepared')
    if (phase === 'before-install') await revoke()
    return result
  })
  f.native.start.mockImplementationOnce(
    async (
      _id,
      _message,
      sessionId,
      _signal,
      _reply,
      _context,
      _selection,
      _overrides,
      _continuation,
      _history,
      _handoff,
      allowed,
    ) => {
      if (phase !== 'after-dispatch') await revoke()
      if (!await allowed()) return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
      dispatched = true
      if (phase === 'after-dispatch') await revoke()
      return { state: 'running', sessionId, turnId: 'target-turn' }
    },
  )
  await f.consumer.receive('revoke-full', message('revoke-full', '/runtime codex --model "Gemini Neon"'))
  await vi.waitFor(async () => {
    await settle(f.consumer)
    expect(Object.values(f.store.snapshot().runtimeSwitches ?? {})[0]).toMatchObject({
      state: 'unknown',
      ...(phase === 'after-dispatch' ? { targetTurnId: 'target-turn' } : { code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }),
      targetSessionId: preparedTarget,
    })
  })
  expect(dispatched).toBe(phase === 'after-dispatch')
  expect(f.native.start).toHaveBeenCalledTimes(phase === 'before-install' ? 0 : 1)
  if (phase !== 'before-install') {
    expect(Object.values(f.store.snapshot().jobs).some(job => job.state === 'reconciliation-required')).toBe(true)
  }
  await settle(f.consumer)
  expect(f.native.prepareRuntimeSwitch).toHaveBeenCalledOnce()
})
