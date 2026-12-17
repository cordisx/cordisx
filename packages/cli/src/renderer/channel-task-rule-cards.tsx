import { type ReactNode, useState } from 'react'
import type { ArrayEditorItemCardRenderProps } from './host-ui/ArrayEditor.js'

export interface RuleCardProjectLookup {
  readonly projectId: string
  readonly name: string
}

export interface RuleCardContext {
  readonly locale: string
  readonly projects?: readonly RuleCardProjectLookup[]
}

const RUNTIME_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  agy: 'Antigravity',
  dsh: 'DeepSeek Harness',
  'claude-code': 'Claude Code',
  aiden: 'Aiden',
}

const ADAPTER_LABELS_ZH: Readonly<Record<string, string>> = {
  feishu: '飞书',
  lark: '飞书',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  wechat: '微信',
  wecom: '企业微信',
  dingtalk: '钉钉',
}

const ADAPTER_LABELS_EN: Readonly<Record<string, string>> = {
  feishu: 'Feishu',
  lark: 'Lark',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  wechat: 'WeChat',
  wecom: 'WeCom',
  dingtalk: 'DingTalk',
}

const EFFORT_LABELS_ZH: Readonly<Record<string, string>> = {
  inherit: '继承',
  none: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: '极高',
}

const EFFORT_LABELS_EN: Readonly<Record<string, string>> = {
  inherit: 'Inherit',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

const FIELD_LABELS_ZH: Readonly<Record<string, string>> = {
  runtime: '运行时',
  providerId: '服务商',
  model: '模型',
  effort: '强度',
  fast: 'Fast',
  projectId: '项目',
}

const FIELD_LABELS_EN: Readonly<Record<string, string>> = {
  runtime: 'Runtime',
  providerId: 'Provider',
  model: 'Model',
  effort: 'Effort',
  fast: 'Fast',
  projectId: 'Project',
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
}

function asBooleanList(value: unknown): readonly boolean[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is boolean => typeof item === 'boolean')
}

function asQualifiedModels(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return []
    const row = entry as Record<string, unknown>
    const providerId = asNonEmptyString(row.providerId)
    const model = asNonEmptyString(row.model)
    return providerId && model ? [`${providerId}/${model}`] : []
  })
}

export function humanizeAdapter(adapterId: string, zh: boolean): string {
  const key = adapterId.toLowerCase()
  return (zh ? ADAPTER_LABELS_ZH[key] : ADAPTER_LABELS_EN[key]) ?? adapterId
}

export function humanizeKind(kind: string, zh: boolean): string {
  if (kind === 'direct') return zh ? '私聊' : 'Direct'
  if (kind === 'group') return zh ? '群聊' : 'Group'
  return kind
}

function humanizeEffort(effort: string, zh: boolean): string {
  return (zh ? EFFORT_LABELS_ZH[effort] : EFFORT_LABELS_EN[effort]) ?? effort
}

function humanizeField(field: string, zh: boolean): string {
  return (zh ? FIELD_LABELS_ZH[field] : FIELD_LABELS_EN[field]) ?? field
}

export function humanizeRuntime(runtimeId: string): string {
  return RUNTIME_NAMES[runtimeId] ?? runtimeId
}

function humanizeFast(fast: boolean, zh: boolean): string {
  return fast ? (zh ? '开启' : 'On') : (zh ? '关闭' : 'Off')
}

function projectLabel(projectId: string, projects?: readonly RuleCardProjectLookup[]): string {
  return projects?.find(project => project.projectId === projectId)?.name ?? projectId
}

export function formatPreviewList(values: readonly string[], max = 2, separator = ', '): string {
  if (values.length <= max) return values.join(separator)
  return `${values.slice(0, max).join(separator)} +${values.length - max}`
}

export interface RuleChip {
  readonly key: string
  readonly label: string
  readonly tone?: 'neutral' | 'accent' | 'muted'
}

export interface RuleDetailEntry {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly mono?: boolean
}

export function CollapsibleRuleCard({
  kind,
  effect,
  badgeLabel,
  name,
  chips,
  details,
  detailsNote,
  dragHandle,
  actions,
  zh,
}: {
  readonly kind: 'permission' | 'scope'
  readonly effect?: 'allow' | 'deny'
  readonly badgeLabel: string
  readonly name: string
  readonly chips: readonly RuleChip[]
  readonly details: readonly RuleDetailEntry[]
  readonly detailsNote: string
  readonly dragHandle: ReactNode
  readonly actions: ReactNode
  readonly zh: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const toggleLabel = expanded
    ? (zh ? '收起规则详情' : 'Collapse rule details')
    : (zh ? '展开规则详情' : 'Expand rule details')
  return (
    <div
      className="cxce-rule-card"
      data-rule-card={kind}
      data-rule-effect={effect}
      data-expanded={String(expanded)}
    >
      <div className="cxce-rule-header">
        <span className="cxce-rule-drag-seat">{dragHandle}</span>
        <button
          type="button"
          className="cxce-rule-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(current => !current)}
        >
          <span className="cxce-rule-title-row">
            <span className="cxce-rule-badge" data-tone={effect ?? 'scope'}>
              {badgeLabel}
            </span>
            <span className="cxce-rule-name">{name}</span>
          </span>
          {chips.length > 0
            ? (
              <span className="cxce-rule-chips">
                {chips.map(chip => (
                  <span key={chip.key} className="cxce-rule-chip" data-tone={chip.tone ?? 'neutral'}>
                    {chip.label}
                  </span>
                ))}
              </span>
            )
            : null}
        </button>
        <div className="cxce-rule-trailing">
          {actions}
          <button
            type="button"
            className="cxce-rule-chevron-btn"
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={expanded}
            onClick={() => setExpanded(current => !current)}
          >
            <span className="cxce-rule-chevron" aria-hidden="true" />
          </button>
        </div>
      </div>
      {expanded
        ? (
          <div className="cxce-rule-details" data-rule-details="true">
            {details.length > 0
              ? (
                <dl className="cxce-rule-grid">
                  {details.map(entry => (
                    <div key={entry.key} className="cxce-rule-kv">
                      <dt>{entry.label}</dt>
                      <dd className={entry.mono ? 'cxce-mono' : undefined}>{entry.value}</dd>
                    </div>
                  ))}
                </dl>
              )
              : null}
            <p className="cxce-rule-details-note">{detailsNote}</p>
          </div>
        )
        : null}
    </div>
  )
}

export function PermissionRuleCard({
  item,
  index,
  dragHandle,
  actions,
  context,
}: ArrayEditorItemCardRenderProps & { readonly context: RuleCardContext }) {
  const zh = context.locale.startsWith('zh')
  const effect: 'allow' | 'deny' = item.effect === 'deny' ? 'deny' : 'allow'
  const ruleName = asNonEmptyString(item.id) ?? (zh ? `规则 ${index + 1}` : `Rule ${index + 1}`)
  const adapterId = asNonEmptyString(item.adapterId)
  const accountId = asNonEmptyString(item.accountId)
  const tenantId = asNonEmptyString(item.tenantId)
  const conversationId = asNonEmptyString(item.conversationId)
  const userIds = asStringList(item.userIds)
  const userGroupIds = asStringList(item.userGroupIds)
  const kinds = asStringList(item.kinds)
  const fields = asStringList(item.fields)
  const runtimeIds = asStringList(item.runtimeIds)
  const providerIds = asStringList(item.providerIds)
  const models = asQualifiedModels(item.models)
  const efforts = asStringList(item.efforts)
  const fastModes = asBooleanList(item.fastModes)
  const projectIds = asStringList(item.projectIds)

  const chips: RuleChip[] = []
  if (adapterId) chips.push({ key: 'adapter', label: humanizeAdapter(adapterId, zh) })
  if (kinds.length > 0) {
    chips.push({ key: 'kinds', label: kinds.map(kind => humanizeKind(kind, zh)).join(' · ') })
  }
  if (fields.length > 0) {
    const formattedFields = fields.map(field => humanizeField(field, zh)).join(' · ')
    chips.push({
      key: 'fields',
      label: zh ? `可改: ${formattedFields}` : `Fields: ${formattedFields}`,
      tone: 'accent',
    })
  }
  if (runtimeIds.length > 0) {
    const names = runtimeIds.map(humanizeRuntime)
    chips.push({
      key: 'runtimes',
      label: zh ? `运行时: ${formatPreviewList(names)}` : `Runtime: ${formatPreviewList(names)}`,
    })
  }
  if (providerIds.length > 0) {
    chips.push({
      key: 'providers',
      label: zh ? `服务商: ${formatPreviewList(providerIds)}` : `Provider: ${formatPreviewList(providerIds)}`,
    })
  }
  if (models.length > 0) {
    chips.push({
      key: 'models',
      label: zh ? `模型: ${formatPreviewList(models, 1)}` : `Model: ${formatPreviewList(models, 1)}`,
    })
  }
  if (efforts.length > 0) {
    const labels = efforts.map(effort => humanizeEffort(effort, zh))
    chips.push({
      key: 'efforts',
      label: zh ? `强度: ${formatPreviewList(labels, 3)}` : `Effort: ${formatPreviewList(labels, 3)}`,
    })
  }
  if (fastModes.length > 0) {
    const labels = fastModes.map(fast => humanizeFast(fast, zh))
    chips.push({ key: 'fast', label: `Fast: ${labels.join(' · ')}` })
  }
  if (projectIds.length > 0) {
    const names = projectIds.map(id => projectLabel(id, context.projects))
    chips.push({
      key: 'projects',
      label: zh ? `项目: ${formatPreviewList(names)}` : `Project: ${formatPreviewList(names)}`,
    })
  }
  if (accountId) chips.push({ key: 'account', label: zh ? '指定账号' : 'Account scoped', tone: 'muted' })
  if (tenantId) chips.push({ key: 'tenant', label: zh ? '指定企业' : 'Tenant scoped', tone: 'muted' })
  if (conversationId) chips.push({ key: 'conversation', label: zh ? '指定对话' : 'Chat scoped', tone: 'muted' })
  if (userIds.length > 0) {
    chips.push({
      key: 'users',
      label: zh ? `指定用户 (${userIds.length})` : `${userIds.length} user(s)`,
      tone: 'muted',
    })
  }
  if (userGroupIds.length > 0) {
    chips.push({
      key: 'groups',
      label: zh ? `指定用户组 (${userGroupIds.length})` : `${userGroupIds.length} group(s)`,
      tone: 'muted',
    })
  }

  const hasValueScope = runtimeIds.length > 0 || providerIds.length > 0 || models.length > 0 || efforts.length > 0
    || fastModes.length > 0 || projectIds.length > 0
  if (!hasValueScope && fields.length === 0) {
    chips.push({
      key: 'unrestricted',
      label: zh ? '全部维度不限' : 'All dimensions unrestricted',
      tone: 'muted',
    })
  } else if (!hasValueScope) {
    chips.push({
      key: 'values-unrestricted',
      label: zh ? '取值范围不限' : 'All values unrestricted',
      tone: 'muted',
    })
  }

  const details: RuleDetailEntry[] = []
  if (adapterId) details.push({ key: 'adapterId', label: zh ? '平台' : 'Platform', value: adapterId, mono: true })
  if (accountId) details.push({ key: 'accountId', label: zh ? '账号' : 'Account', value: accountId, mono: true })
  if (tenantId) details.push({ key: 'tenantId', label: zh ? '企业' : 'Tenant', value: tenantId, mono: true })
  if (conversationId) {
    details.push({ key: 'conversationId', label: zh ? '频道对话' : 'Conversation', value: conversationId, mono: true })
  }
  if (kinds.length > 0) {
    details.push({
      key: 'kinds',
      label: zh ? '对话类型' : 'Chat types',
      value: kinds.map(kind => humanizeKind(kind, zh)).join(' · '),
    })
  }
  if (userIds.length > 0) {
    details.push({ key: 'userIds', label: zh ? '用户名单' : 'Users', value: userIds.join(', '), mono: true })
  }
  if (userGroupIds.length > 0) {
    details.push({
      key: 'userGroupIds',
      label: zh ? '用户组' : 'User groups',
      value: userGroupIds.join(', '),
      mono: true,
    })
  }
  if (fields.length > 0) {
    details.push({
      key: 'fields',
      label: zh ? '可改字段' : 'Fields',
      value: fields.map(field => humanizeField(field, zh)).join(' · '),
    })
  }
  if (runtimeIds.length > 0) {
    details.push({
      key: 'runtimeIds',
      label: zh ? '运行时范围' : 'Runtimes',
      value: runtimeIds.map(humanizeRuntime).join(', '),
    })
  }
  if (providerIds.length > 0) {
    details.push({
      key: 'providerIds',
      label: zh ? '服务商范围' : 'Providers',
      value: providerIds.join(', '),
      mono: true,
    })
  }
  if (models.length > 0) {
    details.push({
      key: 'models',
      label: zh ? '模型范围' : 'Models',
      value: models.join(', '),
      mono: true,
    })
  }
  if (efforts.length > 0) {
    details.push({
      key: 'efforts',
      label: zh ? '强度范围' : 'Efforts',
      value: efforts.map(effort => humanizeEffort(effort, zh)).join(', '),
    })
  }
  if (fastModes.length > 0) {
    details.push({
      key: 'fastModes',
      label: zh ? 'Fast 范围' : 'Fast values',
      value: fastModes.map(fast => humanizeFast(fast, zh)).join(', '),
    })
  }
  if (projectIds.length > 0) {
    details.push({
      key: 'projectIds',
      label: zh ? '项目范围' : 'Projects',
      value: projectIds.map(id => projectLabel(id, context.projects)).join(', '),
      mono: true,
    })
  }

  return (
    <CollapsibleRuleCard
      kind="permission"
      effect={effect}
      badgeLabel={effect === 'allow' ? (zh ? '允许' : 'Allow') : (zh ? '禁止' : 'Deny')}
      name={ruleName}
      chips={chips}
      details={details}
      detailsNote={zh ? '未限制的维度默认不限。' : 'Unlisted dimensions are unrestricted by default.'}
      dragHandle={dragHandle}
      actions={actions}
      zh={zh}
    />
  )
}

export function ScopeRuleCard({
  item,
  index,
  dragHandle,
  actions,
  context,
}: ArrayEditorItemCardRenderProps & { readonly context: RuleCardContext }) {
  const zh = context.locale.startsWith('zh')
  const ruleName = asNonEmptyString(item.id) ?? (zh ? `默认规则 ${index + 1}` : `Scoped default ${index + 1}`)
  const adapterId = asNonEmptyString(item.adapterId)
  const accountId = asNonEmptyString(item.accountId)
  const tenantId = asNonEmptyString(item.tenantId)
  const conversationId = asNonEmptyString(item.conversationId)
  const userIds = asStringList(item.userIds)
  const userGroupIds = asStringList(item.userGroupIds)
  const kinds = asStringList(item.kinds)
  const settings = item.settings && typeof item.settings === 'object' && !Array.isArray(item.settings)
    ? item.settings as Record<string, unknown>
    : {}
  const runtime = asNonEmptyString(settings.runtime)
  const providerId = asNonEmptyString(settings.providerId)
  const model = asNonEmptyString(settings.model)
  const effort = asNonEmptyString(settings.effort)
  const fast = typeof settings.fast === 'boolean' ? settings.fast : undefined
  const projectId = asNonEmptyString(settings.projectId)

  const chips: RuleChip[] = []
  if (adapterId) chips.push({ key: 'adapter', label: humanizeAdapter(adapterId, zh) })
  if (kinds.length > 0) {
    chips.push({ key: 'kinds', label: kinds.map(kind => humanizeKind(kind, zh)).join(' · ') })
  }
  if (runtime) {
    chips.push({
      key: 'runtime',
      label: zh ? `运行时: ${humanizeRuntime(runtime)}` : `Runtime: ${humanizeRuntime(runtime)}`,
      tone: 'accent',
    })
  }
  if (providerId) chips.push({ key: 'provider', label: zh ? `服务商: ${providerId}` : `Provider: ${providerId}` })
  if (model) chips.push({ key: 'model', label: zh ? `模型: ${model}` : `Model: ${model}` })
  if (effort && effort !== 'inherit') {
    chips.push({
      key: 'effort',
      label: zh ? `强度: ${humanizeEffort(effort, zh)}` : `Effort: ${humanizeEffort(effort, zh)}`,
    })
  }
  if (fast !== undefined) chips.push({ key: 'fast', label: `Fast: ${humanizeFast(fast, zh)}` })
  if (projectId) {
    const label = projectLabel(projectId, context.projects)
    chips.push({ key: 'project', label: zh ? `项目: ${label}` : `Project: ${label}` })
  }
  if (chips.length === 0) {
    chips.push({ key: 'inherit', label: zh ? '全部继承默认' : 'Inherits all defaults', tone: 'muted' })
  }

  const details: RuleDetailEntry[] = []
  if (adapterId) details.push({ key: 'adapterId', label: zh ? '平台' : 'Platform', value: adapterId, mono: true })
  if (accountId) details.push({ key: 'accountId', label: zh ? '账号' : 'Account', value: accountId, mono: true })
  if (tenantId) details.push({ key: 'tenantId', label: zh ? '企业' : 'Tenant', value: tenantId, mono: true })
  if (conversationId) {
    details.push({ key: 'conversationId', label: zh ? '频道对话' : 'Conversation', value: conversationId, mono: true })
  }
  if (kinds.length > 0) {
    details.push({
      key: 'kinds',
      label: zh ? '对话类型' : 'Chat types',
      value: kinds.map(kind => humanizeKind(kind, zh)).join(' · '),
    })
  }
  if (userIds.length > 0) {
    details.push({ key: 'userIds', label: zh ? '用户名单' : 'Users', value: userIds.join(', '), mono: true })
  }
  if (userGroupIds.length > 0) {
    details.push({
      key: 'userGroupIds',
      label: zh ? '用户组' : 'User groups',
      value: userGroupIds.join(', '),
      mono: true,
    })
  }
  if (runtime) details.push({ key: 'runtime', label: zh ? '运行时' : 'Runtime', value: humanizeRuntime(runtime) })
  if (providerId) details.push({ key: 'providerId', label: zh ? '服务商' : 'Provider', value: providerId, mono: true })
  if (model) details.push({ key: 'model', label: zh ? '模型' : 'Model', value: model, mono: true })
  if (effort) details.push({ key: 'effort', label: zh ? '思考强度' : 'Effort', value: humanizeEffort(effort, zh) })
  if (fast !== undefined) details.push({ key: 'fast', label: 'Fast', value: humanizeFast(fast, zh) })
  if (projectId) {
    details.push({
      key: 'projectId',
      label: zh ? '项目' : 'Project',
      value: projectLabel(projectId, context.projects),
      mono: true,
    })
  }

  return (
    <CollapsibleRuleCard
      kind="scope"
      badgeLabel={zh ? '默认' : 'Default'}
      name={ruleName}
      chips={chips}
      details={details}
      detailsNote={zh ? '未设置的项继承上级默认。' : 'Unset fields inherit parent defaults.'}
      dragHandle={dragHandle}
      actions={actions}
      zh={zh}
    />
  )
}
