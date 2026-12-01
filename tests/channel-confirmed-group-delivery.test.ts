import { expect, it } from 'vitest'
import {
  confirmedDeliveryTexts,
  confirmedGroupDeliveryText,
} from '../packages/channel-runtime/src/consumer-readback.js'
import type { ChannelStoreState } from '../packages/channel-runtime/src/store.js'

it('reads only a confirmed delivery owned by the caller and addressed to the exact group', () => {
  const caller = { pluginId: 'consumer', generation: '1' } as never
  const target = {
    adapterId: 'adapter',
    accountId: 'account',
    tenantId: 'tenant',
    conversationId: 'group',
    kind: 'group' as const,
  }
  const record = {
    caller,
    target,
    status: 'sent',
    externalMessageId: 'confirmed',
    text: 'synthetic reply',
    attempts: 1,
  }
  const state = { outbox: { receipt: record } } as unknown as ChannelStoreState
  expect(confirmedGroupDeliveryText(state, 'receipt', caller, target)).toBe('synthetic reply')
  expect(confirmedGroupDeliveryText(state, 'receipt', { pluginId: 'other' } as never, target)).toBeUndefined()
  expect(confirmedGroupDeliveryText(state, 'receipt', caller, { ...target, conversationId: 'other' })).toBeUndefined()
  expect(confirmedGroupDeliveryText(state, 'receipt', caller, { ...target, tenantId: 'other' })).toBeUndefined()
  record.status = 'unknown'
  expect(confirmedGroupDeliveryText(state, 'receipt', caller, target)).toBeUndefined()
  record.status = 'sent'
  record.externalMessageId = ''
  expect(confirmedGroupDeliveryText(state, 'receipt', caller, target)).toBeUndefined()
})

it('returns only exact, confirmed text replies for the requesting launcher', () => {
  const caller = { pluginId: 'consumer', generation: '1' } as never
  const target = {
    adapterId: 'adapter',
    accountId: 'account',
    tenantId: 'tenant',
    conversationId: 'chat',
    kind: 'direct' as const,
    threadId: 'thread',
    semantics: 'topic' as const,
  }
  const record = {
    caller,
    target,
    status: 'sent',
    externalMessageId: 'confirmed',
    kind: 'reply',
    text: 'x'.repeat(2050),
    attempts: 1,
  }
  const state = { outbox: { receipt: record } } as unknown as ChannelStoreState
  expect(confirmedDeliveryTexts(state, [{ id: 'receipt', target }], caller)).toEqual([
    { text: 'x'.repeat(2048), truncated: true },
  ])
  expect(confirmedDeliveryTexts(state, [{ id: 'receipt', target: { ...target, threadId: 'other' } }], caller))
    .toEqual([undefined])
  expect(confirmedDeliveryTexts(state, [{ id: 'receipt', target }], { pluginId: 'other' } as never))
    .toEqual([undefined])
  record.status = 'unknown'
  expect(confirmedDeliveryTexts(state, [{ id: 'receipt', target }], caller)).toEqual([undefined])
  record.status = 'sent'
  record.externalMessageId = ''
  expect(confirmedDeliveryTexts(state, [{ id: 'receipt', target }], caller)).toEqual([undefined])
})
