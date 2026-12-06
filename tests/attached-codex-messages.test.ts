import { describe, expect, it, vi } from 'vitest'
import { AttachedCodexMessages } from '../packages/cli/src/launcher/attached-codex-messages.js'

const meta = { 'openai/threadId': 'source', 'openai/turnId': 'source-turn' }
const args = { app: 'codex', operationId: 'send-1', sessionId: 'target', prompt: 'fixture' }
describe('service-attached same-app message compatibility', () => {
  it('runs the guarded unified operation once and reads back its exact turn', async () => {
    const invoke = vi.fn(async (operation, request, metadata, current) => {
      expect(metadata).toEqual(meta)
      if (operation === 'read') {
        expect(request.params).toEqual({ turnId: 'known-turn' })
        return { status: 'observed', turnId: 'known-turn', turnStatus: 'completed' }
      }
      expect(await current()).toBe(true)
      expect(request).toEqual({
        runtime: 'codex',
        sessionId: 'target',
        mode: 'start',
        operationId: 'send-1',
        params: { input: [{ type: 'text', text: 'fixture', text_elements: [] }] },
      })
      return { status: 'accepted', sessionId: 'target', turnId: 'known-turn' }
    })
    const bridge = new AttachedCodexMessages(invoke, async () => true)
    const [result, repeat] = await Promise.all([
      bridge.call('send_message', args, meta, async () => true),
      bridge.call('send_message', args, meta, async () => true),
    ])
    expect(result).toMatchObject({ status: 'sent', operationId: 'send-1', turnId: 'known-turn' })
    expect(repeat).toMatchObject({ ...result, repeated: true })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(await bridge.call('send_message', { ...args, prompt: 'other' }, meta, async () => true)).toMatchObject({
      reason: 'operation-id-conflict',
    })
    expect(
      await bridge.call('check_operation', { operationId: 'send-1' }, {
        'openai/threadId': 'other',
        'openai/turnId': 'source-turn',
      }),
    )
      .toMatchObject({ reason: 'operation-not-found' })
    expect(await bridge.call('check_operation', { operationId: 'send-1' }, meta, async () => true)).toMatchObject({
      status: 'done',
      turnId: 'known-turn',
    })
  })
  it('retains unknown outcomes without re-executing and distinguishes exact Host refusals', async () => {
    const invoke = vi.fn().mockRejectedValueOnce(new Error('connection closed'))
      .mockResolvedValueOnce({ status: 'rejected', reason: 'send-association-unavailable', code: 'CX-SEND-EXACT-AUTH' })
    const bridge = new AttachedCodexMessages(invoke, async () => true)
    expect(await bridge.call('send_message', args, meta, async () => true)).toMatchObject({
      status: 'unavailable',
      reason: 'turn-delivery-unknown',
      retryable: false,
    })
    expect(await bridge.call('send_message', args, meta, async () => true)).toMatchObject({
      reason: 'turn-delivery-unknown',
      repeated: true,
    })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(await bridge.call('send_message', { ...args, operationId: 'send-2' }, meta, async () => true)).toMatchObject(
      {
        status: 'rejected',
        code: 'CX-SEND-EXACT-AUTH',
      },
    )
  })
  it('withholds a receipt when the target scope retires during readback', async () => {
    let live = true
    const invoke = vi.fn(async (operation: string) => {
      if (operation === 'send') return { status: 'accepted', sessionId: 'target', turnId: 'known-turn' }
      live = false
      return { status: 'observed', turnId: 'known-turn', turnStatus: 'completed' }
    })
    const bridge = new AttachedCodexMessages(invoke, async () => live)
    expect(await bridge.call('send_message', args, meta, async () => true)).toMatchObject({ status: 'sent' })
    expect(await bridge.call('check_operation', { operationId: 'send-1' }, meta, async () => true)).toMatchObject({
      reason: 'session-scope-unavailable',
    })
    expect(invoke).toHaveBeenCalledTimes(2)
  })
  it('requires a source, rejects Channel scope and input outside the public message schema', async () => {
    const invoke = vi.fn()
    const bridge = new AttachedCodexMessages(invoke, async () => true)
    for (const source of [undefined, { ...meta, 'cordisx/channelContext': 'bound' }]) {
      expect(await bridge.call('send_message', args, source)).toMatchObject({ status: 'rejected' })
    }
    expect(await bridge.call('send_message', { ...args, modelProvider: 'other' }, meta, async () => true))
      .toMatchObject({
        reason: 'invalid-arguments',
      })
    expect(invoke).not.toHaveBeenCalled()
  })
})
