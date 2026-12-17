import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChannelEventRef, ChannelUserInput } from '@cordisx/channel-runtime'
import {
  channelConversationPolicyV1,
  channelConversationPolicyV2,
  mergeLegacyChannelPolicy,
  parseChannelConversationPolicy,
  resolveChannelDispatchMode,
} from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import {
  canSendToChannelCoordinatorTask,
  resolveChannelTaskRole,
  resolveChannelTaskSender,
  validateChannelTaskRuntimeAndProject,
} from '../packages/cli/src/launcher/channel-task-roles.js'

const ACCOUNT = { adapterId: 'feishu', accountId: 'cli_test', tenantId: 't1' }
const GROUP_CHANNEL = {
  ...ACCOUNT,
  conversationId: 'oc_group_1',
  kind: 'group' as const,
  threadId: 'oc_group_1',
  semantics: 'conversation' as const,
}

function makeEvent(userId: string, overrides: Partial<ChannelEventRef> = {}): ChannelEventRef {
  return {
    ...GROUP_CHANNEL,
    eventId: `evt_${userId}`,
    messageId: `om_${userId}`,
    actor: { ...ACCOUNT, userId },
    ...overrides,
  }
}

function makeInput(recordId: string, userId: string, overrides: Partial<ChannelEventRef> = {}): ChannelUserInput {
  return {
    contract: 'cordisx.channel-user-input/v1',
    schemaVersion: 1,
    role: 'user',
    content: [{ type: 'text', text: `hello from ${userId}` }],
    source: {
      kind: 'channel',
      event: makeEvent(userId, { eventId: recordId, messageId: `om_${recordId}`, ...overrides }),
    },
    receivedAt: '2026-12-17T00:00:00Z',
  }
}

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('channel policy dispatchMode & coordinator role policies', () => {
  it('defaults to direct mode and strips new fields in V1/V2 readbacks', () => {
    const policy = parseChannelConversationPolicy({
      enabled: true,
      dispatchMode: 'coordinator',
      dispatchModes: [
        { ...ACCOUNT, conversationId: 'oc_direct_only', kinds: ['group'], mode: 'direct' },
      ],
      groups: [
        { id: 'ops', name: 'Ops', members: [{ ...ACCOUNT, userId: 'ou_ops' }] },
      ],
      coordinator: {
        defaultRuntime: 'codex',
        defaultProviderId: 'openai-main',
        defaultModel: 'gpt-5',
        rolePolicies: [
          {
            id: 'ops-role',
            roleName: 'operator',
            userGroupIds: ['ops'],
            executionTier: 'full-access',
            approvalPolicy: 'on-request',
            allowedRuntimes: ['codex', 'claude-code'],
            allowedProjectIds: ['proj-a'],
          },
        ],
      },
    })

    expect(resolveChannelDispatchMode(policy, makeEvent('ou_any'))).toBe('coordinator')
    expect(resolveChannelDispatchMode(policy, makeEvent('ou_any', { conversationId: 'oc_direct_only' }))).toBe('direct')
    expect(resolveChannelDispatchMode(parseChannelConversationPolicy({ enabled: true }), makeEvent('ou_any'))).toBe(
      'direct',
    )

    const v1 = channelConversationPolicyV1(policy) as Record<string, unknown>
    const v2 = channelConversationPolicyV2(policy) as Record<string, unknown>
    expect(v1.dispatchMode).toBeUndefined()
    expect(v1.dispatchModes).toBeUndefined()
    expect(v1.coordinator).toBeUndefined()
    expect(v2.dispatchMode).toBeUndefined()
    expect(v2.dispatchModes).toBeUndefined()
    expect(v2.coordinator).toBeUndefined()

    const merged = mergeLegacyChannelPolicy(policy, parseChannelConversationPolicy({ enabled: true }))
    expect(merged.dispatchMode).toBe('coordinator')
    expect(merged.dispatchModes).toHaveLength(1)
    expect(merged.coordinator?.defaultRuntime).toBe('codex')
  })

  it('rejects overlapping dispatchMode rules at equal specificity', () => {
    expect(() =>
      parseChannelConversationPolicy({
        enabled: true,
        dispatchModes: [
          { adapterId: 'feishu', kinds: ['group'], mode: 'coordinator' },
          { adapterId: 'feishu', kinds: ['group'], mode: 'direct' },
        ],
      })
    ).toThrow('AMBIGUOUS_DISPATCH_SCOPE')
  })

  it('resolves safe default roles (admin -> workspace-write, non-admin -> read-only)', () => {
    const policy = parseChannelConversationPolicy({
      enabled: true,
      dispatchMode: 'coordinator',
      rules: [
        { id: 'admin-cmd', action: 'command', effect: 'allow', userIds: ['ou_admin'] },
        { id: 'dispatch-all', action: 'dispatch', effect: 'allow' },
      ],
    })

    const adminRole = resolveChannelTaskRole(policy, makeEvent('ou_admin'), 'Alice Admin')
    expect(adminRole).toMatchObject({
      userId: 'ou_admin',
      displayName: 'Alice Admin',
      resolvedRole: 'admin',
      isAdmin: true,
      executionTier: 'workspace-write',
      approvalPolicy: 'on-request',
    })

    const memberRole = resolveChannelTaskRole(policy, makeEvent('ou_member'), 'Bob Member')
    expect(memberRole).toMatchObject({
      userId: 'ou_member',
      displayName: 'Bob Member',
      resolvedRole: 'member',
      isAdmin: false,
      executionTier: 'read-only',
      approvalPolicy: 'on-request',
    })
  })

  it('applies explicit rolePolicies precedence (userIds > userGroupIds > default)', () => {
    const policy = parseChannelConversationPolicy({
      enabled: true,
      dispatchMode: 'coordinator',
      groups: [
        { id: 'devs', name: 'Devs', members: [{ ...ACCOUNT, userId: 'ou_dev' }, { ...ACCOUNT, userId: 'ou_lead' }] },
      ],
      coordinator: {
        rolePolicies: [
          {
            roleName: 'guest',
            default: true,
            executionTier: 'read-only',
            approvalPolicy: 'untrusted',
            allowedRuntimes: ['aiden'],
          },
          {
            roleName: 'developer',
            userGroupIds: ['devs'],
            executionTier: 'workspace-write',
            approvalPolicy: 'on-request',
            allowedRuntimes: ['codex', 'claude-code'],
            allowedProjectIds: ['repo-1'],
          },
          {
            roleName: 'lead',
            userIds: ['ou_lead'],
            executionTier: 'full-access',
            approvalPolicy: 'never',
          },
        ],
      },
    })

    expect(resolveChannelTaskRole(policy, makeEvent('ou_lead'))).toMatchObject({
      resolvedRole: 'lead',
      executionTier: 'full-access',
      approvalPolicy: 'never',
    })
    const devRole = resolveChannelTaskRole(policy, makeEvent('ou_dev'))
    expect(devRole).toMatchObject({
      resolvedRole: 'developer',
      executionTier: 'workspace-write',
      approvalPolicy: 'on-request',
    })
    expect(validateChannelTaskRuntimeAndProject(devRole, 'codex', 'repo-1')).toEqual({ allowed: true })
    const runtimeDenied = validateChannelTaskRuntimeAndProject(devRole, 'aiden')
    expect(runtimeDenied).toMatchObject({
      allowed: false,
      code: 'TASK_RUNTIME_DENIED',
    })
    if (!runtimeDenied.allowed) expect(runtimeDenied.message).toContain('Allowed runtimes: codex, claude-code')
    const projectDenied = validateChannelTaskRuntimeAndProject(devRole, 'codex', 'repo-2')
    expect(projectDenied).toMatchObject({
      allowed: false,
      code: 'TASK_PROJECT_DENIED',
    })
    if (!projectDenied.allowed) expect(projectDenied.message).toContain('Allowed projects: repo-1')
    expect(resolveChannelTaskRole(policy, makeEvent('ou_stranger'))).toMatchObject({
      resolvedRole: 'guest',
      executionTier: 'read-only',
      approvalPolicy: 'untrusted',
    })
  })

  it('resolves triggering sender strictly from Host-verified store inputs and enforces send/steer boundary', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chtask-roles-'))
    tempDirs.push(dir)
    const store = await ChannelConversationStore.open(path.join(dir, 'store.json'))
    await store.mutate(state => {
      state.policy = parseChannelConversationPolicy({
        enabled: true,
        dispatchMode: 'coordinator',
        rules: [
          { id: 'admin-cmd', action: 'command', effect: 'allow', userIds: ['ou_admin'] },
          { id: 'dispatch-allow', action: 'dispatch', effect: 'allow', userIds: ['ou_admin', 'ou_member'] },
        ],
      })
      state.inputs['rec_admin'] = {
        recordId: 'rec_admin',
        input: makeInput('rec_admin', 'ou_admin'),
        mentionedBot: true,
        sequence: 1,
        persisted: true,
        addressing: { mentions: [], senderName: 'Admin Alice' },
        accepted: true,
        routed: true,
      }
      state.inputs['rec_member'] = {
        recordId: 'rec_member',
        input: makeInput('rec_member', 'ou_member'),
        mentionedBot: true,
        sequence: 2,
        persisted: true,
        addressing: { mentions: [], senderName: 'Member Bob' },
        accepted: true,
        routed: true,
      }
      state.inputs['rec_other_group'] = {
        recordId: 'rec_other_group',
        input: makeInput('rec_other_group', 'ou_admin', { conversationId: 'oc_other_group' }),
        mentionedBot: true,
        sequence: 3,
        persisted: true,
        accepted: true,
        routed: true,
      }
      state.inputs['rec_denied'] = {
        recordId: 'rec_denied',
        input: makeInput('rec_denied', 'ou_blocked'),
        mentionedBot: true,
        sequence: 4,
        persisted: true,
        accepted: true,
        routed: true,
      }
    })

    const state = store.snapshot()
    expect(state.schemaVersion).toBe(8)

    const adminResolved = resolveChannelTaskSender(state, 'rec_admin', GROUP_CHANNEL)
    expect(adminResolved.ok).toBe(true)
    const memberResolved = resolveChannelTaskSender(state, 'rec_member', GROUP_CHANNEL)
    expect(memberResolved.ok).toBe(true)

    expect(resolveChannelTaskSender(state, 'missing', GROUP_CHANNEL)).toMatchObject({
      ok: false,
      code: 'SOURCE_RECORD_NOT_FOUND',
    })
    expect(resolveChannelTaskSender(state, 'rec_other_group', GROUP_CHANNEL)).toMatchObject({
      ok: false,
      code: 'SOURCE_CHANNEL_MISMATCH',
    })
    expect(resolveChannelTaskSender(state, 'rec_denied', GROUP_CHANNEL)).toMatchObject({
      ok: false,
      code: 'CHANNEL_DISPATCH_DENIED',
    })

    if (!adminResolved.ok || !memberResolved.ok) throw new Error('expected resolved senders')

    const adminTask = { triggeredBy: adminResolved.role }
    const memberTask = { triggeredBy: memberResolved.role }

    // Lower-privileged non-admin CANNOT send/steer into admin's privileged task (with recovery hints)
    const boundaryDenied = canSendToChannelCoordinatorTask(memberResolved.role, adminTask)
    expect(boundaryDenied).toMatchObject({
      allowed: false,
      code: 'TASK_EXECUTION_BOUNDARY_DENIED',
    })
    if (!boundaryDenied.allowed) {
      expect(boundaryDenied.message).toContain('channel_task_read')
      expect(boundaryDenied.message).toContain('channel_task_create')
    }
    // Original owner can send into own task
    expect(canSendToChannelCoordinatorTask(memberResolved.role, memberTask)).toEqual({ allowed: true })
    // Admin can send into member's task
    expect(canSendToChannelCoordinatorTask(adminResolved.role, memberTask)).toEqual({ allowed: true })

    await store.close()
  })

  it('upgrades existing v1 stores cleanly to v8 when coordinator policy or tasks are persisted', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chtask-store-v8-'))
    tempDirs.push(dir)
    const file = path.join(dir, 'store.json')
    await writeFile(
      file,
      JSON.stringify({
        contract: 'cordisx.channel-conversation-store/v1',
        schemaVersion: 1,
        revision: 3,
        policyRevision: 1,
        policy: { enabled: true },
        nextSequence: 1,
        inputCursor: 'channel-input:0:empty',
        bindings: {},
        inputs: {},
        jobs: {},
      }),
    )

    const store = await ChannelConversationStore.open(file)
    expect(store.snapshot().schemaVersion).toBe(1)

    await store.mutate(state => {
      state.policy = parseChannelConversationPolicy({ enabled: true, dispatchMode: 'coordinator' })
    })
    expect(store.snapshot().schemaVersion).toBe(8)
    await store.close()

    const reopened = await ChannelConversationStore.open(file)
    expect(reopened.snapshot().schemaVersion).toBe(8)
    expect(reopened.snapshot().policy.dispatchMode).toBe('coordinator')
    await reopened.close()
  })
})
