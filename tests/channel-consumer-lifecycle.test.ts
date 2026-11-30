import { expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  channelConsumerBusy,
  ChannelConsumerLifecycle,
} from '../packages/cli/src/launcher/channel-consumer-lifecycle.js'
import type { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { ChannelConversationConsumer } from '../packages/cli/src/launcher/channel-conversation-consumer.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'

it('waits for the current pump and prevents new callbacks until resumed', async () => {
  let finish!: () => void
  const pump = new Promise<void>(resolve => finish = resolve)
  let currentPump: Promise<void> | undefined = pump
  const resumed = vi.fn()
  const lifecycle = new ChannelConsumerLifecycle({ pump: () => currentPump, busy: () => false, resume: resumed })
  const pending = lifecycle.suspend()
  expect(lifecycle.suspended).toBe(false)
  currentPump = undefined
  finish()
  await pending
  expect(lifecycle.suspended).toBe(true)
  await expect(lifecycle.callback(async () => 'result')).rejects.toThrow('CHANNEL_LIFECYCLE_BUSY')
  lifecycle.resume()
  expect(await lifecycle.callback(async () => 'result')).toBe('result')
  expect(resumed).toHaveBeenCalledOnce()
})

it('refuses to suspend while a callback, delivery, or Channel job is active', async () => {
  let finish!: () => void
  const lifecycle = new ChannelConsumerLifecycle({ pump: () => undefined, busy: () => false, resume: () => {} })
  const callback = lifecycle.callback(() => new Promise<void>(resolve => finish = resolve))
  await expect(lifecycle.suspend()).rejects.toThrow('CHANNEL_LIFECYCLE_BUSY')
  expect(lifecycle.suspended).toBe(false)
  finish()
  await callback
  const state = (jobs: unknown) => ({ jobs }) as ReturnType<ChannelConversationStore['snapshot']>
  expect(channelConsumerBusy(state({ a: { state: 'running' } }), 0, false)).toBe(true)
  expect(channelConsumerBusy(state({ a: { state: 'dispatching' } }), 0, false)).toBe(true)
  expect(channelConsumerBusy(state({ a: { state: 'completed' } }), 1, false)).toBe(true)
  expect(channelConsumerBusy(state({ a: { state: 'completed' } }), 0, true)).toBe(true)
  expect(channelConsumerBusy(state({ a: { state: 'completed' } }), 0, false)).toBe(false)
  expect(channelConsumerBusy({ jobs: {}, externalTurns: { x: { state: 'unknown' } } } as never, 0, false)).toBe(true)
  expect(channelConsumerBusy({ jobs: {}, liveTakeovers: { x: { state: 'preparing' } } } as never, 0, false)).toBe(true)
})

it('does not interrupt a callback that starts while an existing pump is draining', async () => {
  let finishPump!: () => void, finishCallback!: () => void
  let pump: Promise<void> | undefined = new Promise(resolve => finishPump = resolve)
  const lifecycle = new ChannelConsumerLifecycle({ pump: () => pump, busy: () => false, resume: () => {} })
  const suspension = lifecycle.suspend()
  const callback = lifecycle.callback(() => new Promise<void>(resolve => finishCallback = resolve))
  pump = undefined
  finishPump()
  await expect(suspension).rejects.toThrow('CHANNEL_LIFECYCLE_BUSY')
  expect(lifecycle.suspended).toBe(false)
  finishCallback()
  await expect(callback).resolves.toBeUndefined()
})

it('constructs an installed disabled Channel consumer in the suspended state', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-channel-paused-'))
  const consumer = await ChannelConversationConsumer.open({
    profileId: 'default',
    file: path.join(root, 'state.json'),
    access: () => undefined,
    native: () => undefined,
    initiallyPaused: true,
  })
  try {
    expect(consumer.lifecycle.suspended).toBe(true)
    const account = { adapterId: 'simulator', accountId: 'local', tenantId: 'test' }
    await consumer.receive(
      'input-1',
      {
        contract: 'cordisx.channel-user-input/v1',
        schemaVersion: 1,
        role: 'user',
        content: [{ type: 'text', text: 'fixture' }],
        source: {
          kind: 'channel',
          event: {
            ...account,
            conversationId: 'chat',
            threadId: 'chat',
            kind: 'direct',
            semantics: 'conversation',
            eventId: 'event-1',
            messageId: 'event-1',
            actor: { ...account, userId: 'user' },
          },
        },
        receivedAt: '2026-11-15T00:00:00Z',
      },
      false,
      true,
    )
    await consumer.pump()
    expect(consumer.lifecycle.suspended).toBe(true)
    expect(consumer.profileLogicalOwner().store.snapshot().inputs['input-1']?.routed).toBe(false)
    consumer.lifecycle.resume()
    await consumer.pump()
    expect(consumer.lifecycle.suspended).toBe(false)
    expect(consumer.profileLogicalOwner().store.snapshot().inputs['input-1']?.routed).toBe(true)
  } finally {
    await consumer.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects Channel-bound tool access while preserving ordinary core operations during a pause', async () => {
  const lifecycle = new ChannelConsumerLifecycle({ pump: () => undefined, busy: () => false, resume: () => {} })
  const consumer = {
    lifecycle,
    isNativeSourceMigrating: () => false,
    taskSettings: { isBound: (id: string) => id === 'channel-session' },
    agentAccess: { preparation: () => false },
  } as unknown as ChannelConversationConsumer
  const tools = new ChannelConversationTools(() => undefined, consumer)
  lifecycle.suspendBeforeAdmission()
  try {
    expect(await tools.executionGuard('fast-set', { sessionId: 'channel-session' })).toEqual({
      status: 'rejected',
      code: 'CHANNEL_UNAVAILABLE',
    })
    expect(await tools.executionGuard('fast-set', { sessionId: 'ordinary-session' })).toBeUndefined()
    expect(await tools.call('docs', {})).toMatchObject({ status: 'rejected', code: 'CHANNEL_LIFECYCLE_BUSY' })
    expect(await tools.callLocal('model-priority', {})).toMatchObject({
      status: 'rejected',
      code: 'CHANNEL_UNAVAILABLE',
    })
  } finally {
    tools.dispose()
  }
})
