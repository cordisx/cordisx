import type { ChannelConversationPolicyV3 } from '@cordisx/protocol/channel-conversation-policy/v3'
import type { ChannelSettingsFormSectionV1 } from '@cordisx/protocol/channel-manager/v11'
import type { SemanticIconKey } from '../icon-theme-contracts.js'
import type { ChannelConversationPolicy } from '../launcher/channel-conversation-policy.js'

export type ChannelPolicyFormSection = Exclude<ChannelSettingsFormSectionV1, 'new-chats'>
export type ChannelPolicyFormInput =
  & ChannelConversationPolicyV3
  & Pick<ChannelConversationPolicy, 'dispatchMode' | 'dispatchModes' | 'coordinator'>

export const channelCoordinatorFieldPaths = [
  'coordinator.defaultRuntime',
  'coordinator.defaultProviderId',
  'coordinator.defaultModel',
  'coordinator.rolePolicies',
] as const

export const channelPolicySectionFields = {
  messages: [
    'enabled',
    'autoCreate',
    'autoReply',
    'replyMode',
    'replyFallbackMode',
    'replyModes',
    'groupReception',
    'wakePrefixes',
    'dispatchMode',
    'dispatchModes',
    'coordinator',
  ],
  permissions: ['groups', 'rules'],
  organization: ['sidebarGrouping', 'sidebarGroup'],
} as const
export const channelPolicyFieldIcons = {
  enabled: 'action.submit',
  autoCreate: 'action.add',
  autoReply: 'action.share',
  replyMode: 'navigation.channels',
  replyFallbackMode: 'action.back',
  replyModes: 'content.layers',
  groupReception: 'navigation.overview',
  groups: 'content.panel',
  rules: 'content.key',
  wakePrefixes: 'content.tags',
  dispatchMode: 'agent.turn-control',
  dispatchModes: 'navigation.routes',
  'coordinator.defaultRuntime': 'navigation.runtime',
  'coordinator.defaultProviderId': 'navigation.store',
  'coordinator.defaultModel': 'agent.reasoning',
  'coordinator.rolePolicies': 'trust.certified',
  sidebarGrouping: 'content.folder',
  sidebarGroup: 'action.edit',
} as const satisfies Readonly<Record<string, SemanticIconKey>>

const replyChoiceIcons = {
  agent: 'agent.reasoning',
  conversation: 'navigation.channels',
  reply: 'action.back',
  thread: 'content.layers',
  none: 'action.disable',
} as const

export const channelPolicyChoiceIcons = {
  replyMode: replyChoiceIcons,
  replyFallbackMode: replyChoiceIcons,
  groupReception: { mentions: 'content.tags', all: 'navigation.overview' },
  dispatchMode: { direct: 'navigation.channels', coordinator: 'content.layers' },
  sidebarGrouping: { inherit: 'content.folder', custom: 'action.edit', none: 'action.disable' },
} as const satisfies Readonly<Record<string, Readonly<Record<string, SemanticIconKey>>>>

const replyChoiceLabels = {
  agent: '自主选择',
  conversation: '主消息流',
  reply: '引用回复',
  thread: '话题回复',
} as const

const dispatchChoiceLabels = {
  direct: '直接单会话',
  coordinator: '协调器并行',
} as const

export const channelPolicyChoiceLabels = {
  replyMode: replyChoiceLabels,
  replyFallbackMode: replyChoiceLabels,
  groupReception: { mentions: '仅提及', all: '全部接收' },
  dispatchMode: dispatchChoiceLabels,
  sidebarGrouping: { custom: '自定义', none: '不分组' },
  'replyModes.mode': replyChoiceLabels,
  'replyModes.fallbackMode': replyChoiceLabels,
  'dispatchModes.mode': dispatchChoiceLabels,
  'rules.action': { dispatch: '交给模型' },
} as const

export function hasCoordinatorConfiguration(value: Readonly<Record<string, unknown>>): boolean {
  if (value.dispatchMode === 'coordinator') return true
  if (
    Array.isArray(value.dispatchModes)
    && value.dispatchModes.some(
      rule => rule !== null && typeof rule === 'object' && (rule as Record<string, unknown>).mode === 'coordinator',
    )
  ) {
    return true
  }
  const coordinator = value.coordinator
  if (!coordinator || typeof coordinator !== 'object' || Array.isArray(coordinator)) return false
  const record = coordinator as Record<string, unknown>
  return Boolean(
    (typeof record.defaultRuntime === 'string' && record.defaultRuntime.trim())
      || (typeof record.defaultProviderId === 'string' && record.defaultProviderId.trim())
      || (typeof record.defaultModel === 'string' && record.defaultModel.trim())
      || (Array.isArray(record.rolePolicies) && record.rolePolicies.length > 0),
  )
}

export function channelPolicyVisibleFieldPaths(
  section: ChannelPolicyFormSection,
  value: Readonly<Record<string, unknown>>,
): readonly string[] {
  const showCoordinator = hasCoordinatorConfiguration(value)
  return channelPolicySectionFields[section].flatMap(field => {
    if (field === 'sidebarGroup') return value.sidebarGrouping === 'custom' ? [field] : []
    if (field === 'coordinator') return showCoordinator ? [...channelCoordinatorFieldPaths] : []
    return [field]
  })
}

export function channelPolicyFormValue(
  policy: ChannelPolicyFormInput,
  workflowFields: boolean,
): Record<string, unknown> {
  const value = structuredClone(policy) as unknown as Record<string, unknown>
  if (!workflowFields) return value
  const coordinator = policy.coordinator
  return {
    ...value,
    sidebarGrouping: value.sidebarGroup === null
      ? 'none'
      : typeof value.sidebarGroup === 'string'
      ? 'custom'
      : 'inherit',
    sidebarGroup: typeof value.sidebarGroup === 'string' ? value.sidebarGroup : '',
    dispatchMode: policy.dispatchMode ?? 'direct',
    dispatchModes: structuredClone(policy.dispatchModes ?? []),
    coordinator: {
      defaultRuntime: coordinator?.defaultRuntime ?? '',
      defaultProviderId: coordinator?.defaultProviderId ?? '',
      defaultModel: coordinator?.defaultModel ?? '',
      rolePolicies: structuredClone(coordinator?.rolePolicies ?? []),
    },
  }
}

/** Read the latest complete policy, then update only fields represented by the current tab. */
export function mergeChannelPolicySection(
  latest: ChannelPolicyFormInput,
  value: Record<string, unknown>,
  section: ChannelPolicyFormSection,
): Record<string, unknown> {
  const merged = structuredClone(latest) as unknown as Record<string, unknown>
  for (const key of channelPolicySectionFields[section]) {
    if (key === 'sidebarGrouping') continue
    if (value[key] === undefined) delete merged[key]
    else merged[key] = structuredClone(value[key])
  }
  return merged
}

export function channelPolicySectionChanged(
  latest: ChannelPolicyFormInput,
  baseline: Readonly<Record<string, unknown>>,
  section: ChannelPolicyFormSection,
): boolean {
  const current = channelPolicyFormValue(latest, true)
  return channelPolicySectionFields[section].some(key => JSON.stringify(current[key]) !== JSON.stringify(baseline[key]))
}
