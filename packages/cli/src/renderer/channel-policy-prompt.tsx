import Schema from '@deepseek-ai/schemastery'
import type { SchemaFormSourceV1 } from '@cordisx/protocol/schema-form/v1'
import type { ChannelConversationPolicyV2 } from '@cordisx/protocol/channel-conversation-policy/v2'
import { createRoot } from 'react-dom/client'
import { dialogCenterForDocument } from './dialogs/host.js'
import { SchemaForm } from './host-ui/SchemaForm.js'
import type { ChannelSettingsFormSectionV1 } from '@cordisx/protocol/channel-manager/v11'
import { CONTROL_PLANE_RUNTIMES, runtimeDisplayLabel } from '../control-plane/contracts.js'
import { channelPolicySectionFields } from './channel-policy-form-model.js'

export function channelPolicyFormSchema(
  zh: boolean,
  replyFields = true,
  workflowFields = false,
  section?: Exclude<ChannelSettingsFormSectionV1, 'new-chats'>,
): SchemaFormSourceV1 {
  const label = (en: string, cn: string) => ({ label: zh ? cn : en })
  const text = (en: string, cn: string, placeholderEn?: string, placeholderCn?: string) =>
    Schema.string().extra('extra', {
      ...label(en, cn),
      ...(placeholderEn !== undefined || placeholderCn !== undefined
        ? { placeholder: zh ? (placeholderCn ?? placeholderEn) : (placeholderEn ?? placeholderCn) }
        : {}),
    })
  const scope = () => ({
    adapterId: text('Platform ID', '平台 ID', 'feishu / lark', '如 feishu、lark'),
    accountId: text('Account ID', '账号 ID', 'cli_xxx', '如 cli_xxx'),
    tenantId: text('Tenant ID', '租户 ID', 'tenant_xxx', '如 tenant_xxx'),
    conversationId: text('Conversation ID', '频道会话 ID', 'oc_xxx', '如 oc_xxx'),
  })
  const userIds = () =>
    Schema.array(Schema.string()).extra('extra', {
      ...label('User IDs', '用户 ID'),
      placeholder: zh ? '输入后回车添加，如 ou_xxx' : 'Press Enter to add, e.g. ou_xxx',
    })
  const conversationKinds = () =>
    Schema.array(
      Schema.union([
        Schema.const('direct').extra('extra', label('Direct', '私聊')),
        Schema.const('group').extra('extra', label('Group', '群聊')),
      ]),
    ).extra('extra', label('Conversation types', '会话类型'))
  const dispatchModeChoice = () =>
    Schema.union([
      Schema.const('direct').extra('extra', label('Direct single session', '直接单会话')),
      Schema.const('coordinator').extra('extra', label('Coordinator + parallel tasks', '协调器 + 并行任务')),
    ]).role('radio')
  const runtimeChoices = () =>
    CONTROL_PLANE_RUNTIMES.map(runtime => Schema.const(runtime).extra('extra', { label: runtimeDisplayLabel(runtime) }))
  const coordinatorGroup = {
    id: 'coordinator',
    title: zh ? '协调器与角色执行策略' : 'Coordinator & role execution policies',
    description: zh
      ? '在协调器模式或分范围协调器规则生效时使用。留空项继承全局默认配置。'
      : 'Applies when coordinator mode or a scoped coordinator override is active. Empty fields inherit global defaults.',
  } as const
  const replyMode = (agent: boolean) =>
    Schema.union([
      ...(agent ? [Schema.const('agent').extra('extra', label('Let Agent choose', '由 Agent 选择'))] : []),
      Schema.const('conversation').extra('extra', label('Conversation main stream', '会话主消息流')),
      Schema.const('reply').extra('extra', label('Quote the source message', '引用原消息回复')),
      Schema.const('thread').extra('extra', label('Reply in a topic', '在话题中回复')),
      Schema.const('none').extra('extra', label('Do not deliver', '不发送')),
    ]).role('radio')
  const result = Schema.object({
    enabled: Schema.boolean().role('switch').extra(
      'extra',
      label('Deliver addressed messages to Codex', '将定向消息交给 Codex'),
    ),
    autoCreate: Schema.boolean().role('switch').extra('extra', label('Create a chat when unbound', '未绑定时创建聊天')),
    autoReply: Schema.boolean().role('switch').default(false).description(
      zh
        ? '关闭时，Codex 对话内容留在本地，通过 Channel CLI 明确发送。开启后，最终回复按配置转发到绑定会话。'
        : 'When off, Codex conversation text stays local and messages require an explicit Channel CLI send. When on, final replies are forwarded to eligible bindings.',
    ).extra('extra', label('Automatically forward final replies (off by default)', '自动转发最终回复（默认关闭）')),
    ...(replyFields
      ? {
        replyMode: replyMode(true).required().extra('extra', label('Default reply mode', '默认回复方式')),
        replyFallbackMode: replyMode(false).required().extra(
          'extra',
          label('Fallback when Agent does not choose', 'Agent 未选择时的回复方式'),
        ),
        replyModes: Schema.array(Schema.object({
          ...scope(),
          kinds: Schema.array(Schema.union(['direct', 'group'])).extra(
            'extra',
            label('Conversation types', '会话类型'),
          ),
          mode: replyMode(true).required().extra('extra', label('Reply mode', '回复方式')),
          fallbackMode: replyMode(false).extra('extra', label('Fallback mode', '未选择时的回复方式')),
        })).extra('extra', label('Reply defaults by scope', '分范围回复方式')),
      }
      : {}),
    ...(workflowFields
      ? {
        sidebarGrouping: Schema.union([
          Schema.const('inherit').extra('extra', label('External connections', '外部连接')),
          Schema.const('custom').extra('extra', label('Custom group', '自定义分组')),
          Schema.const('none').extra('extra', label('Do not group automatically', '不自动分组')),
        ]).role('radio').extra('extra', label('Chat sidebar grouping', '对话侧栏分组')),
        sidebarGroup: Schema.string().description(
          zh
            ? '新建的频道对话分组；留空使用外部连接。'
            : 'Group for new Channel chats; leave empty for External connections.',
        ).extra('extra', label('Group name', '分组名称')),
      }
      : {}),
    groupReception: Schema.union([
      Schema.const('mentions').extra('extra', label('Mentions only', '仅接收 @ 机器人')),
      Schema.const('all').extra('extra', label('Receive all; reply only when addressed', '接收全部；仅定向消息回复')),
    ]).role('radio')
      .extra('extra', label('Group reception', '群消息接收模式')),
    groups: Schema.array(
      Schema.object({
        id: text('Group ID', '用户组 ID').required(),
        name: text('Name', '名称').required(),
        members: Schema.array(Schema.object({ ...scope(), userId: text('User ID', '用户 ID').required() }))
          .extra('extra', label('Members', '成员')),
      }),
    ).extra('extra', label('User groups', '用户组')),
    rules: Schema.array(
      Schema.object({
        id: text('Rule ID', '规则 ID').required(),
        ...scope(),
        action: Schema.union([
          Schema.const('dispatch').extra('extra', label('Deliver to Codex', '交给 Codex')),
          Schema.const('command').extra('extra', label('Run a command', '执行指令')),
          Schema.const('send').extra('extra', label('Send messages', '发送消息')),
        ]).role('radio').required().extra('extra', label('Action', '操作')),
        effect: Schema.union([
          Schema.const('allow').extra('extra', label('Allow', '允许')),
          Schema.const('deny').extra('extra', label('Deny', '拒绝')),
        ]).role('radio').required().extra('extra', label('Allow / deny', '允许／拒绝')),
        kinds: Schema.array(Schema.union(['direct', 'group'])).extra('extra', label('Conversation types', '会话类型')),
        userIds: userIds(),
        userGroupIds: Schema.array(Schema.string()).extra('extra', label('User group IDs', '用户组 ID')),
        commands: Schema.array(Schema.string()).extra('extra', label('Commands', '指令')),
      }),
    ).extra('extra', label('Permission and message rules', '权限及消息规则')),
    wakePrefixes: Schema.array(
      Schema.object({
        ...scope(),
        prefixes: Schema.array(Schema.string()).required().extra('extra', label('Wake prefixes', '唤醒前缀')),
      }),
    ).extra('extra', label('Wake prefixes by scope', '分范围唤醒前缀')),
    ...(workflowFields
      ? {
        dispatchMode: dispatchModeChoice()
          .default('direct')
          .description(
            zh
              ? '直接单会话：频道消息直接转发到单个绑定会话。协调器模式：先由协调器受理消息，并按发送者角色权限派生或控制多个独立并行任务。'
              : 'Direct single session: route channel messages directly to one bound session. Coordinator mode: route through a coordinator that spawns and manages parallel role-scoped task sessions.',
          )
          .extra('extra', label('Message dispatch mode', '消息调度模式')),
        dispatchModes: Schema.array(Schema.object({
          ...scope(),
          kinds: conversationKinds(),
          mode: dispatchModeChoice().default('coordinator').required().extra(
            'extra',
            label('Dispatch mode', '调度模式'),
          ),
        }))
          .description(
            zh
              ? '按平台、账号、企业、频道会话或会话类型覆盖默认调度模式；更具体的范围优先。'
              : 'Override the default dispatch mode by platform, account, tenant, conversation, or chat type; more specific scopes win.',
          )
          .extra('extra', label('Dispatch mode by scope', '分范围调度模式')),
        coordinator: Schema.object({
          defaultRuntime: Schema.union([
            Schema.const('').extra('extra', label('Inherit default', '继承默认')),
            ...runtimeChoices(),
          ])
            .description(
              zh
                ? '协调器创建独立任务会话时的默认运行时；留空继承频道任务默认设置。'
                : 'Default runtime for coordinator-spawned task sessions; leave unset to inherit channel defaults.',
            )
            .extra('extra', {
              ...label('Default task runtime', '默认任务运行时'),
              cordisxForm: { group: coordinatorGroup },
            }),
          defaultProviderId: Schema.string()
            .description(
              zh
                ? '可选的服务商 ID；留空继承所选运行时的默认服务商。'
                : 'Optional provider ID; leave empty to inherit the runtime default provider.',
            )
            .extra('extra', {
              ...label('Default provider ID', '默认服务商 ID'),
              placeholder: zh ? '如 openai、anthropic' : 'e.g. openai, anthropic',
              cordisxForm: { group: coordinatorGroup },
            }),
          defaultModel: Schema.string()
            .description(
              zh
                ? '可选的模型 ID；留空继承服务商默认模型。'
                : 'Optional model ID; leave empty to inherit the provider default model.',
            )
            .extra('extra', {
              ...label('Default model', '默认模型'),
              placeholder: zh ? '如 gpt-5.4、claude-sonnet-4' : 'e.g. gpt-5.4, claude-sonnet-4',
              cordisxForm: { group: coordinatorGroup },
            }),
          rolePolicies: Schema.array(Schema.object({
            roleName: text('Role name', '角色名称', 'e.g. admin, engineer, member', '如 admin、engineer、member')
              .required(),
            id: text('Policy ID (optional)', '策略 ID（可选）', 'e.g. role-admin', '如 role-admin'),
            userGroupIds: Schema.array(Schema.string()).extra('extra', {
              ...label('User group IDs', '用户组 ID'),
              placeholder: zh ? '输入已配置的用户组 ID 后回车' : 'Enter configured user group IDs',
            }),
            userIds: userIds(),
            default: Schema.boolean().role('switch').default(false).description(
              zh
                ? '当发送者未命中具体用户或用户组策略时，作为默认兜底角色生效。'
                : 'Use as the fallback role when the sender matches no explicit user or group policy.',
            ).extra('extra', label('Default fallback role', '设为默认兜底角色')),
            executionTier: Schema.union([
              Schema.const('read-only').extra('extra', label('Read only', '只读')),
              Schema.const('workspace-write').extra('extra', label('Workspace write', '工作区可写')),
              Schema.const('full-access').extra('extra', label('Full access', '完整访问')),
            ]).role('radio').default('read-only').required().extra('extra', label('Execution tier', '执行权限')),
            approvalPolicy: Schema.union([
              Schema.const('on-request').extra('extra', label('Ask when needed', '按需询问')),
              Schema.const('untrusted').extra('extra', label('Ask for untrusted commands', '不可信时询问')),
              Schema.const('never').extra('extra', label('Never ask', '不询问')),
            ]).role('radio').default('on-request').required().extra('extra', label('Approval policy', '审批策略')),
            allowedRuntimes: Schema.array(Schema.union(runtimeChoices()))
              .description(zh ? '留空表示允许所有可用运行时。' : 'Leave empty to allow all available runtimes.')
              .extra('extra', label('Allowed runtimes', '允许的运行时')),
            allowedProjectIds: Schema.array(Schema.string())
              .description(zh ? '留空表示不限制项目范围。' : 'Leave empty to allow any project.')
              .extra('extra', {
                ...label('Allowed project IDs', '允许的项目 ID'),
                placeholder: zh ? '输入项目 ID 后回车' : 'Enter project IDs',
              }),
          }))
            .description(
              zh
                ? '按用户 ID 或用户组映射任务执行权限、审批策略与允许的运行时/项目；匹配顺序为用户 > 用户组 > 默认兜底角色。'
                : 'Map user IDs or user groups to task execution tier, approval policy, and allowed runtimes/projects; precedence is user > user group > default fallback role.',
            )
            .extra('extra', {
              ...label('Role execution policies', '角色执行策略'),
              cordisxForm: { group: coordinatorGroup },
            }),
        }),
      }
      : {}),
  })
  const selected = section === undefined
    ? result
    : Schema.object(Object.fromEntries(
      Object.entries(result.dict!).filter(([key]) =>
        (channelPolicySectionFields[section] as readonly string[]).includes(key)
      ),
    ))
  const validation = selected['~standard']
  return {
    ...selected,
    '~standard': {
      version: 1,
      vendor: 'schemastery',
      validate: input => {
        const draft = input as Record<string, unknown>
        if (
          workflowFields && draft && (section === undefined || section === 'organization')
          && draft.sidebarGrouping === 'custom'
          && (typeof draft.sidebarGroup !== 'string' || !draft.sidebarGroup.trim())
        ) {
          return { issues: [{ path: ['sidebarGroup'], message: zh ? '请填写分组名称' : 'Enter a group name' }] }
        }
        if (workflowFields && draft && (section === undefined || section === 'messages')) {
          const coordinator = draft.coordinator
          if (coordinator && typeof coordinator === 'object' && !Array.isArray(coordinator)) {
            const rolePolicies = (coordinator as Record<string, unknown>).rolePolicies
            if (Array.isArray(rolePolicies)) {
              const hasNonEmptyEntry = (list: unknown) =>
                Array.isArray(list) && list.some(item => typeof item === 'string' && item.trim() !== '')
              let defaultCount = 0
              for (let index = 0; index < rolePolicies.length; index += 1) {
                const entry = rolePolicies[index]
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
                const row = entry as Record<string, unknown>
                if (typeof row.roleName !== 'string' || !row.roleName.trim()) {
                  return {
                    issues: [{
                      path: ['coordinator', 'rolePolicies', String(index), 'roleName'],
                      message: zh ? '请填写角色名称' : 'Enter a role name',
                    }],
                  }
                }
                if (row.default === true) {
                  defaultCount += 1
                  if (defaultCount > 1) {
                    return {
                      issues: [{
                        path: ['coordinator', 'rolePolicies', String(index), 'default'],
                        message: zh
                          ? '最多只能设置一个默认兜底角色策略'
                          : 'Only one role policy can be marked as the default fallback',
                      }],
                    }
                  }
                } else if (!hasNonEmptyEntry(row.userIds) && !hasNonEmptyEntry(row.userGroupIds)) {
                  return {
                    issues: [{
                      path: ['coordinator', 'rolePolicies', String(index), 'userGroupIds'],
                      message: zh
                        ? '非默认角色策略必须指定至少一个用户 ID 或用户组 ID'
                        : 'Non-default role policies must specify at least one user ID or user group ID',
                    }],
                  }
                }
              }
            }
          }
        }
        const checked = validation.validate(input)
        if (checked instanceof Promise) throw new Error('ASYNC_SCHEMA_UNSUPPORTED')
        return checked.issues
          ? {
            issues: checked.issues.map(issue => ({
              message: issue.message,
              ...(issue.path ? { path: issue.path } : {}),
            })),
          }
          : { value: checked.value }
      },
    },
  }
}

/** Empty optional controls express an absent predicate; required prefix/user fields stay validated. */
export function normalizeChannelPolicyForm(value: Record<string, unknown>): Record<string, unknown> {
  const { sidebarGrouping, sidebarGroup, dispatchMode, dispatchModes, coordinator, ...policy } = value
  const scope = (input: unknown): Record<string, unknown> => {
    const row = { ...(input as Record<string, unknown>) }
    for (const key of ['adapterId', 'accountId', 'tenantId', 'conversationId']) {
      if (typeof row[key] === 'string') {
        const trimmed = row[key].trim()
        if (!trimmed) delete row[key]
        else row[key] = trimmed
      } else if (row[key] === undefined) {
        delete row[key]
      }
    }
    return row
  }
  const cleanStrings = (input: unknown): string[] | undefined => {
    if (!Array.isArray(input)) return undefined
    const cleaned = [...new Set(input.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))]
    return cleaned.length > 0 ? cleaned : undefined
  }
  const normalizedDispatchModes = Array.isArray(dispatchModes)
    ? dispatchModes.map(input => {
      const row = scope(input)
      const kinds = cleanStrings(row.kinds)
      if (kinds === undefined) delete row.kinds
      else row.kinds = kinds
      return row
    })
    : []
  const normalizedCoordinator = (() => {
    if (!coordinator || typeof coordinator !== 'object' || Array.isArray(coordinator)) return undefined
    const raw = coordinator as Record<string, unknown>
    const result: Record<string, unknown> = {}
    if (typeof raw.defaultRuntime === 'string' && raw.defaultRuntime.trim()) {
      result.defaultRuntime = raw.defaultRuntime.trim()
    }
    if (typeof raw.defaultProviderId === 'string' && raw.defaultProviderId.trim()) {
      result.defaultProviderId = raw.defaultProviderId.trim()
    }
    if (typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) {
      result.defaultModel = raw.defaultModel.trim()
    }
    if (Array.isArray(raw.rolePolicies) && raw.rolePolicies.length > 0) {
      result.rolePolicies = raw.rolePolicies.map(entry => {
        const item = { ...(entry as Record<string, unknown>) }
        if (typeof item.id === 'string') {
          const trimmed = item.id.trim()
          if (trimmed) item.id = trimmed
          else delete item.id
        } else {
          delete item.id
        }
        if (typeof item.roleName === 'string') item.roleName = item.roleName.trim()
        for (const key of ['userGroupIds', 'userIds', 'allowedRuntimes', 'allowedProjectIds']) {
          const list = cleanStrings(item[key])
          if (list === undefined) delete item[key]
          else item[key] = list
        }
        if (item.default === true) item.default = true
        else delete item.default
        return item
      })
    }
    return Object.keys(result).length > 0 ? result : undefined
  })()
  return {
    ...policy,
    ...(sidebarGrouping === 'none'
      ? { sidebarGroup: null }
      : sidebarGrouping === 'inherit'
      ? {}
      : sidebarGrouping === 'custom'
      ? { sidebarGroup: typeof sidebarGroup === 'string' ? sidebarGroup.trim() : sidebarGroup }
      : sidebarGroup === undefined || sidebarGroup === ''
      ? {}
      : { sidebarGroup }),
    ...(typeof dispatchMode === 'string' && dispatchMode !== '' && dispatchMode !== 'direct'
      ? { dispatchMode }
      : {}),
    ...(normalizedDispatchModes.length > 0 ? { dispatchModes: normalizedDispatchModes } : {}),
    ...(normalizedCoordinator === undefined ? {} : { coordinator: normalizedCoordinator }),
    groups: (value.groups as unknown[] ?? []).map(input => {
      const row = scope(input)
      return { ...row, members: (row.members as unknown[] ?? []).map(scope) }
    }),
    rules: (value.rules as unknown[] ?? []).map(input => {
      const row = scope(input)
      for (const key of ['kinds', 'userIds', 'userGroupIds', 'commands']) {
        if (Array.isArray(row[key]) && !(row[key] as unknown[]).length) delete row[key]
      }
      return row
    }),
    wakePrefixes: (value.wakePrefixes as unknown[] ?? []).map(scope),
    replyModes: (value.replyModes as unknown[] ?? []).map(input => {
      const row = scope(input)
      if (Array.isArray(row.kinds) && !row.kinds.length) delete row.kinds
      if (row.fallbackMode === '') delete row.fallbackMode
      return row
    }),
  }
}

/** Uses the shared Host form, including its object-array item editor and modal chrome. */
export async function configureChannelPolicyPrompt(input: {
  readonly document: Document
  readonly owner: string
  readonly policy: ChannelConversationPolicyV2
  readonly replyFields?: boolean
  readonly signal: AbortSignal
  readonly save: (policy: unknown) => Promise<{ status: string; code: string }>
}): Promise<{ status: 'applied' | 'cancelled' | 'conflict' | 'rejected' | 'unavailable'; code: string }> {
  const center = dialogCenterForDocument(input.document)
  if (!center || input.signal.aborted) return { status: 'unavailable', code: 'HOST_FORM_UNAVAILABLE' }
  const zh = input.document.documentElement.lang.startsWith('zh')
  let value: Record<string, unknown> = structuredClone(input.policy) as unknown as Record<string, unknown>
  let valid = true, applied = false
  let final: { status: 'applied' | 'cancelled' | 'conflict' | 'rejected' | 'unavailable'; code: string } = {
    status: 'cancelled',
    code: 'CANCELLED',
  }
  const binding = center.bind({
    key: `host/channel-policy/${input.owner}`,
    name: () => 'CordisX',
    active: () => !input.signal.aborted,
    report: () => {},
  })
  const formSchema = channelPolicyFormSchema(zh, input.replyFields)
  const handle = binding.openBody({
    kind: 'channel.policy.configure',
    title: zh ? '频道消息与指令' : 'Channel messages and commands',
    closeOnBackdrop: false,
    description: zh
      ? '空范围应用于全部。全局与会话规则取交集；拒绝优先。接收全部群消息不会自动回复闲聊。'
      : 'Empty scopes apply globally. Global and conversation rules intersect; denies win. Receiving all group messages does not reply to unrelated chatter.',
  }, ({ container, dialog }) => {
    const seat = input.document.createElement('div')
    container.append(seat)
    const root = createRoot(seat)
    const render = () =>
      root.render(
        <SchemaForm
          identity="channel-conversation-policy"
          schema={formSchema}
          value={value}
          locale={zh ? 'zh-CN' : 'en'}
          onChange={next => {
            value = { ...value, ...next.value }
            valid = next.valid
          }}
          onValidationChange={next => {
            valid = next.valid
          }}
        />,
      )
    dialog.update({
      title: zh ? '频道消息与指令' : 'Channel messages and commands',
      footer: {
        secondaryActions: [{
          id: 'cancel',
          label: zh ? '取消' : 'Cancel',
          onAction: async () => {
            await dialog.close('cancel')
          },
        }],
        primaryAction: {
          id: 'save',
          label: zh ? '保存' : 'Save',
          onAction: async signal => {
            if (!valid || input.signal.aborted || signal.aborted) return
            const result = await input.save(normalizeChannelPolicyForm(value))
            if (result.status === 'applied') {
              applied = true
              final = { status: 'applied', code: result.code }
              await dialog.close('programmatic')
            } else if (['conflict', 'rejected', 'unavailable'].includes(result.status)) {
              final = { status: result.status as 'conflict' | 'rejected' | 'unavailable', code: result.code }
              await dialog.close('programmatic')
            }
          },
        },
      },
    })
    render()
    return () => {
      root.unmount()
      seat.remove()
    }
  })
  const abort = () => binding.dispose()
  input.signal.addEventListener('abort', abort, { once: true })
  try {
    await handle.result
    return applied ? { status: 'applied', code: final.code } : final
  } finally {
    input.signal.removeEventListener('abort', abort)
    binding.dispose()
  }
}
