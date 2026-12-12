import { expect, it, vi } from 'vitest'
import {
  HeadlessSessionPolicyFence,
  SessionExecutionNotDispatched,
} from '../packages/cli/src/launcher/headless-session-policy-fence.js'
import { JsonLineRpcError } from '../packages/cli/src/providers/json-line-rpc.js'

function pending() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { resolve, promise }
}
const settings = { threadId: 'one', permissions: ':read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' }

it('does the final session-state read before a permission write and queues an ordinary send with its original authorization', async () => {
  const checking = pending(), update = pending(), afterIdle = pending(), dispatchStarted = pending()
  const events: string[] = []
  const fence = new HeadlessSessionPolicyFence(async () => {
    checking.resolve()
    await afterIdle.promise
    return true
  })
  const changing = fence.run('thread/settings/update', settings, async mark => {
    mark()
    events.push('policy')
    dispatchStarted.resolve()
    await update.promise
  })
  await checking.promise
  let current = true
  const queued = fence.run('turn/start', { threadId: 'one' }, async mark => {
    if (!current) throw Error('revoked-before-send')
    mark()
    events.push('submitted')
  })
  await fence.run('turn/start', { threadId: 'other' }, async mark => {
    mark()
    events.push('other')
  })
  await fence.run('thread/read', { threadId: 'one' }, async () => {
    events.push('read')
  })
  expect(events).toEqual(['other', 'read'])
  await expect(fence.run('thread/settings/update', settings, async () => {})).rejects.toBeInstanceOf(
    SessionExecutionNotDispatched,
  )
  afterIdle.resolve()
  await dispatchStarted.promise
  current = false
  update.resolve()
  await changing
  await expect(queued).rejects.toThrow('revoked-before-send')
  expect(events).toEqual(['other', 'read', 'policy'])
  await expect(fence.run('thread/settings/update', settings, async () => 1)).resolves.toBe(1)
})

it('refuses a permission write for an unavailable or uncertain thread and leaves ordinary conversations usable', async () => {
  const reading = vi.fn(async () => false),
    fence = new HeadlessSessionPolicyFence(reading),
    write = vi.fn(async () => 1)
  const started = pending(), ack = pending()
  const running = fence.run('turn/start', { threadId: 'one' }, async mark => {
    mark()
    started.resolve()
    await ack.promise
  })
  await started.promise
  await expect(fence.run('thread/settings/update', settings, write)).rejects.toBeInstanceOf(
    SessionExecutionNotDispatched,
  )
  expect(reading).not.toHaveBeenCalled()
  ack.resolve()
  await running
  await expect(fence.run('thread/settings/update', settings, write)).rejects.toBeInstanceOf(
    SessionExecutionNotDispatched,
  )
  expect(reading).toHaveBeenCalledOnce()
  await expect(fence.run('turn/start', { threadId: 'one' }, async mark => {
    mark()
    throw Error('no-ack')
  })).rejects.toThrow('no-ack')
  reading.mockResolvedValue(true)
  await expect(fence.run('thread/settings/update', settings, write)).rejects.toBeInstanceOf(
    SessionExecutionNotDispatched,
  )
  expect(write).not.toHaveBeenCalled()
  expect(reading).toHaveBeenCalledOnce()
  await expect(fence.run('thread/settings/update', { ...settings, threadId: 'other' }, write)).resolves.toBe(1)
  await expect(fence.run('turn/start', { threadId: 'one' }, write)).resolves.toBe(1)
})

it('does not mark a thread uncertain in the policy fence on deterministic pre-dispatch RPC rejections', async () => {
  const reading = vi.fn(async () => true)
  const fence = new HeadlessSessionPolicyFence(reading)
  const write = vi.fn(async () => 1)
  await expect(fence.run('turn/start', { threadId: 'one' }, async mark => {
    mark()
    throw new JsonLineRpcError('turn/start failed: thread not found: one', -32600)
  })).rejects.toThrow('thread not found')
  await expect(fence.run('thread/resume', { threadId: 'one' }, async mark => {
    mark()
    throw new JsonLineRpcError('thread/resume failed: thread-writer-lock held by another process', -32600)
  })).rejects.toThrow('thread-writer-lock')
  await expect(fence.run('thread/settings/update', settings, write)).resolves.toBe(1)
  expect(write).toHaveBeenCalledOnce()
})
