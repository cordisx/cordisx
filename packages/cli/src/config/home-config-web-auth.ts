import { nonEmptyString, record, rejectUnknownKeys } from './home-config-values.js'

/** Deployer-configurable LAN/public web access listener and canonical share origin. */
export interface HomeConfigWebAccess {
  readonly enabled?: boolean
  readonly bindHost?: string
  readonly port?: number
  readonly publicOrigin?: string
}

/** Deployer-configurable Feishu OAuth login & self-registration settings. */
export interface HomeConfigFeishuAuth {
  readonly enabled?: boolean
  readonly useChannelFeishuApp?: boolean
  readonly appId?: string
  readonly appSecretEnv?: string
  readonly redirectUri?: string
  readonly autoApproveAdminOpenIds?: readonly string[]
  readonly bootstrapFirstFeishuAdmin?: boolean
  readonly allowSelfRegistration?: boolean
}

/** Host web authentication configuration. */
export interface HomeConfigAuth {
  readonly feishu?: HomeConfigFeishuAuth
}

function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
  return value
}

function parseOriginOrUrl(value: unknown, label: string, requireOriginOnly: boolean): string | undefined {
  if (value === undefined) return undefined
  const raw = nonEmptyString(value, label)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials`)
  }
  if (requireOriginOnly) {
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error(`${label} must be an origin without path, query, or hash`)
    }
    return parsed.origin
  }
  return parsed.href
}

export function parseHomeConfigWebAccess(value: unknown, label = 'config.webAccess'): HomeConfigWebAccess {
  const input = record(value, label)
  rejectUnknownKeys(input, ['enabled', 'bindHost', 'port', 'publicOrigin'], label)
  const enabled = parseOptionalBoolean(input.enabled, `${label}.enabled`)
  const bindHost = input.bindHost === undefined ? undefined : nonEmptyString(input.bindHost, `${label}.bindHost`)
  if (bindHost !== undefined && !/^[A-Za-z0-9.:[\]-]{1,255}$/u.test(bindHost)) {
    throw new Error(`${label}.bindHost is invalid`)
  }
  let port: number | undefined
  if (input.port !== undefined) {
    if (!Number.isInteger(input.port) || (input.port as number) < 0 || (input.port as number) > 65535) {
      throw new Error(`${label}.port must be an integer between 0 and 65535`)
    }
    port = input.port as number
  }
  const publicOrigin = parseOriginOrUrl(input.publicOrigin, `${label}.publicOrigin`, true)
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(bindHost === undefined ? {} : { bindHost }),
    ...(port === undefined ? {} : { port }),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
  }
}

export function parseHomeConfigFeishuAuth(value: unknown, label = 'config.auth.feishu'): HomeConfigFeishuAuth {
  const input = record(value, label)
  rejectUnknownKeys(input, [
    'enabled',
    'useChannelFeishuApp',
    'appId',
    'appSecretEnv',
    'redirectUri',
    'autoApproveAdminOpenIds',
    'bootstrapFirstFeishuAdmin',
    'allowSelfRegistration',
  ], label)
  const enabled = parseOptionalBoolean(input.enabled, `${label}.enabled`)
  const useChannelFeishuApp = parseOptionalBoolean(input.useChannelFeishuApp, `${label}.useChannelFeishuApp`)
  const appId = input.appId === undefined ? undefined : nonEmptyString(input.appId, `${label}.appId`)
  const appSecretEnv = input.appSecretEnv === undefined
    ? undefined
    : nonEmptyString(input.appSecretEnv, `${label}.appSecretEnv`)
  if (appSecretEnv !== undefined && !/^[A-Z_][A-Z0-9_]{0,127}$/u.test(appSecretEnv)) {
    throw new Error(`${label}.appSecretEnv must be a valid environment variable name`)
  }
  const redirectUri = parseOriginOrUrl(input.redirectUri, `${label}.redirectUri`, false)
  let autoApproveAdminOpenIds: readonly string[] | undefined
  if (input.autoApproveAdminOpenIds !== undefined) {
    if (!Array.isArray(input.autoApproveAdminOpenIds) || input.autoApproveAdminOpenIds.length > 128) {
      throw new Error(`${label}.autoApproveAdminOpenIds must be an array of at most 128 openIds`)
    }
    const ids = input.autoApproveAdminOpenIds.map((entry, idx) =>
      nonEmptyString(entry, `${label}.autoApproveAdminOpenIds[${idx}]`)
    )
    autoApproveAdminOpenIds = [...new Set(ids)]
  }
  const bootstrapFirstFeishuAdmin = parseOptionalBoolean(
    input.bootstrapFirstFeishuAdmin,
    `${label}.bootstrapFirstFeishuAdmin`,
  )
  const allowSelfRegistration = parseOptionalBoolean(input.allowSelfRegistration, `${label}.allowSelfRegistration`)
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(useChannelFeishuApp === undefined ? {} : { useChannelFeishuApp }),
    ...(appId === undefined ? {} : { appId }),
    ...(appSecretEnv === undefined ? {} : { appSecretEnv }),
    ...(redirectUri === undefined ? {} : { redirectUri }),
    ...(autoApproveAdminOpenIds === undefined ? {} : { autoApproveAdminOpenIds }),
    ...(bootstrapFirstFeishuAdmin === undefined ? {} : { bootstrapFirstFeishuAdmin }),
    ...(allowSelfRegistration === undefined ? {} : { allowSelfRegistration }),
  }
}

export function parseHomeConfigAuth(value: unknown, label = 'config.auth'): HomeConfigAuth {
  const input = record(value, label)
  rejectUnknownKeys(input, ['feishu'], label)
  const feishu = input.feishu === undefined ? undefined : parseHomeConfigFeishuAuth(input.feishu, `${label}.feishu`)
  return {
    ...(feishu === undefined ? {} : { feishu }),
  }
}
