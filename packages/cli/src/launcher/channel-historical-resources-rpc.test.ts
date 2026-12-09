import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { channelHistoricalResourcesRpc } from './channel-historical-resources-rpc.js'
import { CHANNEL_CONVERSATION_POLICY_INITIAL, parseChannelConversationPolicy } from './channel-conversation-policy.js'
import { authorizeChannelResource } from './channel-resource-permissions.js'

const account = { adapterId: 'feishu', accountId: 'app', tenantId: 'tenant' }
const source: ChannelEventRef = {
  ...account,
  conversationId: 'oc_chat',
  kind: 'group',
  threadId: 'om_root',
  semantics: 'reply-chain',
  eventId: 'incoming',
  messageId: 'om_incoming',
  actor: { ...account, userId: 'ou_actor' },
}
const input = { account, conversationId: 'oc_chat', kind: 'group', messageId: 'om_old', index: 0 }
const policy = {
  ...CHANNEL_CONVERSATION_POLICY_INITIAL,
  enabled: true,
  rules: [{
    id: 'resource',
    action: 'command' as const,
    effect: 'allow' as const,
    commands: ['resource-read'],
    userIds: ['ou_actor'],
  }],
}
const context = () => ({
  current: {
    accounts: () => [{ ref: account, state: 'ready' }],
    readMessage: vi.fn(async (_source: ChannelEventRef, messageId: string) => ({
      status: 'ok' as const,
      message: { messageId, ...(messageId === 'om_incoming' ? { parentId: 'om_old' } : {}) },
    })),
    historicalResource: vi.fn(async () => ({ status: 'ok', resource: { state: 'not-prepared' } })),
  },
  source,
  caller: 'session',
  active: () => true,
  consumer: { commandAllowed: () => true, policy: () => ({ policy }) },
})

describe('historical resource RPC authorization', () => {
  it('requires explicit resource-read allow, does not inherit generic/history/send grants', () => {
    expect(parseChannelConversationPolicy(policy).rules[0]?.commands).toEqual(['resource-read'])
    for (const commands of [undefined, ['history'], ['send'], ['forward-read']]) {
      const rule = {
        id: 'generic',
        action: 'command' as const,
        effect: 'allow' as const,
        ...(commands ? { commands } : {}),
      }
      expect(() => authorizeChannelResource({ ...policy, rules: [rule] }, source)).toThrow(
        'CHANNEL_RESOURCE_PERMISSION_DENIED',
      )
    }
    expect(() => authorizeChannelResource(policy, source)).not.toThrow()
    expect(() =>
      authorizeChannelResource({
        ...policy,
        rules: [...policy.rules, { id: 'deny', action: 'command', effect: 'deny' }],
      }, source)
    ).toThrow('CHANNEL_RESOURCE_PERMISSION_DENIED')
  })
  it('reads attachments from non-reply-chain messages and other accessible conversations on the same account', async () => {
    const ctx = context()
    await channelHistoricalResourcesRpc({ ...input, offset: 0, length: 65536 }, account, ctx, 'resource-read')
    expect(ctx.current.readMessage.mock.calls.map(call => call[1])).toEqual(['om_old'])
    expect(ctx.current.historicalResource).toHaveBeenCalledWith(
      {
        ...account,
        conversationId: 'oc_chat',
        kind: 'group',
        threadId: 'oc_chat',
        semantics: 'conversation',
        eventId: 'om_old',
        messageId: 'om_old',
        actor: source.actor,
      },
      'om_old',
      0,
      false,
      'session',
      expect.any(Function),
      { offset: 0, length: 65536 },
      expect.any(AbortSignal),
      expect.any(Function),
    )
    expect(
      await channelHistoricalResourcesRpc({ ...input, messageId: 'om_sibling' }, account, ctx, 'resource-refetch'),
    ).toEqual({ status: 'ok', resource: { state: 'not-prepared' } })
    expect(
      await channelHistoricalResourcesRpc(
        { ...input, conversationId: 'oc_other', kind: 'direct', messageId: 'om_other_file' },
        account,
        ctx,
        'resource-status',
      ),
    ).toEqual({ status: 'ok', resource: { state: 'not-prepared' } })
    expect(ctx.current.readMessage).toHaveBeenLastCalledWith(
      {
        ...account,
        conversationId: 'oc_other',
        kind: 'direct',
        threadId: 'oc_other',
        semantics: 'conversation',
        eventId: 'om_other_file',
        messageId: 'om_other_file',
        actor: source.actor,
      },
      'om_other_file',
    )
    expect(ctx.current.historicalResource).toHaveBeenCalledTimes(3)
  })
  it('rejects raw keys, URLs, invalid inputs, policy denials, unready accounts and cross-account mismatches before SDK reads', async () => {
    const ctx = context()
    for (
      const value of [
        { ...input, fileKey: 'key' },
        { ...input, url: 'https://example.test' },
        { ...input, offset: 0, length: 65537 },
        { ...input, index: -1 },
        { ...input, conversationId: 'bad_chat' },
        { ...input, kind: 'topic' },
      ]
    ) {
      await expect(channelHistoricalResourcesRpc(value, account, ctx, 'resource-read')).rejects.toThrow(
        'INVALID_REQUEST',
      )
    }
    await expect(
      channelHistoricalResourcesRpc(input, { ...account, tenantId: 'other' }, ctx, 'resource-status'),
    ).rejects.toThrow('CHANNEL_SOURCE_SCOPE_MISMATCH')
    await expect(
      channelHistoricalResourcesRpc(input, account, {
        ...ctx,
        consumer: { commandAllowed: () => false, policy: () => ({ policy }) },
      }, 'resource-status'),
    ).rejects.toThrow('CHANNEL_POLICY_DENIED')
    await expect(
      channelHistoricalResourcesRpc(input, account, {
        ...ctx,
        consumer: {
          commandAllowed: () => true,
          policy: () => ({ policy: { ...policy, rules: [] } }),
        },
      }, 'resource-status'),
    ).rejects.toThrow('CHANNEL_RESOURCE_PERMISSION_DENIED')
    await expect(
      channelHistoricalResourcesRpc(input, account, {
        ...ctx,
        current: { ...ctx.current, accounts: () => [{ ref: account, state: 'offline' }] },
      }, 'resource-status'),
    ).rejects.toThrow('CONNECTION_NOT_READY')
    await expect(
      channelHistoricalResourcesRpc(input, account, { ...ctx, active: () => false }, 'resource-status'),
    ).rejects.toThrow('CHANNEL_GENERATION_CHANGED')
    expect(ctx.current.readMessage).not.toHaveBeenCalled()
  })
  it('bounds the entire resource operation and does not continue after late message resolution', async () => {
    vi.useFakeTimers()
    const ctx = context()
    let resolve!: (value: { status: 'ok'; message: { messageId: string; parentId?: string } }) => void
    ctx.current.readMessage.mockImplementationOnce(() =>
      new Promise(done => {
        resolve = done
      })
    )
    try {
      const result = channelHistoricalResourcesRpc(input, account, ctx, 'resource-refetch').catch(error =>
        error.message
      )
      await vi.advanceTimersByTimeAsync(75_001)
      expect(await result).toBe('HISTORICAL_RESOURCE_TIMEOUT')
      resolve({ status: 'ok', message: { messageId: 'om_old' } })
      await vi.advanceTimersByTimeAsync(1)
      expect(ctx.current.readMessage).toHaveBeenCalledTimes(1)
      expect(ctx.current.historicalResource).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
  it('does not time out an attachment transfer that keeps making progress', async () => {
    vi.useFakeTimers()
    const ctx = context()
    let report!: () => void
    let finish!: (value: { status: 'ok'; resource: { state: 'not-prepared' } }) => void
    ctx.current.historicalResource = vi.fn(async (...args: unknown[]) => {
      report = args[8] as () => void
      return await new Promise(resolve => {
        finish = resolve
      })
    })
    try {
      const result = channelHistoricalResourcesRpc(input, account, ctx, 'resource-refetch')
      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(50_000)
      report()
      await vi.advanceTimersByTimeAsync(50_000)
      report()
      finish({ status: 'ok', resource: { state: 'not-prepared' } })
      expect(await result).toEqual({ status: 'ok', resource: { state: 'not-prepared' } })
    } finally {
      vi.useRealTimers()
    }
  })
})
