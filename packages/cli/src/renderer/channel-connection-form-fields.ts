import type { ChannelManagerSelectorV2 } from '@cordisx/protocol/channel-manager/v2'
import type { SemanticIconKey } from '../icon-theme-contracts.js'
import type { ChannelCredentialRef } from '../launcher/channel-credential-drafts.js'
import type { SchemaFormFieldGroupV1, SchemaFormFieldV1 } from '../ui.js'
import {
  CHANNEL_CREDENTIAL_CONTROL_IDS,
  CHANNEL_CREDENTIAL_FIELD_ICONS,
  channelCredentialSchemaFields,
  invalidChannelTenant,
  validateChannelCredentialValues,
} from './channel-credential-fields.js'

export interface ChannelConnectionFormValues {
  appId: string
  tenantId: string
  secret: string
  displayName: string
  groupMode: 'none' | 'mentions' | 'all'
}

export const CHANNEL_CONNECTION_CONTROL_IDS = {
  ...CHANNEL_CREDENTIAL_CONTROL_IDS,
  displayName: 'channel-connection-displayName',
  groupMode: 'channel-connection-groupMode',
} as const satisfies Readonly<Record<keyof ChannelConnectionFormValues, string>>

export const CHANNEL_CONNECTION_FIELD_ICONS = {
  ...CHANNEL_CREDENTIAL_FIELD_ICONS,
  displayName: 'content.tags',
  groupMode: 'navigation.channels',
} as const satisfies Readonly<Record<keyof ChannelConnectionFormValues, SemanticIconKey>>

export const channelGroupMode = (selectors: readonly string[]): ChannelConnectionFormValues['groupMode'] =>
  selectors.includes('group') ? 'all' : selectors.includes('mentions') ? 'mentions' : 'none'

export const channelReceiveSelectors = (
  mode: ChannelConnectionFormValues['groupMode'],
): readonly ChannelManagerSelectorV2[] =>
  mode === 'all' ? ['direct', 'group'] : mode === 'mentions' ? ['direct', 'mentions'] : ['direct']

export function channelConnectionFormFields(input: {
  readonly account: ChannelCredentialRef
  readonly zh: boolean
  readonly busy: boolean
  readonly writable: boolean
  readonly credentialWritable: boolean
  readonly credentialsAvailable: boolean
}): SchemaFormFieldV1[] {
  const pendingTenant = input.account.tenantId === ''
  const credentialsGroup: SchemaFormFieldGroupV1 = {
    id: 'credentials',
    title: input.zh ? '连接凭证' : 'Connection credentials',
  }
  const settingsGroup: SchemaFormFieldGroupV1 = {
    id: 'settings',
    title: input.zh ? '显示与接收设置' : 'Display & reception',
  }
  const fields: SchemaFormFieldV1[] = []
  if (input.credentialsAvailable) {
    fields.push(
      ...channelCredentialSchemaFields({
        account: input.account,
        zh: input.zh,
        busy: input.busy || !(pendingTenant ? input.writable : input.credentialWritable),
        optionalSecret: true,
        includeSecret: !pendingTenant,
        group: credentialsGroup,
      }),
    )
  }
  if (!pendingTenant) {
    const disabled = input.busy || !input.writable
    fields.push(
      {
        key: 'displayName',
        type: 'string',
        label: input.zh ? '显示名称' : 'Display name',
        required: true,
        disabled,
        group: settingsGroup,
      },
      {
        key: 'groupMode',
        type: 'select',
        label: input.zh ? '接收群消息' : 'Group reception',
        description: input.zh
          ? '可保存全部群消息；自动回复仍需 @ 机器人或匹配唤醒词。'
          : 'All group messages can be stored; replies still require a bot mention or a wake prefix.',
        required: true,
        disabled,
        group: settingsGroup,
        options: [
          { value: 'none', label: input.zh ? '仅私聊' : 'Direct messages only' },
          { value: 'mentions', label: input.zh ? '私聊与 @ 机器人消息' : 'Direct messages and bot mentions' },
          { value: 'all', label: input.zh ? '私聊和全部群消息' : 'Direct and all group messages' },
        ],
      },
    )
  }
  return fields
}

export function validateChannelConnectionForm(
  values: ChannelConnectionFormValues,
  zh: boolean,
  pendingTenant: boolean,
): Map<string, string> {
  const errors = values.secret ? validateChannelCredentialValues(values, zh) : new Map<string, string>()
  if (pendingTenant && invalidChannelTenant(values.tenantId)) {
    errors.set('channel-tenantId', zh ? '请检查此项' : 'Please check this value')
  }
  if (!values.displayName.trim() || values.displayName.length > 240 || /[\u0000-\u001f]/u.test(values.displayName)) {
    errors.set(
      'channel-displayName',
      zh ? '请输入有效的显示名称（最多 240 个字符）' : 'Enter a valid name (up to 240 characters)',
    )
  }
  if (!['none', 'mentions', 'all'].includes(values.groupMode)) {
    errors.set('channel-groupMode', zh ? '请选择接收范围' : 'Select a reception mode')
  }
  return errors
}
