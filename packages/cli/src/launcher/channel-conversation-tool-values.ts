import type { ChannelTenantRef } from '@cordisx/channel-runtime'

export const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_REQUEST')
  return value as Record<string, unknown>
}

export const text = (value: unknown, maximum = 512, multiline = false): string => {
  if (
    typeof value !== 'string' || !value.trim() || value.length > maximum
    || (multiline ? /\0/u : /[\0\r\n]/u).test(value)
  ) throw new Error('INVALID_REQUEST')
  return value
}

export const remoteHistoryTime = (value: unknown): string =>
  typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value, 12)

export const sameAccount = (left: ChannelTenantRef, right: ChannelTenantRef) =>
  left.adapterId === right.adapterId && left.accountId === right.accountId && left.tenantId === right.tenantId
