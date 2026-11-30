import { expect, it } from 'vitest'
import { channelAgentSessionAuthority } from '../packages/cli/src/launcher/channel-agent-session-authority.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { parseChannelTaskConfig } from '../packages/cli/src/launcher/channel-task-config.js'
import { eventThread } from '../packages/cli/src/launcher/channel-conversation-refs.js'
import { channel, message } from './helpers/channel-conversation-fixture.js'

it('binds delegated session authority to the live actor, channel and all selected fields', async () => {
  const event = message('event', 'task', channel('oc_one')).source.event
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    policyRevision: 1,
    taskConfigRevision: 2,
    taskConfig: parseChannelTaskConfig({
      externalRuntimePermissions: 'runtime-managed',
      permissions: [{
        id: 'owner',
        effect: 'allow',
        userIds: ['alice'],
        fields: ['runtime', 'providerId', 'model', 'projectId'],
        runtimeIds: ['dsh'],
      }],
    }),
    inputs: { event: { input: { source: { event } }, persisted: true, accepted: true, routed: true } },
    bindings: {
      one: { state: 'active', sessionId: 'chat', hostId: 'local', profileId: 'profile', channel: eventThread(event) },
    },
  }
  const metadata = { 'openai/threadId': 'chat', 'openai/turnId': 'turn' }
  let current: typeof event | undefined = event
  const agent = {
    caller: () => undefined,
    source: () => current,
    preparation: () => false,
  }
  const tasks = {
    isBound: () => true,
    read: async () => ({ application: 'applied', settings: { runtime: 'codex', projectId: 'project' } }),
  }
  const base = { store: { snapshot: () => state }, agent, tasks, metadata } as unknown as Omit<
    Parameters<typeof channelAgentSessionAuthority>[0],
    'value'
  >
  const resolve = await channelAgentSessionAuthority({ ...base, value: { action: 'resolve' } })
  expect(resolve).toMatchObject({ status: 'ok', threadId: 'chat', turnId: 'turn' })
  const selection = { runtime: 'dsh', providerId: 'provider', model: 'model', projectId: 'project' }
  const check = {
    action: 'check',
    owner: 'owner' in resolve ? resolve.owner : undefined,
    taskRevision: 2,
    policyRevision: 1,
    selection,
  }
  expect(await channelAgentSessionAuthority({ ...base, value: check })).toMatchObject({ status: 'ok' })
  const effortCheck = { ...check, selection: { ...selection, runtime: 'claude-code', effort: 'high' } }
  state.taskConfig = parseChannelTaskConfig({
    externalRuntimePermissions: 'runtime-managed',
    permissions: [{
      id: 'owner',
      effect: 'allow',
      userIds: ['alice'],
      fields: ['runtime', 'providerId', 'model', 'projectId'],
      runtimeIds: ['claude-code'],
    }],
  })
  expect(await channelAgentSessionAuthority({ ...base, value: effortCheck })).toMatchObject({
    code: 'CHANNEL_SESSION_SELECTION_DENIED',
  })
  state.taskConfig = parseChannelTaskConfig({
    externalRuntimePermissions: 'runtime-managed',
    permissions: [{
      id: 'owner',
      effect: 'allow',
      userIds: ['alice'],
      fields: ['runtime', 'providerId', 'model', 'projectId', 'effort'],
      runtimeIds: ['claude-code'],
    }],
  })
  expect(await channelAgentSessionAuthority({ ...base, value: effortCheck })).toMatchObject({ status: 'ok' })
  expect(
    await channelAgentSessionAuthority({ ...base, value: { ...check, selection: { ...selection, runtime: 'agy' } } }),
  )
    .toMatchObject({ code: 'CHANNEL_SESSION_SELECTION_DENIED' })
  state.taskConfig = parseChannelTaskConfig({
    externalRuntimePermissions: 'runtime-managed',
    permissions: [{ id: 'owner', effect: 'allow', userIds: ['alice'], fields: ['providerId', 'model', 'projectId'] }],
  })
  expect(await channelAgentSessionAuthority({ ...base, value: check })).toMatchObject({
    code: 'CHANNEL_SESSION_SELECTION_DENIED',
  })
  state.taskConfigRevision++
  expect(await channelAgentSessionAuthority({ ...base, value: check })).toMatchObject({
    code: 'CHANNEL_SESSION_AUTHORITY_CHANGED',
  })
  current = undefined
  expect(await channelAgentSessionAuthority({ ...base, value: { action: 'resolve' } }))
    .toMatchObject({ code: 'CHANNEL_SESSION_AUTHORITY_UNAVAILABLE' })
})

it('allows an unchanged Codex selection without external-runtime consent but still enforces explicit changes and denies', async () => {
  const event = message('event', 'task', channel('oc_one')).source.event
  const selection = { runtime: 'codex', providerId: 'provider', model: 'model', projectId: 'project' }
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    policyRevision: 1,
    taskConfigRevision: 2,
    taskConfig: parseChannelTaskConfig({ permissions: [] }),
    inputs: { event: { input: { source: { event } }, persisted: true, accepted: true, routed: true } },
    bindings: {
      one: { state: 'active', sessionId: 'chat', hostId: 'local', profileId: 'profile', channel: eventThread(event) },
    },
  }
  const agent = { caller: () => undefined, source: () => event, preparation: () => false }
  const tasks = {
    isBound: () => true,
    read: async () => ({ application: 'applied', revision: 0, settings: selection }),
  }
  const base = {
    store: { snapshot: () => state },
    agent,
    tasks,
    metadata: { 'openai/threadId': 'chat', 'openai/turnId': 'turn' },
  } as unknown as Omit<Parameters<typeof channelAgentSessionAuthority>[0], 'value'>
  const resolve = await channelAgentSessionAuthority({ ...base, value: { action: 'resolve', targetRuntime: 'codex' } })
  expect(resolve).toMatchObject({ status: 'ok' })
  const check = {
    action: 'check',
    targetRuntime: 'codex',
    owner: 'owner' in resolve ? resolve.owner : undefined,
    taskRevision: 2,
    policyRevision: 1,
    selectionRevision: 0,
    selection,
  }
  expect(await channelAgentSessionAuthority({ ...base, value: check })).toMatchObject({ status: 'ok' })
  expect(
    await channelAgentSessionAuthority({
      ...base,
      value: { ...check, selection: { ...selection, projectId: 'other' } },
    }),
  ).toMatchObject({ code: 'CHANNEL_SESSION_SELECTION_DENIED' })
  state.taskConfig = parseChannelTaskConfig({
    permissions: [{
      id: 'deny-model',
      effect: 'deny',
      userIds: ['alice'],
      fields: ['model'],
    }],
  })
  expect(await channelAgentSessionAuthority({ ...base, value: check }))
    .toMatchObject({ code: 'CHANNEL_SESSION_SELECTION_DENIED' })
})

it('requires runtime-managed consent and the actor’s runtime grant for an ACP source to create a Codex target', async () => {
  const event = message('event', 'task', channel('oc_one')).source.event
  const selection = { runtime: 'codex', providerId: 'provider', model: 'model', projectId: 'project' }
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    policyRevision: 1,
    taskConfigRevision: 2,
    taskConfig: parseChannelTaskConfig({ permissions: [] }),
    inputs: { event: { input: { source: { event } }, persisted: true, accepted: true, routed: true } },
    bindings: {
      one: { state: 'active', sessionId: 'chat', hostId: 'local', profileId: 'profile', channel: eventThread(event) },
    },
  }
  const base = {
    store: { snapshot: () => state },
    agent: { caller: () => undefined, source: () => event, preparation: () => false },
    tasks: {
      isBound: () => true,
      read: async () => ({ application: 'applied', revision: 1, settings: { ...selection, runtime: 'dsh' } }),
    },
    metadata: { 'openai/threadId': 'chat', 'openai/turnId': 'turn' },
  } as unknown as Omit<Parameters<typeof channelAgentSessionAuthority>[0], 'value'>
  const resolve = () => channelAgentSessionAuthority({ ...base, value: { action: 'resolve', targetRuntime: 'codex' } })
  expect(await resolve()).toMatchObject({ status: 'rejected' })
  state.taskConfig = parseChannelTaskConfig({ externalRuntimePermissions: 'runtime-managed', permissions: [] })
  const origin = await resolve()
  expect(origin).toMatchObject({ status: 'ok' })
  const check = {
    action: 'check',
    targetRuntime: 'codex',
    owner: 'owner' in origin ? origin.owner : undefined,
    taskRevision: 2,
    policyRevision: 1,
    selectionRevision: 1,
    selection,
  }
  expect(await channelAgentSessionAuthority({ ...base, value: check }))
    .toMatchObject({ code: 'CHANNEL_SESSION_SELECTION_DENIED' })
  state.taskConfig = parseChannelTaskConfig({
    externalRuntimePermissions: 'runtime-managed',
    permissions: [{ id: 'owner', effect: 'allow', userIds: ['alice'], fields: ['runtime'], runtimeIds: ['codex'] }],
  })
  expect(await channelAgentSessionAuthority({ ...base, value: check })).toMatchObject({ status: 'ok' })
  state.taskConfig = parseChannelTaskConfig({ permissions: [] })
  expect(await resolve()).toMatchObject({ status: 'rejected' })
})
