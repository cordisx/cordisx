import type { SemanticIconKey } from '../icon-theme-contracts.js'
import type { ChannelCredentialRef } from '../launcher/channel-credential-drafts.js'
import type { SchemaFormFieldGroupV1, SchemaFormFieldV1 } from '../ui.js'

export interface ChannelCredentialValues {
  appId: string
  tenantId: string
  secret: string
}

export const CHANNEL_CREDENTIAL_CONTROL_IDS = {
  appId: 'channel-credential-appId',
  tenantId: 'channel-credential-tenantId',
  secret: 'channel-credential-secret',
} as const satisfies Readonly<Record<keyof ChannelCredentialValues, string>>

export const CHANNEL_CREDENTIAL_FIELD_ICONS = {
  appId: 'navigation.plugins',
  tenantId: 'content.layers',
  secret: 'content.key',
} as const satisfies Readonly<Record<keyof ChannelCredentialValues, SemanticIconKey>>

export function invalidChannelTenant(value: string): boolean {
  return value !== '' && !value.trim() || value.length > 512 || /[\u0000-\u001f]/u.test(value)
}

export function channelFieldErrorsRecord(errors: ReadonlyMap<string, string>): Readonly<Record<string, string>> {
  const record: Record<string, string> = {}
  for (const [id, message] of errors) {
    const key = id.startsWith('channel-') ? id.slice('channel-'.length) : id
    record[key] = message
  }
  return record
}

export function channelCredentialSchemaFields(input: {
  readonly account?: ChannelCredentialRef
  readonly zh: boolean
  readonly busy?: boolean
  readonly optionalSecret?: boolean
  readonly includeSecret?: boolean
  readonly group?: SchemaFormFieldGroupV1
}): SchemaFormFieldV1[] {
  const hasAccount = input.account !== undefined
  const boundTenant = hasAccount && input.account.tenantId !== ''
  const groupProp = input.group === undefined ? {} : { group: input.group }
  const fields: SchemaFormFieldV1[] = [
    {
      key: 'appId',
      type: 'string',
      label: 'App ID',
      required: !hasAccount,
      readOnly: hasAccount,
      copyable: hasAccount,
      disabled: input.busy === true || hasAccount,
      ...groupProp,
    },
    {
      key: 'tenantId',
      type: 'string',
      label: boundTenant
        ? (input.zh ? '租户 ID' : 'Tenant ID')
        : input.zh
        ? '租户 ID（留空尝试自动查询）'
        : 'Tenant ID (leave blank to try automatic lookup)',
      ...(boundTenant
        ? {}
        : {
          description: input.zh
            ? '填写应用所属企业的 tenant_key（例如该应用可信事件的 header.tenant_key），不是 App ID。留空时需要应用已开通并发布 tenant:tenant:readonly；在开放平台的应用「权限管理」中申请，发布并等待审核后重试。'
            : 'Enter the application tenant’s tenant_key (for example, header.tenant_key in a trusted event for this app), not its App ID. Automatic lookup requires tenant:tenant:readonly: request it in the application’s Permissions page, publish the change, wait for approval, and retry.',
        }),
      readOnly: boundTenant,
      copyable: boundTenant,
      disabled: input.busy === true || boundTenant,
      ...groupProp,
    },
  ]
  if (input.includeSecret !== false) {
    fields.push({
      key: 'secret',
      type: 'string',
      secret: true,
      label: 'App Secret (App Key)',
      required: input.optionalSecret !== true,
      ...(input.optionalSecret === true
        ? { description: input.zh ? '留空保留当前密钥' : 'Leave blank to keep the current secret' }
        : {}),
      disabled: input.busy === true,
      ...groupProp,
    })
  }
  return fields
}

export function validateChannelCredentialValues(values: ChannelCredentialValues, zh: boolean): Map<string, string> {
  const errors = new Map<string, string>()
  for (const id of ['appId', 'tenantId', 'secret'] as const) {
    const value = values[id]
    if (
      (id === 'tenantId' ? invalidChannelTenant(value) : !value.trim())
      || value.length > (id === 'secret' ? 16384 : 512)
      || /[\u0000-\u001f]/u.test(value) || id === 'appId' && !/^cli_[A-Za-z0-9_]+$/u.test(value)
    ) {
      errors.set(`channel-${id}`, zh ? '请检查此项' : 'Please check this value')
    }
  }
  return errors
}

export function channelCredentialFailure(code: string | undefined, zh: boolean): { id: string; message: string } {
  const tenant = code === 'TENANT_DISCOVERY_PERMISSION_DENIED' || code === 'TENANT_DISCOVERY_FAILED'
    || code === 'TENANT_MISMATCH'
  return {
    id: tenant ? 'channel-tenantId' : 'channel-secret',
    message: code === 'TENANT_MISMATCH'
      ? zh
        ? '填写的租户 ID 与应用所属企业不一致，请核对 tenant_key，或留空以自动查询。'
        : 'The tenant ID does not match the application’s tenant. Check its tenant_key or leave the field blank for automatic lookup.'
      : code === 'TENANT_DISCOVERY_PERMISSION_DENIED'
      ? zh
        ? '自动查询需要开通并发布 tenant:tenant:readonly 权限，也可手动填写租户 ID。'
        : 'Automatic lookup needs the published tenant:tenant:readonly scope. You can also enter the Tenant ID.'
      : code === 'TENANT_DISCOVERY_FAILED'
      ? zh
        ? '租户 ID 查询失败，请检查网络与应用配置，或手动填写租户 ID。'
        : 'Tenant lookup failed. Check the network and application settings, or enter the Tenant ID.'
      : code === 'CREDENTIAL_VALIDATION_FAILED'
      ? zh
        ? '应用凭据验证失败，请检查 App ID、App Secret 和网络后重试。'
        : 'Application credential validation failed. Check the App ID, App Secret, and network, then retry.'
      : zh
      ? '凭据未保存，请检查后重试'
      : 'Credentials were not saved. Please try again',
  }
}
