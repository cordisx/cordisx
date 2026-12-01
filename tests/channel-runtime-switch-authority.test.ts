import { expect, it } from 'vitest'
import { identity } from '../packages/cli/src/launcher/channel-conversation-refs.js'
import {
  channelRuntimeSwitchAuthorized,
  channelRuntimeSwitchBlocksJob,
  channelRuntimeSwitchSourceSettled,
} from '../packages/cli/src/launcher/channel-runtime-switch-authority.js'

function fixture() {
  const account = { adapterId: 'feishu', accountId: 'account', tenantId: 'tenant' }
  const channel = { ...account, conversationId: 'chat', threadId: 'chat', kind: 'direct', semantics: 'conversation' }
  const event = { ...channel, eventId: 'event', messageId: 'message', actor: { ...account, userId: 'alice' } }
  const binding = {
    id: 'binding',
    channel,
    sessionId: 'source',
    profileId: 'profile',
    state: 'active',
    mode: 'deliver',
  }
  const intent = {
    id: 'switch',
    recordId: 'input',
    sourceBindingId: binding.id,
    sourceSessionId: binding.sessionId,
    sourceBindingFingerprint: identity(binding),
    sourceEventFingerprint: identity(event),
    requestKind: 'command',
    sourceTaskSettingsFingerprint: identity(null),
    policyRevision: 0,
    taskConfigRevision: 0,
    selection: { runtime: 'agy', providerId: 'provider', model: 'model', projectId: 'project' },
    state: 'queued',
    createdAt: 1,
  }
  const state: any = {
    policy: { enabled: true, rules: [], groups: [] },
    policyRevision: 0,
    taskConfigRevision: 0,
    taskConfig: {
      externalRuntimePermissions: 'runtime-managed',
      permissions: [{ effect: 'allow', fields: ['runtime', 'providerId', 'model', 'projectId'] }],
    },
    bindings: { binding },
    inputs: {
      input: {
        persisted: true,
        accepted: true,
        routed: true,
        sequence: 2,
        input: {
          contract: 'cordisx.channel-user-input/v1',
          schemaVersion: 1,
          role: 'user',
          source: { kind: 'channel', event },
        },
      },
    },
    jobs: {},
    taskSettings: {},
    runtimeSwitches: { switch: intent },
  }
  return { state, intent }
}

it('rechecks the authenticated input, binding, runtime consent and field grants', () => {
  const f = fixture()
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(true)
  f.state.taskConfig.permissions[0].fields = ['providerId', 'model', 'projectId']
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(false)
  f.state.taskConfig.permissions[0].fields.push('runtime')
  f.state.inputs.input.input.source.event.actor.userId = 'other'
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(false)
})

it('rejects a restored-looking grant after its revision changed during preparation', () => {
  const f = fixture()
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(true)
  f.state.taskConfigRevision++
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(false)
})

it('requires a persisted user message rather than a reaction or synthetic assistant input', () => {
  const f = fixture()
  f.state.inputs.input.input.role = 'assistant'
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(false)
  f.state.inputs.input.input.role = 'user'
  f.state.inputs.input.persisted = false
  expect(channelRuntimeSwitchAuthorized(f.state, f.intent as never)).toBe(false)
})

it('drains earlier work and holds later messages while a switch is unsettled', () => {
  const f = fixture()
  f.state.inputs.earlier = { sequence: 1 }
  f.state.inputs.later = { sequence: 3 }
  f.state.jobs.early = { id: 'early', recordId: 'earlier', bindingId: 'binding', sessionId: 'source', state: 'running' }
  f.state.jobs.late = { id: 'late', recordId: 'later', bindingId: 'binding', sessionId: 'source', state: 'queued' }
  expect(channelRuntimeSwitchSourceSettled(f.state, f.intent as never)).toBe(false)
  expect(channelRuntimeSwitchBlocksJob(f.state, f.state.jobs.late)).toBe(true)
  f.state.jobs.early.state = 'completed'
  expect(channelRuntimeSwitchSourceSettled(f.state, f.intent as never)).toBe(true)
  f.state.jobs.early.state = 'reconciliation-required'
  expect(channelRuntimeSwitchSourceSettled(f.state, f.intent as never)).toBe(false)
  f.state.runtimeSwitches.switch.state = 'failed'
  expect(channelRuntimeSwitchBlocksJob(f.state, f.state.jobs.late)).toBe(false)
})
