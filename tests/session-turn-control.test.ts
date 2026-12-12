import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SessionOperationStore } from '../packages/cli/src/launcher/session-operation-store.js'
import { sessionTurnAuthority, SessionTurnControl } from '../packages/cli/src/launcher/session-turn-control.js'

const source = 'source-chat'
const target = 'target-chat'
const turn = 'turn-1'
const status = { runtime: 'codex', sessionId: target }
const steer = { ...status, turnId: turn, action: 'steer', operationId: 'op-1', message: 'Please stop editing.' }
const interrupt = { ...status, turnId: turn, action: 'interrupt', operationId: 'op-2' }
const allow = async () => true

function fixture() {
  let threadState = 'active'
  let turnState = 'inProgress'
  const nativeRequest = vi.fn(async (method: string, params: Readonly<Record<string, unknown>>) => {
    if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: threadState } } }
    if (method === 'thread/turns/list') return { data: [{ id: turn, status: turnState }] }
    if (method === 'turn/steer') return { turnId: turn }
    if (method === 'turn/interrupt') {
      turnState = 'interrupted'
      return {}
    }
    throw new Error('Unexpected native method')
  })
  return {
    nativeRequest,
    control: new SessionTurnControl({ nativeRequest }, async () => {}, 3),
    setThread(value: string) {
      threadState = value
    },
    setTurn(value: string) {
      turnState = value
    },
  }
}

describe('session turn control', () => {
  it('reports the exact active turn without loading another session', async () => {
    const f = fixture()
    expect(await f.control.status(status)).toEqual({ status: 'active', ...status, turnId: turn })
    expect(f.nativeRequest.mock.calls.map(call => call[0])).toEqual(['thread/read', 'thread/turns/list'])
    f.setThread('notLoaded')
    expect(await f.control.status(status)).toMatchObject({ status: 'unavailable', reason: 'session-not-loaded' })
    expect(f.nativeRequest.mock.calls.some(call => call[0] === 'thread/resume')).toBe(false)
  })

  it('does not assert an active turn when thread and turn observations disagree', async () => {
    const f = fixture()
    f.setTurn('completed')
    expect(await f.control.status(status)).toMatchObject({ status: 'unavailable', reason: 'turn-state-unavailable' })
    f.setThread('idle')
    expect(await f.control.status(status)).toEqual({
      status: 'idle',
      ...status,
      lastTurn: { turnId: turn, status: 'completed' },
    })
  })

  it('can read a previously known exact turn without resuming an unloaded session', async () => {
    const f = fixture()
    f.setThread('notLoaded')
    f.setTurn('interrupted')
    expect(await f.control.status({ ...status, turnId: turn })).toEqual({
      status: 'observed',
      ...status,
      turnId: turn,
      turnStatus: 'interrupted',
    })
    expect(f.nativeRequest.mock.calls.some(call => call[0] === 'thread/resume')).toBe(false)
  })

  it('steers the exact turn as labeled agent-delegated user input and deduplicates the operation', async () => {
    const f = fixture()
    expect(await f.control.control(steer, source, allow)).toMatchObject({
      status: 'accepted',
      turnId: turn,
      operationId: 'op-1',
      origin: 'agent-delegated',
    })
    expect(await f.control.control(steer, source, allow)).toMatchObject({ status: 'accepted', repeated: true })
    const calls = f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')
    expect(calls).toHaveLength(1)
    expect(calls[0]![1]).toEqual({
      threadId: target,
      expectedTurnId: turn,
      clientUserMessageId: 'op-1',
      input: [{
        type: 'text',
        text:
          '@cordisx/message/2 {"v":1,"kind":"agent-delegated","operationId":"op-1","source":{"originSession":{"sessionId":"source-chat"}}}\nPlease stop editing.',
        text_elements: [],
      }],
    })
    expect(await f.control.control({ ...steer, message: 'Different message' }, source, allow))
      .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
    expect(f.nativeRequest.mock.calls.some(call => call[0] === 'turn/start')).toBe(false)
  })

  it('never replays an unacknowledged steer or redirects it to a different turn', async () => {
    const f = fixture()
    f.nativeRequest.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'active' } } }
      if (method === 'thread/turns/list') return { data: [{ id: turn, status: 'inProgress' }] }
      if (method === 'turn/steer') throw new Error('connection lost after possible dispatch')
      throw new Error('Unexpected native method')
    })
    expect(await f.control.control(steer, source, allow))
      .toMatchObject({ status: 'reconciliation-required', reason: 'steer-unconfirmed' })
    expect(await f.control.control(steer, source, allow))
      .toMatchObject({ status: 'reconciliation-required', repeated: true })
    expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(1)
    expect(await f.control.control({ ...steer, turnId: 'different', operationId: 'op-3' }, source, allow))
      .toMatchObject({ status: 'rejected', reason: 'turn-changed' })
    expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(1)
  })

  it('shares an in-flight operation with concurrent identical calls', async () => {
    const f = fixture()
    let release!: () => void
    const pending = new Promise<void>(resolve => {
      release = resolve
    })
    f.nativeRequest.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'active' } } }
      if (method === 'thread/turns/list') return { data: [{ id: turn, status: 'inProgress' }] }
      if (method === 'turn/steer') {
        await pending
        return { turnId: turn }
      }
      throw new Error('Unexpected native method')
    })
    const first = f.control.control(steer, source, allow)
    const second = f.control.control(steer, source, allow)
    await vi.waitFor(() => expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(1))
    release()
    expect(await first).toMatchObject({ status: 'accepted' })
    expect(await second).toMatchObject({ status: 'accepted', repeated: true })
  })

  it('confirms the exact turn was interrupted before reporting success', async () => {
    const f = fixture()
    expect(await f.control.control(interrupt, source, allow)).toMatchObject({
      status: 'interrupted',
      sessionId: target,
      turnId: turn,
    })
    expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/interrupt')).toEqual([
      ['turn/interrupt', { threadId: target, turnId: turn }],
    ])
    expect(await f.control.control(interrupt, source, allow)).toMatchObject({ status: 'interrupted', repeated: true })
  })

  it('does not repeat an interrupt when its acknowledgement is lost', async () => {
    const f = fixture()
    f.nativeRequest.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'active' } } }
      if (method === 'thread/turns/list') return { data: [{ id: turn, status: 'inProgress' }] }
      if (method === 'turn/interrupt') throw new Error('connection lost after possible dispatch')
      throw new Error('Unexpected native method')
    })
    expect(await f.control.control(interrupt, source, allow))
      .toMatchObject({ status: 'reconciliation-required', reason: 'interrupt-unconfirmed' })
    expect(await f.control.control(interrupt, source, allow))
      .toMatchObject({ status: 'reconciliation-required', repeated: true })
    expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/interrupt')).toHaveLength(1)
  })

  it('rechecks authority immediately before interruption and refuses self-control or unsupported runtimes', async () => {
    const f = fixture()
    const permission = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await f.control.control(interrupt, source, permission))
      .toMatchObject({ status: 'rejected', reason: 'session-turn-authority-changed' })
    expect(f.nativeRequest.mock.calls.some(call => call[0] === 'turn/interrupt')).toBe(false)
    expect(await f.control.control({ ...steer, operationId: 'self' }, target, allow))
      .toMatchObject({ status: 'rejected', reason: 'session-turn-source-unavailable' })
    expect(await f.control.control({ ...steer, runtime: 'agy', operationId: 'agy' }, source, allow))
      .toMatchObject({ status: 'unavailable', reason: 'runtime-turn-control-unavailable' })
  })

  it('does not expose control without the Channel guard when Channel is configured', async () => {
    const f = fixture()
    const unavailable = sessionTurnAuthority({ nativeRequest: f.nativeRequest }, { channel: () => {} })
    expect(unavailable).not.toHaveProperty('sessionTurns')
    expect(await unavailable.sessionTurnGuard(status, { 'openai/threadId': source }))
      .toMatchObject({ status: 'unavailable', reason: 'channel-guard-unavailable' })
    const guard = vi.fn(async () => ({ status: 'rejected', code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }))
    const protectedAuthority = sessionTurnAuthority({ nativeRequest: f.nativeRequest }, { chatSettingsGuard: guard })
    expect(await protectedAuthority.sessionTurnGuard(status, { 'openai/threadId': source }))
      .toMatchObject({ code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' })
    expect(guard).toHaveBeenCalledExactlyOnceWith('session-turn-control', status, { 'openai/threadId': source })
  })

  it('persists steer and interrupt deduplication across restarts while preserving pre-dispatch retries', async () => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-turn-persist-'))
    const storage = { root, namespace: 'turn-control' }
    const f = fixture()
    const makeControl = () =>
      new SessionTurnControl({ nativeRequest: f.nativeRequest }, async () => {}, 3, undefined, storage)
    try {
      // Proven pre-dispatch rejection does not poison the operationId.
      f.setThread('idle')
      f.setTurn('completed')
      expect(await makeControl().control({ ...steer, operationId: 'retry-after-idle' }, source, allow))
        .toMatchObject({ status: 'rejected', reason: 'turn-changed', dispatch: 'not-dispatched' })
      expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(0)

      f.setThread('active')
      f.setTurn('inProgress')
      expect(await makeControl().control({ ...steer, operationId: 'retry-after-idle' }, source, allow))
        .toMatchObject({ status: 'accepted' })
      expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(1)

      // Fresh instance (simulating process restart) deduplicates the same operationId
      // and rejects conflicting payloads without issuing a second native steer.
      expect(await makeControl().control({ ...steer, operationId: 'retry-after-idle' }, source, allow))
        .toMatchObject({
          status: 'reconciliation-required',
          reason: 'completed-result-not-retained',
          repeated: true,
          sessionId: target,
        })
      expect(
        await makeControl().control({ ...steer, operationId: 'retry-after-idle', message: 'Changed' }, source, allow),
      )
        .toMatchObject({ status: 'rejected', reason: 'operation-id-conflict' })
      // Independent source session does not collide on the same operationId.
      expect(await makeControl().control({ ...steer, operationId: 'retry-after-idle' }, 'other-source', allow))
        .toMatchObject({ status: 'accepted' })
      expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(2)

      // Uncertain steer outcome remains fenced across restarts and never auto-resends.
      f.nativeRequest.mockImplementationOnce(async (method, params) => {
        if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'active' } } }
        throw new Error('unexpected')
      })
      f.nativeRequest.mockImplementationOnce(async (method) => {
        if (method === 'thread/turns/list') return { data: [{ id: turn, status: 'inProgress' }] }
        throw new Error('unexpected')
      })
      f.nativeRequest.mockImplementationOnce(async () => {
        throw new Error('lost ack')
      })
      expect(await makeControl().control({ ...steer, operationId: 'uncertain-steer' }, source, allow))
        .toMatchObject({ status: 'reconciliation-required', reason: 'steer-unconfirmed' })
      expect(await makeControl().control({ ...steer, operationId: 'uncertain-steer' }, source, allow))
        .toMatchObject({ status: 'reconciliation-required', reason: 'operation-outcome-unknown', repeated: true })
      expect(f.nativeRequest.mock.calls.filter(call => call[0] === 'turn/steer')).toHaveLength(3)
    } finally {
      await SessionOperationStore.waitForMaintenance()
      await rm(root, { recursive: true, force: true })
    }
  })
})
