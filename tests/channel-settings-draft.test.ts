import { describe, expect, it } from 'vitest'
import { ChannelSettingsDraft } from '../packages/cli/src/renderer/channel-settings-draft.js'
import {
  channelCoordinatorFieldPaths,
  channelPolicyFormValue,
  channelPolicySectionChanged,
  channelPolicyVisibleFieldPaths,
  mergeChannelPolicySection,
} from '../packages/cli/src/renderer/channel-policy-form-model.js'
import {
  channelPolicyFormSchema,
  normalizeChannelPolicyForm,
} from '../packages/cli/src/renderer/channel-policy-prompt.js'
import {
  parseChannelConversationPolicy,
  resolveChannelDispatchMode,
} from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { fields as projectSchemaFields } from '../packages/cli/src/renderer/configuration/form-presentation.js'
import type { SchemaNode } from '../packages/cli/src/renderer/configuration/model.js'
import { formatArrayItemSummary } from '../packages/cli/src/renderer/host-ui/ArrayEditor.js'

describe('Channel settings draft and policy section isolation', () => {
  it('retains other tabs while refreshing, saving and undoing one section', () => {
    const draft = new ChannelSettingsDraft()
    draft.initialize({ autoReply: false, rules: [], sidebarGrouping: 'inherit', sidebarGroup: '' }, 1)
    draft.change({ ...draft.snapshot().value, autoReply: true, rules: [{ id: 'local' }] })
    draft.initialize({ autoReply: false, rules: [{ id: 'remote' }] }, 2)
    expect(draft.snapshot().value.rules).toEqual([{ id: 'local' }])
    draft.refresh({ autoReply: false, rules: [], sidebarGrouping: 'custom', sidebarGroup: 'Server group' }, 2)
    expect(draft.snapshot().value).toMatchObject({
      autoReply: true,
      rules: [{ id: 'local' }],
      sidebarGroup: 'Server group',
    })
    draft.commitFields({ autoReply: true, rules: [], sidebarGrouping: 'custom', sidebarGroup: 'Server group' }, 3, [
      'autoReply',
    ])
    expect(draft.snapshot().value.rules).toEqual([{ id: 'local' }])
    expect(draft.snapshot().baseline.rules).toEqual([])
    draft.change({ ...draft.snapshot().value, autoReply: false })
    draft.resetFields(['rules'])
    expect(draft.snapshot().value).toMatchObject({ autoReply: false, rules: [] })
    expect(draft.snapshot().revision).toBe(3)
    draft.markConflict()
    draft.refresh({ autoReply: true, rules: [] }, 4)
    expect(draft.snapshot().conflict).toBe(false)
    expect(draft.snapshot().value.autoReply).toBe(false)
  })

  it('maps inherited, custom and disabled grouping back to the existing store', () => {
    for (
      const [mode, value, expected] of [['inherit', '', undefined], ['none', '', null], [
        'custom',
        ' Team ',
        'Team',
      ]] as const
    ) {
      const policy = normalizeChannelPolicyForm({ sidebarGrouping: mode, sidebarGroup: value })
      expect(policy).not.toHaveProperty('sidebarGrouping')
      expect(policy.sidebarGroup).toBe(expected)
      expect(channelPolicyFormValue(parseChannelConversationPolicy(policy), true).sidebarGrouping).toBe(mode)
    }
    expect(normalizeChannelPolicyForm({ sidebarGroup: null }).sidebarGroup).toBeNull()
    expect(
      channelPolicyFormSchema(true, true, true, 'organization')['~standard'].validate({
        sidebarGrouping: 'custom',
        sidebarGroup: ' ',
      }),
    ).toHaveProperty('issues')
    expect(
      channelPolicyFormSchema(true, true, true, 'organization')['~standard'].validate({
        sidebarGrouping: 'none',
        sidebarGroup: '',
      }),
    ).not.toHaveProperty('issues')
  })

  it('does not replace newer draft edits with an earlier completed save', () => {
    const draft = new ChannelSettingsDraft()
    draft.initialize({ autoReply: false, rules: [] }, 1)
    draft.change({ autoReply: true, rules: [] })
    const submitted = draft.snapshot().value
    draft.change({ autoReply: false, rules: [{ id: 'later' }] })
    draft.commitFields({ autoReply: true, rules: [] }, 2, ['autoReply'], submitted)
    expect(draft.snapshot()).toMatchObject({
      value: { autoReply: false, rules: [{ id: 'later' }] },
      baseline: { autoReply: true, rules: [] },
    })
  })

  it('merges against latest policy without persisting other tabs drafts and detects same-section changes', () => {
    const baseline = parseChannelConversationPolicy({ autoReply: false, sidebarGroup: 'Old' })
    const latest = parseChannelConversationPolicy({ ...baseline, sidebarGroup: null })
    const submitted = normalizeChannelPolicyForm({
      ...channelPolicyFormValue(baseline, true),
      autoReply: true,
      groups: [{ id: 'unsaved-other-tab', members: [] }],
    })
    const merged = mergeChannelPolicySection(latest, submitted, 'messages')
    expect(merged).toMatchObject({ autoReply: true, sidebarGroup: null, groups: [] })
    expect(merged).not.toHaveProperty('sidebarGrouping')
    expect(channelPolicySectionChanged(latest, channelPolicyFormValue(baseline, true), 'messages')).toBe(false)
    expect(channelPolicySectionChanged(latest, channelPolicyFormValue(baseline, true), 'organization')).toBe(true)
  })

  it('preserves default direct mode backwards-compatibly by omitting empty dispatch and coordinator fields', () => {
    const baseline = parseChannelConversationPolicy({ enabled: true, autoReply: false })
    expect(baseline.dispatchMode).toBeUndefined()
    expect(baseline.dispatchModes).toBeUndefined()
    expect(baseline.coordinator).toBeUndefined()

    const formValue = channelPolicyFormValue(baseline, true)
    expect(formValue.dispatchMode).toBe('direct')
    expect(formValue.dispatchModes).toEqual([])
    expect(formValue.coordinator).toEqual({
      defaultRuntime: '',
      defaultProviderId: '',
      defaultModel: '',
      rolePolicies: [],
    })
    expect(channelPolicyVisibleFieldPaths('messages', formValue)).toContain('dispatchMode')
    expect(channelPolicyVisibleFieldPaths('messages', formValue)).toContain('dispatchModes')
    for (const path of channelCoordinatorFieldPaths) {
      expect(channelPolicyVisibleFieldPaths('messages', formValue)).not.toContain(path)
    }

    const validated = channelPolicyFormSchema(true, true, true, 'messages')['~standard'].validate(formValue)
    expect(validated).not.toHaveProperty('issues')

    const normalized = normalizeChannelPolicyForm(formValue)
    expect(normalized).not.toHaveProperty('dispatchMode')
    expect(normalized).not.toHaveProperty('dispatchModes')
    expect(normalized).not.toHaveProperty('coordinator')

    const reparsed = parseChannelConversationPolicy(normalized)
    expect(reparsed).toEqual(baseline)
    expect(resolveChannelDispatchMode(reparsed, {
      adapterId: 'feishu',
      accountId: 'app-1',
      tenantId: 'tenant-1',
      conversationId: 'chat-1',
      kind: 'group',
    })).toBe('direct')
  })

  it('roundtrips dispatchMode coordinator, dispatchModes, and coordinator rolePolicies cleanly', () => {
    const groups = [{ id: 'eng', name: 'Engineering', members: [{ userId: 'u-1' }] }]
    const initial = parseChannelConversationPolicy({ enabled: true, groups })
    const edited = {
      ...channelPolicyFormValue(initial, true),
      dispatchMode: 'coordinator',
      dispatchModes: [
        {
          adapterId: ' feishu ',
          accountId: '',
          tenantId: '',
          conversationId: '',
          kinds: ['group', 'group'],
          mode: 'coordinator',
        },
        {
          adapterId: 'feishu',
          accountId: 'app-1',
          tenantId: '',
          conversationId: 'chat-direct',
          kinds: [],
          mode: 'direct',
        },
      ],
      coordinator: {
        defaultRuntime: 'claude-code',
        defaultProviderId: ' anthropic ',
        defaultModel: ' claude-sonnet-4-5 ',
        rolePolicies: [
          {
            id: ' eng-role ',
            roleName: ' engineer ',
            userGroupIds: ['eng', 'eng', ' '],
            userIds: ['u-2', ''],
            default: false,
            executionTier: 'workspace-write',
            approvalPolicy: 'on-request',
            allowedRuntimes: ['codex', 'claude-code', 'codex'],
            allowedProjectIds: ['proj-a', ''],
          },
          {
            id: '',
            roleName: 'viewer',
            userGroupIds: [],
            userIds: [],
            default: true,
            executionTier: 'read-only',
            approvalPolicy: 'untrusted',
            allowedRuntimes: [],
            allowedProjectIds: [],
          },
        ],
      },
    }

    expect(channelPolicyVisibleFieldPaths('messages', edited)).toEqual(
      expect.arrayContaining([...channelCoordinatorFieldPaths]),
    )
    expect(channelPolicyFormSchema(true, true, true, 'messages')['~standard'].validate(edited))
      .not.toHaveProperty('issues')
    expect(channelPolicyFormSchema(false, true, true, 'messages')['~standard'].validate(edited))
      .not.toHaveProperty('issues')

    const normalized = normalizeChannelPolicyForm(edited)
    expect(channelPolicyFormSchema(true, true, true)['~standard'].validate(normalized)).not.toHaveProperty('issues')

    const parsed = parseChannelConversationPolicy(normalized)
    expect(parsed.dispatchMode).toBe('coordinator')
    expect(parsed.dispatchModes).toEqual([
      { adapterId: 'feishu', kinds: ['group'], mode: 'coordinator' },
      { adapterId: 'feishu', accountId: 'app-1', conversationId: 'chat-direct', mode: 'direct' },
    ])
    expect(parsed.coordinator).toEqual({
      defaultRuntime: 'claude-code',
      defaultProviderId: 'anthropic',
      defaultModel: 'claude-sonnet-4-5',
      rolePolicies: [
        {
          id: 'eng-role',
          roleName: 'engineer',
          userGroupIds: ['eng'],
          userIds: ['u-2'],
          executionTier: 'workspace-write',
          approvalPolicy: 'on-request',
          allowedRuntimes: ['codex', 'claude-code'],
          allowedProjectIds: ['proj-a'],
        },
        {
          roleName: 'viewer',
          default: true,
          executionTier: 'read-only',
          approvalPolicy: 'untrusted',
        },
      ],
    })

    // Roundtrip back into form value and re-normalize identically.
    const roundtripped = channelPolicyFormValue(parsed, true)
    expect(parseChannelConversationPolicy(normalizeChannelPolicyForm(roundtripped))).toEqual(parsed)

    // Switching back to direct and clearing coordinator removes those fields on section merge.
    const resetToDirect = normalizeChannelPolicyForm({
      ...roundtripped,
      dispatchMode: 'direct',
      dispatchModes: [],
      coordinator: { defaultRuntime: '', defaultProviderId: '', defaultModel: '', rolePolicies: [] },
    })
    const merged = mergeChannelPolicySection(parsed, resetToDirect, 'messages')
    const cleared = parseChannelConversationPolicy(merged)
    expect(cleared.dispatchMode).toBeUndefined()
    expect(cleared.dispatchModes).toBeUndefined()
    expect(cleared.coordinator).toBeUndefined()
    expect(cleared.groups).toEqual(groups)

    // Detects remote changes to coordinator policy only on the messages section.
    expect(channelPolicySectionChanged(parsed, channelPolicyFormValue(initial, true), 'messages')).toBe(true)
    expect(channelPolicySectionChanged(parsed, channelPolicyFormValue(initial, true), 'organization')).toBe(false)
    expect(channelPolicySectionChanged(parsed, channelPolicyFormValue(initial, true), 'permissions')).toBe(false)

    // Rejects invalid dispatchMode, whitespace-only roleName, multiple default roles, and unreachable non-default roles.
    expect(
      channelPolicyFormSchema(false, true, true, 'messages')['~standard'].validate({
        ...edited,
        dispatchMode: 'unknown',
      }),
    ).toHaveProperty('issues')
    expect(
      channelPolicyFormSchema(true, true, true, 'messages')['~standard'].validate({
        ...edited,
        coordinator: {
          ...edited.coordinator,
          rolePolicies: [{ roleName: '   ', default: true, executionTier: 'read-only', approvalPolicy: 'on-request' }],
        },
      }),
    ).toHaveProperty('issues')
    expect(
      channelPolicyFormSchema(true, true, true, 'messages')['~standard'].validate({
        ...edited,
        coordinator: {
          ...edited.coordinator,
          rolePolicies: [
            { roleName: 'fallback-a', default: true, executionTier: 'read-only', approvalPolicy: 'on-request' },
            { roleName: 'fallback-b', default: true, executionTier: 'workspace-write', approvalPolicy: 'on-request' },
          ],
        },
      }),
    ).toMatchObject({
      issues: [{ path: ['coordinator', 'rolePolicies', '1', 'default'] }],
    })
    expect(
      channelPolicyFormSchema(false, true, true, 'messages')['~standard'].validate({
        ...edited,
        coordinator: {
          ...edited.coordinator,
          rolePolicies: [
            {
              roleName: 'orphan',
              default: false,
              userIds: [],
              userGroupIds: [],
              executionTier: 'read-only',
              approvalPolicy: 'on-request',
            },
          ],
        },
      }),
    ).toMatchObject({
      issues: [{ path: ['coordinator', 'rolePolicies', '0', 'userGroupIds'] }],
    })
  })

  it('projects localized placeholders and formats human-readable ArrayEditor summaries without empty or raw enum leaks', () => {
    const zhSchema = channelPolicyFormSchema(true, true, true, 'messages')
    const projected = projectSchemaFields(zhSchema as unknown as SchemaNode, {}, {}, 'test', 'zh-CN')
    const providerField = projected.find(field => field.path.join('.') === 'coordinator.defaultProviderId')
    const modelField = projected.find(field => field.path.join('.') === 'coordinator.defaultModel')
    const dispatchModesField = projected.find(field => field.path.join('.') === 'dispatchModes')
    const rolePoliciesField = projected.find(field => field.path.join('.') === 'coordinator.rolePolicies')

    expect(providerField?.placeholder).toContain('openai')
    expect(modelField?.placeholder).toContain('gpt-5.4')
    expect(dispatchModesField?.arrayItemSchema?.fields?.find(item => item.key === 'conversationId')?.schema.placeholder)
      .toContain('oc_xxx')
    expect(rolePoliciesField?.arrayItemSchema?.fields?.find(item => item.key === 'roleName')?.schema.placeholder)
      .toContain('admin')

    const dispatchSummary = formatArrayItemSummary(
      {
        adapterId: 'feishu',
        accountId: '',
        tenantId: '',
        conversationId: 'oc_group_1',
        kinds: ['group'],
        mode: 'coordinator',
      },
      dispatchModesField?.arrayItemSchema,
      'zh-CN',
      { 'dispatchModes.mode': { direct: '直接单会话', coordinator: '协调器并行' } },
      ['dispatchModes'],
    )
    expect(dispatchSummary).toContain('平台 ID: feishu')
    expect(dispatchSummary).toContain('频道会话 ID: oc_group_1')
    expect(dispatchSummary).toContain('会话类型: 群聊')
    expect(dispatchSummary).toContain('调度模式: 协调器并行')
    expect(dispatchSummary).not.toContain('账号 ID:')
    expect(dispatchSummary).not.toContain('租户 ID:')
    expect(dispatchSummary).not.toContain('coordinator')

    const roleSummary = formatArrayItemSummary(
      {
        roleName: 'member',
        id: '',
        userGroupIds: [],
        userIds: [],
        default: true,
        executionTier: 'read-only',
        approvalPolicy: 'on-request',
        allowedRuntimes: ['codex', 'aiden'],
        allowedProjectIds: [],
      },
      rolePoliciesField?.arrayItemSchema,
      'zh-CN',
      undefined,
      ['coordinator', 'rolePolicies'],
    )
    expect(roleSummary).toContain('角色名称: member')
    expect(roleSummary).toContain('设为默认兜底角色: 是')
    expect(roleSummary).toContain('执行权限: 只读')
    expect(roleSummary).toContain('审批策略: 按需询问')
    expect(roleSummary).toContain('允许的运行时: Codex, Aiden')
    expect(roleSummary).not.toContain('read-only')
    expect(roleSummary).not.toContain('on-request')
    expect(roleSummary).not.toContain('策略 ID:')
  })
})
