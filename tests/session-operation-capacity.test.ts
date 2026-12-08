import { describe, expect, it, vi } from 'vitest'
import { AttachedCodexMessages } from '../packages/cli/src/launcher/attached-codex-messages.js'
import { SessionOperationLedger } from '../packages/cli/src/launcher/session-operation-ledger.js'
import { SessionTurnControl } from '../packages/cli/src/launcher/session-turn-control.js'

describe('session operations after many requests', () => {
  it('continues accepting new IDs while retaining old and uncertain ledger outcomes', async () => {
    const ledger = new SessionOperationLedger()
    const invoke = vi.fn(async (unknown = false) =>
      unknown
        ? { status: 'reconciliation-required', reason: 'operation-outcome-unknown' }
        : { status: 'accepted' }
    )
    const first = { operationId: 'unknown' }
    expect(await ledger.once('send', first, 'source', () => invoke(true))).toMatchObject({
      status: 'reconciliation-required',
    })
    for (let index = 0; index < 1100; index++) {
      expect(await ledger.once('send', { operationId: `op-${index}` }, 'source', () => invoke()))
        .toMatchObject({ status: 'accepted' })
    }
    expect(await ledger.once('send', first, 'source', () => invoke()))
      .toMatchObject({ status: 'reconciliation-required', repeated: true })
    expect(await ledger.once('send', { operationId: 'op-0' }, 'source', () => invoke()))
      .toMatchObject({ status: 'accepted', repeated: true })
    expect(await ledger.once('send', { operationId: 'op-0', changed: true }, 'source', () => invoke()))
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(await ledger.once('send', { operationId: 'op-0' }, 'other-source', () => invoke()))
      .toMatchObject({ status: 'accepted' })
    expect(await ledger.once('send', { operationId: 'op-0' }, 'other-source', () => invoke()))
      .toMatchObject({ status: 'accepted', repeated: true })
    let release!: () => void
    const pending = new Promise<void>(resolve => {
      release = resolve
    })
    const concurrentEffect = vi.fn(async () => {
      await pending
      return { status: 'accepted' }
    })
    const concurrentArgs = { operationId: 'concurrent' }
    const one = ledger.once('send', concurrentArgs, 'source', concurrentEffect)
    const two = ledger.once('send', concurrentArgs, 'source', concurrentEffect)
    release()
    expect(await one).toMatchObject({ status: 'accepted' })
    expect(await two).toMatchObject({ status: 'accepted', repeated: true })
    expect(concurrentEffect).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledTimes(1102)
  })

  it('retains attached receipts and shares concurrent calls after 1024 operations', async () => {
    const meta = { 'openai/threadId': 'source', 'openai/turnId': 'source-turn' }
    const allow = async () => true
    const ledger = new SessionOperationLedger()
    const invoke = vi.fn(async (_operation, request) => {
      if (request.operationId === 'unknown') throw new Error('disconnected after possible dispatch')
      return { status: 'accepted', sessionId: 'target', turnId: 'turn' }
    })
    const bridge = new AttachedCodexMessages(
      async (operation, request) =>
        await ledger.once('send', request, meta['openai/threadId'], async () => {
          try {
            return await invoke(operation, request)
          } catch {
            return { status: 'reconciliation-required', reason: 'send-unconfirmed' }
          }
        }),
      allow,
    )
    const args = { app: 'codex', sessionId: 'target', prompt: 'synthetic', operationId: 'unknown' }
    expect(await bridge.call('send_message', args, meta, allow)).toMatchObject({ reason: 'turn-delivery-unknown' })
    for (let index = 0; index < 1100; index++) {
      expect(await bridge.call('send_message', { ...args, operationId: `op-${index}` }, meta, allow))
        .toMatchObject({ status: 'sent' })
    }
    expect(await bridge.call('send_message', args, meta, allow))
      .toMatchObject({ reason: 'turn-delivery-unknown', repeated: true })
    expect(await bridge.call('send_message', { ...args, operationId: 'op-0' }, meta, allow))
      .toMatchObject({ status: 'sent', repeated: true })
    const [one, two] = await Promise.all([
      bridge.call('send_message', { ...args, operationId: 'concurrent' }, meta, allow),
      bridge.call('send_message', { ...args, operationId: 'concurrent' }, meta, allow),
    ])
    expect([one, two].filter(result => result.repeated === true)).toHaveLength(1)
    expect(invoke).toHaveBeenCalledTimes(1102)
  })

  it('keeps an unacknowledged steer fenced while allowing later distinct operations', async () => {
    const nativeRequest = vi.fn(async (method: string, params: Readonly<Record<string, unknown>>) => {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'active' } } }
      if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'inProgress' }] }
      if (method === 'turn/steer') {
        if (params.clientUserMessageId === 'unknown') throw new Error('lost acknowledgement')
        return { turnId: 'turn' }
      }
      throw new Error('unexpected method')
    })
    const control = new SessionTurnControl({ nativeRequest })
    const args = {
      runtime: 'codex',
      sessionId: 'target',
      turnId: 'turn',
      action: 'steer',
      message: 'synthetic',
      operationId: 'unknown',
    }
    const allow = async () => true
    expect(await control.control(args, 'source', allow))
      .toMatchObject({ status: 'reconciliation-required', reason: 'steer-unconfirmed' })
    for (let index = 0; index < 1100; index++) {
      expect(await control.control({ ...args, operationId: `op-${index}` }, 'source', allow))
        .toMatchObject({ status: 'accepted' })
    }
    expect(await control.control(args, 'source', allow))
      .toMatchObject({ status: 'reconciliation-required', repeated: true })
    expect(await control.control({ ...args, operationId: 'op-0' }, 'source', allow))
      .toMatchObject({ status: 'accepted', repeated: true })
    expect(await control.control({ ...args, operationId: 'op-0', message: 'changed' }, 'source', allow))
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(await control.control({ ...args, operationId: 'op-0' }, 'other-source', allow))
      .toMatchObject({ status: 'accepted' })
    expect(nativeRequest.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(1102)
  })
})
