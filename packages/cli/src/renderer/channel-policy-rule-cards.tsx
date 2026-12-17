import type { ArrayEditorItemCardRenderProps } from './host-ui/ArrayEditor.js'
import {
  CollapsibleRuleCard,
  formatPreviewList,
  humanizeAdapter,
  humanizeKind,
  humanizeRuntime,
  type RuleChip,
  type RuleDetailEntry,
} from './channel-task-rule-cards.js'

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
}

function humanizeExecutionTier(tier: string, zh: boolean): string {
  if (tier === 'read-only') return zh ? '只读' : 'Read only'
  if (tier === 'workspace-write') return zh ? '工作区可写' : 'Workspace write'
  if (tier === 'full-access') return zh ? '完整访问' : 'Full access'
  return tier
}

function humanizeApprovalPolicy(policy: string, zh: boolean): string {
  if (policy === 'on-request') return zh ? '按需询问' : 'Ask when needed'
  if (policy === 'untrusted') return zh ? '不可信时询问' : 'Ask untrusted'
  if (policy === 'never') return zh ? '不询问' : 'Never ask'
  return policy
}

export function DispatchModeRuleCard({
  item,
  index,
  dragHandle,
  actions,
  locale,
}: ArrayEditorItemCardRenderProps & { readonly locale: string }) {
  const zh = locale.startsWith('zh')
  const mode = item.mode === 'coordinator' ? 'coordinator' : 'direct'
  const adapterId = asNonEmptyString(item.adapterId)
  const accountId = asNonEmptyString(item.accountId)
  const tenantId = asNonEmptyString(item.tenantId)
  const conversationId = asNonEmptyString(item.conversationId)
  const kinds = asStringList(item.kinds)

  const badgeLabel = mode === 'coordinator'
    ? (zh ? '协调器并行' : 'Coordinator')
    : (zh ? '直接单会话' : 'Direct')
  const name = conversationId
    ?? (adapterId && kinds.length > 0
      ? `${humanizeAdapter(adapterId, zh)} · ${kinds.map(kind => humanizeKind(kind, zh)).join(' / ')}`
      : adapterId
      ? humanizeAdapter(adapterId, zh)
      : kinds.length > 0
      ? kinds.map(kind => humanizeKind(kind, zh)).join(' / ')
      : accountId ?? tenantId ?? (zh ? `全局覆盖 ${index + 1}` : `Global override ${index + 1}`))

  const chips: RuleChip[] = []
  if (adapterId) chips.push({ key: 'adapter', label: humanizeAdapter(adapterId, zh) })
  if (kinds.length > 0) {
    chips.push({ key: 'kinds', label: kinds.map(kind => humanizeKind(kind, zh)).join(' · '), tone: 'accent' })
  }
  if (accountId) chips.push({ key: 'account', label: zh ? '指定账号' : 'Account scoped', tone: 'muted' })
  if (tenantId) chips.push({ key: 'tenant', label: zh ? '指定企业' : 'Tenant scoped', tone: 'muted' })
  if (conversationId) chips.push({ key: 'conversation', label: zh ? '指定会话' : 'Chat scoped', tone: 'muted' })
  if (chips.length === 0) {
    chips.push({ key: 'global', label: zh ? '全部范围' : 'All scopes', tone: 'muted' })
  }

  const details: RuleDetailEntry[] = [
    { key: 'mode', label: zh ? '调度模式' : 'Dispatch mode', value: badgeLabel },
  ]
  if (adapterId) details.push({ key: 'adapterId', label: zh ? '平台 ID' : 'Platform ID', value: adapterId, mono: true })
  if (accountId) details.push({ key: 'accountId', label: zh ? '账号 ID' : 'Account ID', value: accountId, mono: true })
  if (tenantId) details.push({ key: 'tenantId', label: zh ? '租户 ID' : 'Tenant ID', value: tenantId, mono: true })
  if (conversationId) {
    details.push({
      key: 'conversationId',
      label: zh ? '频道会话 ID' : 'Conversation ID',
      value: conversationId,
      mono: true,
    })
  }
  if (kinds.length > 0) {
    details.push({
      key: 'kinds',
      label: zh ? '会话类型' : 'Conversation types',
      value: kinds.map(kind => humanizeKind(kind, zh)).join(' · '),
    })
  }

  return (
    <CollapsibleRuleCard
      kind="scope"
      {...(mode === 'coordinator' ? { effect: 'allow' as const } : {})}
      badgeLabel={badgeLabel}
      name={name}
      chips={chips}
      details={details}
      detailsNote={zh
        ? '更具体的范围规则优先于宽泛规则与默认调度模式。'
        : 'More specific scope rules take precedence over broader rules and the default dispatch mode.'}
      dragHandle={dragHandle}
      actions={actions}
      zh={zh}
    />
  )
}

export function CoordinatorRolePolicyCard({
  item,
  index,
  dragHandle,
  actions,
  locale,
}: ArrayEditorItemCardRenderProps & { readonly locale: string }) {
  const zh = locale.startsWith('zh')
  const roleName = asNonEmptyString(item.roleName) ?? (zh ? `角色 ${index + 1}` : `Role ${index + 1}`)
  const id = asNonEmptyString(item.id)
  const isDefault = item.default === true
  const executionTier = asNonEmptyString(item.executionTier) ?? 'read-only'
  const approvalPolicy = asNonEmptyString(item.approvalPolicy) ?? 'on-request'
  const userGroupIds = asStringList(item.userGroupIds)
  const userIds = asStringList(item.userIds)
  const allowedRuntimes = asStringList(item.allowedRuntimes)
  const allowedProjectIds = asStringList(item.allowedProjectIds)

  const badgeLabel = isDefault ? (zh ? '默认兜底' : 'Default') : (zh ? '角色策略' : 'Role')
  const effect = executionTier === 'full-access'
    ? ('deny' as const)
    : executionTier === 'workspace-write'
    ? ('allow' as const)
    : undefined

  const chips: RuleChip[] = [
    { key: 'tier', label: humanizeExecutionTier(executionTier, zh), tone: 'accent' },
    { key: 'approval', label: humanizeApprovalPolicy(approvalPolicy, zh) },
  ]
  if (userGroupIds.length > 0) {
    chips.push({
      key: 'groups',
      label: zh ? `用户组: ${formatPreviewList(userGroupIds)}` : `Groups: ${formatPreviewList(userGroupIds)}`,
      tone: 'muted',
    })
  }
  if (userIds.length > 0) {
    chips.push({
      key: 'users',
      label: zh ? `指定用户 (${userIds.length})` : `${userIds.length} user(s)`,
      tone: 'muted',
    })
  }
  if (isDefault && userGroupIds.length === 0 && userIds.length === 0) {
    chips.push({ key: 'fallback', label: zh ? '未匹配成员兜底' : 'Unmatched members fallback', tone: 'muted' })
  }
  if (allowedRuntimes.length > 0) {
    const names = allowedRuntimes.map(humanizeRuntime)
    chips.push({
      key: 'runtimes',
      label: zh ? `运行时: ${formatPreviewList(names)}` : `Runtimes: ${formatPreviewList(names)}`,
    })
  }
  if (allowedProjectIds.length > 0) {
    chips.push({
      key: 'projects',
      label: zh ? `项目: ${formatPreviewList(allowedProjectIds)}` : `Projects: ${formatPreviewList(allowedProjectIds)}`,
    })
  }

  const details: RuleDetailEntry[] = [
    { key: 'roleName', label: zh ? '角色名称' : 'Role name', value: roleName },
    {
      key: 'executionTier',
      label: zh ? '执行权限' : 'Execution tier',
      value: humanizeExecutionTier(executionTier, zh),
    },
    {
      key: 'approvalPolicy',
      label: zh ? '审批策略' : 'Approval policy',
      value: humanizeApprovalPolicy(approvalPolicy, zh),
    },
  ]
  if (id) details.push({ key: 'id', label: zh ? '策略 ID' : 'Policy ID', value: id, mono: true })
  if (isDefault) details.push({ key: 'default', label: zh ? '默认兜底' : 'Default fallback', value: zh ? '是' : 'Yes' })
  if (userGroupIds.length > 0) {
    details.push({
      key: 'userGroupIds',
      label: zh ? '用户组 ID' : 'User group IDs',
      value: userGroupIds.join(', '),
      mono: true,
    })
  }
  if (userIds.length > 0) {
    details.push({ key: 'userIds', label: zh ? '用户 ID' : 'User IDs', value: userIds.join(', '), mono: true })
  }
  if (allowedRuntimes.length > 0) {
    details.push({
      key: 'allowedRuntimes',
      label: zh ? '允许的运行时' : 'Allowed runtimes',
      value: allowedRuntimes.map(humanizeRuntime).join(', '),
    })
  }
  if (allowedProjectIds.length > 0) {
    details.push({
      key: 'allowedProjectIds',
      label: zh ? '允许的项目 ID' : 'Allowed project IDs',
      value: allowedProjectIds.join(', '),
      mono: true,
    })
  }

  return (
    <CollapsibleRuleCard
      kind="permission"
      {...(effect === undefined ? {} : { effect })}
      badgeLabel={badgeLabel}
      name={roleName}
      chips={chips}
      details={details}
      detailsNote={zh
        ? '匹配优先级：指定用户 > 用户组 > 默认兜底角色。未限制的运行时或项目默认不限。'
        : 'Precedence: explicit user > user group > default fallback role. Unlisted runtimes or projects are unrestricted.'}
      dragHandle={dragHandle}
      actions={actions}
      zh={zh}
    />
  )
}
