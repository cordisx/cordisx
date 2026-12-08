import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { AttachedCodexMessages } from '../packages/cli/src/launcher/attached-codex-messages.js'
import { SessionOperationLedger } from '../packages/cli/src/launcher/session-operation-ledger.js'
import { SessionOperationStore } from '../packages/cli/src/launcher/session-operation-store.js'

const metadata = { 'openai/threadId': 'synthetic-source', 'openai/turnId': 'synthetic-turn' }
const input = (operationId: string, sessionId = 'synthetic-target') => ({
  app: 'codex',
  operationId,
  sessionId,
  prompt: 'synthetic-message',
})

it('accepts new attached sends after 1024 completed operations while retaining duplicate protection', async () => {
  const ledger = new SessionOperationLedger()
  const effect = vi.fn(async (args: Record<string, unknown>) => ({
    status: 'accepted',
    sessionId: args.sessionId,
    turnId: `turn-${args.operationId}`,
  }))
  const bridge = new AttachedCodexMessages(
    async (_operation, args) =>
      await ledger.once('send', args, metadata['openai/threadId'], async () => await effect(args)),
    async () => true,
  )
  for (let index = 0; index < 1_030; index++) {
    expect(await bridge.call('send_message', input(`op-${index}`), metadata, async () => true))
      .toMatchObject({ status: 'sent' })
  }
  expect(await bridge.call('send_message', input('op-0'), metadata, async () => true))
    .toMatchObject({ status: 'sent', repeated: true, turnId: 'turn-op-0' })
  expect(await bridge.call('send_message', input('op-0', 'different-target'), metadata, async () => true))
    .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
  expect(effect).toHaveBeenCalledTimes(1_030)
})

it('preserves unknown and completed attached operations across receipt eviction and restart', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-attached-ledger-'))
  const effect = vi.fn(async (args: Record<string, unknown>) => {
    if (args.operationId === 'unknown') throw Error('synthetic-disconnect')
    return { status: 'accepted', sessionId: args.sessionId, turnId: `turn-${args.operationId}` }
  })
  const makeBridge = () => {
    const ledger = new SessionOperationLedger({ root, namespace: 'desktop' })
    return new AttachedCodexMessages(
      async (_operation, args) =>
        await ledger.once('send', args, metadata['openai/threadId'], async () => await effect(args)),
      async () => true,
    )
  }
  try {
    const first = makeBridge()
    expect(await first.call('send_message', input('unknown'), metadata, async () => true))
      .toMatchObject({ status: 'unavailable', reason: 'turn-delivery-unknown', retryable: false })
    for (let index = 0; index < 130; index++) {
      expect(await first.call('send_message', input(`complete-${index}`), metadata, async () => true))
        .toMatchObject({ status: 'sent' })
    }
    expect(await first.call('send_message', input('unknown'), metadata, async () => true))
      .toMatchObject({ status: 'unavailable', reason: 'turn-delivery-unknown', repeated: true })
    const restarted = makeBridge()
    const nextTurn = { ...metadata, 'openai/turnId': 'next-source-turn' }
    expect(await restarted.call('send_message', input('unknown'), nextTurn, async () => true))
      .toMatchObject({ status: 'unavailable', reason: 'turn-delivery-unknown', repeated: true })
    expect(await restarted.call('send_message', input('unknown', 'other-target'), metadata, async () => true))
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(await restarted.call('send_message', input('complete-0'), metadata, async () => true))
      .toMatchObject({ status: 'unavailable', reason: 'turn-delivery-unknown', repeated: true })
    expect(
      await restarted.call('send_message', { ...input('complete-0'), prompt: 'changed' }, nextTurn, async () => true),
    )
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(await restarted.call('send_message', input('new'), metadata, async () => true))
      .toMatchObject({ status: 'sent' })
    expect(effect).toHaveBeenCalledTimes(132)
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('lets the same operation recover after a proven pre-dispatch storage failure', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-ledger-recover-'))
  const blocked = path.join(root, 'store')
  await writeFile(blocked, 'synthetic')
  const ledger = new SessionOperationLedger({ root: blocked, namespace: 'desktop' })
  const effect = vi.fn(async () => ({ status: 'accepted', sessionId: 'synthetic-target', turnId: 'turn' }))
  const bridge = new AttachedCodexMessages(
    async (_operation, args) => await ledger.once('send', args, metadata['openai/threadId'], effect),
    async () => true,
  )
  try {
    expect(await bridge.call('send_message', input('recover'), metadata, async () => true)).toMatchObject({
      status: 'unavailable',
      reason: 'operation-storage-unavailable',
      dispatch: 'not-dispatched',
    })
    expect(effect).not.toHaveBeenCalled()
    await rm(blocked)
    await mkdir(blocked, { mode: 0o700 })
    expect(await bridge.call('send_message', input('recover'), metadata, async () => true))
      .toMatchObject({ status: 'sent', turnId: 'turn' })
    expect(effect).toHaveBeenCalledOnce()
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})
