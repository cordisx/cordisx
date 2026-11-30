import { expect, it } from 'vitest'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import type { ChannelConversationState } from '../packages/cli/src/launcher/channel-conversation-store.js'
import {
  channelRuntimeHandoffHint,
  channelRuntimeHandoffInstruction,
} from '../packages/cli/src/launcher/channel-runtime-handoff-hint.js'
import {
  channelExternalAuthorityCurrent,
  channelExternalPromptFence,
} from '../packages/cli/src/launcher/channel-external-authority.js'
import {
  channelRuntimeHandoffProject,
  channelRuntimeHandoffSetup,
} from '../packages/cli/src/launcher/channel-runtime-handoff-project.js'
import { parseChannelTaskConfig } from '../packages/cli/src/launcher/channel-task-config.js'
import { a, channel, message } from './helpers/channel-conversation-fixture.js'

it('offers only a same-person direct-channel source reference for a new runtime', () => {
  const previous = message('old', 'private source text'), current = message('new', 'continue')
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    inputs: {
      old: { recordId: 'old', input: previous, sequence: 1, persisted: true, accepted: true, routed: true },
      current: { recordId: 'current', input: current, sequence: 2, persisted: true, accepted: true, routed: true },
    },
    jobs: {
      old: { id: 'old', recordId: 'old', autoCreate: true, sessionId: a, state: 'completed' },
      current: { id: 'current', recordId: 'current', autoCreate: true, state: 'dispatching' },
    },
    bindings: {},
  } as unknown as ChannelConversationState
  const event = current.source.event
  const hint = channelRuntimeHandoffHint(state, 'current', event, 'dsh')
  expect(hint).toEqual({ runtime: 'codex', sessionId: a, sequence: 1 })
  const instruction = channelRuntimeHandoffInstruction(hint!)
  expect(instruction).toContain(a)
  expect(instruction).toContain('channel_remote_history')
  expect(instruction).not.toContain('private source text')
  for (const stateAfterStop of ['failed', 'cancelled'] as const) {
    const stopped = structuredClone(state)
    stopped.jobs.old!.state = stateAfterStop
    expect(channelRuntimeHandoffHint(stopped, 'current', event, 'dsh')).toEqual(hint)
  }
  const active = structuredClone(state)
  active.bindings.other = { state: 'active', sessionId: a } as never
  expect(channelRuntimeHandoffHint(active, 'current', event, 'dsh')).toBeUndefined()
  const uncertain = structuredClone(state)
  uncertain.jobs.old!.state = 'reconciliation-required'
  expect(channelRuntimeHandoffHint(uncertain, 'current', event, 'dsh')).toBeUndefined()
  const otherUncertain = structuredClone(state)
  otherUncertain.jobs.other = { id: 'other', recordId: 'old', sessionId: a, state: 'reconciliation-required' } as never
  expect(channelRuntimeHandoffHint(otherUncertain, 'current', event, 'dsh')).toBeUndefined()
  const unrelated = structuredClone(state)
  unrelated.inputs.old!.input = message('old', 'private', channel('oc_other'))
  expect(channelRuntimeHandoffHint(unrelated, 'current', event, 'dsh')).toBeUndefined()
  const otherActor = structuredClone(state)
  otherActor.inputs.old!.input = {
    ...previous,
    source: {
      ...previous.source,
      event: {
        ...previous.source.event,
        actor: {
          ...previous.source.event.actor!,
          userId: 'other',
        },
      },
    },
  }
  expect(channelRuntimeHandoffHint(otherActor, 'current', event, 'dsh')).toBeUndefined()
  const group = structuredClone(state)
  const groupEvent = message('new', 'continue', channel('oc_one', 'group')).source.event
  group.inputs.current!.input = { ...current, source: { ...current.source, event: groupEvent } }
  expect(channelRuntimeHandoffHint(group, 'current', groupEvent, 'dsh')).toBeUndefined()
})

it('inherits a prior project only with field permission and unchanged project authority', async () => {
  const event = message('new', 'continue').source.event
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    taskConfig: parseChannelTaskConfig({
      permissions: [{ id: 'owner', effect: 'allow', userIds: ['alice'], fields: ['projectId'] }],
    }),
  } as unknown as ChannelConversationState
  let cwd = '/project'
  const configuration = {
    observedProjectForHandoff: async () => ({ projectId: 'project', cwd }),
    prepareProject: async () => ({ cwd: '/project' }),
  } as never
  const input = {
    state,
    event,
    hint: { runtime: 'codex' as const, sessionId: a, sequence: 1 },
    configuration,
    runtime: 'dsh' as const,
    providerId: 'provider',
    model: 'model',
  }
  expect(await channelRuntimeHandoffProject(input)).toEqual({ projectId: 'project', cwd: '/project' })
  cwd = '/changed'
  expect(await channelRuntimeHandoffProject(input)).toBeUndefined()
  cwd = '/project'
  state.taskSettings = { [a]: { revision: 1, settings: {}, application: 'unknown' } }
  expect(await channelRuntimeHandoffProject(input)).toBeUndefined()
  state.taskSettings = {}
  state.taskConfig = parseChannelTaskConfig({})
  expect(await channelRuntimeHandoffProject(input)).toBeUndefined()
})

it('withdraws the handoff hint if its source changes before the prompt', async () => {
  const previous = message('old', 'old'), current = message('new', 'continue')
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    policyRevision: 1,
    taskConfigRevision: 1,
    taskConfig: parseChannelTaskConfig({
      externalRuntimePermissions: 'runtime-managed',
      permissions: [{ id: 'owner', effect: 'allow', userIds: ['alice'], fields: ['projectId'] }],
    }),
    inputs: {
      old: { recordId: 'old', input: previous, sequence: 1, persisted: true, accepted: true, routed: true },
      current: { recordId: 'current', input: current, sequence: 2, persisted: true, accepted: true, routed: true },
    },
    jobs: {
      old: { id: 'old', recordId: 'old', autoCreate: true, sessionId: a, state: 'completed' },
      current: { id: 'current', recordId: 'current', autoCreate: true, state: 'dispatching' },
    },
    bindings: {},
  } as unknown as ChannelConversationState
  const event = current.source.event
  const hint = channelRuntimeHandoffHint(state, 'current', event, 'dsh')!
  const denied = structuredClone(state)
  denied.taskConfig = parseChannelTaskConfig({})
  let reads = 0
  expect(
    await channelRuntimeHandoffSetup({
      state: denied,
      operationId: 'current',
      event,
      runtime: 'dsh',
      providerId: 'provider',
      model: 'model',
      projectId: undefined,
      configuration: {
        observedProjectForHandoff: async () => {
          reads++
          return undefined
        },
      } as never,
    }),
  ).toEqual({ code: 'EXTERNAL_PROJECT_REQUIRED' })
  expect(reads).toBe(0)
  let sourceCwd = '/project'
  const fence = channelExternalPromptFence(
    { snapshot: () => state } as never,
    {
      execution: { defaults: async () => ({ settings: {} }) },
      configuration: {
        observedProjectForHandoff: async () => ({ projectId: 'project', cwd: sourceCwd }),
        prepareProject: async () => ({ cwd: '/project' }),
      },
    } as never,
    {} as never,
    {
      operationId: 'current',
      event,
      sessionId: undefined,
      project: { projectId: 'project', cwd: '/project' },
      creationOverrides: undefined,
      beforeDispatch: undefined,
      handoff: hint,
      runtime: 'dsh',
      inheritedProject: { projectId: 'project', cwd: '/project' },
      providerId: 'provider',
      model: 'model',
    },
  )
  const authority = await fence()
  expect(authority).toBeDefined()
  state.taskSettings = { [a]: { revision: 1, settings: {}, application: 'unknown' } }
  expect(channelExternalAuthorityCurrent(state, authority!)).toBe(false)
  state.taskSettings = {}
  sourceCwd = '/revoked-project'
  expect(await fence()).toBeUndefined()
  sourceCwd = '/project'
  state.jobs.old!.state = 'reconciliation-required'
  expect(await fence()).toBeUndefined()
})
