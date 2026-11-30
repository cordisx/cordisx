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
