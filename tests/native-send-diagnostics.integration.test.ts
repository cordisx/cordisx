import { expect, it, vi } from 'vitest'
import { type DiagnosticEvent, withDiagnostics } from '../packages/cli/src/diagnostics/context.js'
import { harness } from './fixtures/native-intermediary-harness.js'

it('journals native send stages, steering receipts and local rejection through the production control channel', async () => {
  const events: DiagnosticEvent[] = []
  await withDiagnostics({ emit: event => events.push(event) }, async () => {
    const h = await harness()
    try {
      h.send({
        id: 1,
        method: 'turn/start',
        params: { threadId: 'private-thread', input: [{ text: 'PRIVATE_INPUT' }] },
      })
      await h.read()
      await vi.waitFor(() =>
        expect(events).toContainEqual(expect.objectContaining({
          event: 'model-send-stage',
          phase: 'execution-prepare',
          state: 'ready',
        }))
      )
      expect(events).toContainEqual(expect.objectContaining({ event: 'model-send-stage', phase: 'input-queue' }))
      expect(events).toContainEqual(expect.objectContaining({ event: 'model-issued', method: 'turn/start' }))
      h.send({
        id: 2,
        method: 'turn/steer',
        params: {
          threadId: 'steer-fixture-accepted',
          expectedTurnId: 'private-turn',
          input: [{ text: 'PRIVATE_STEER' }],
        },
      })
      expect(JSON.parse(await h.read()).result.turnId).toBe('private-turn')
      await vi.waitFor(() =>
        expect(events).toContainEqual(expect.objectContaining({
          event: 'model-accepted',
          method: 'turn/steer',
        }))
      )
      const configuration = {
        'model_providers.fixture': { base_url: 'https://fixture.invalid', wire_api: 'responses' },
      }
      const created = await h.server.delegatedSessionRequest('thread/start', { cwd: '/tmp' }, configuration)
      expect(created).toMatchObject({ received: { config: configuration } })
      h.server.bindUnmarkedProviderGuard(async () => false)
      const remote = { threadId: 'private-thread', input: [] }
      expect(await h.server.delegatedSessionRequest('turn/start', remote)).toEqual({
        cordisxSendRejected: 'CX-SEND-EXACT-AUTH',
        cordisxSendRejectedDetail: 'witness-unavailable',
      })
      expect(await h.server.delegatedSessionRequest('turn/steer', { ...remote, expectedTurnId: 'private-turn' }))
        .toEqual({
          cordisxSendRejected: 'CX-SEND-EXACT-AUTH',
          cordisxSendRejectedDetail: 'witness-unavailable',
        })
      h.send({ id: 3, method: 'turn/start', params: remote })
      expect(JSON.parse(await h.read()).error).toMatchObject({ code: -32000, data: { code: 'CX-SEND-EXACT-AUTH' } })
      await vi.waitFor(() =>
        expect(events).toContainEqual(expect.objectContaining({
          event: 'model-failed',
          reason: 'pre-dispatch-rejected',
          errorCode: 'CX-SEND-EXACT-AUTH',
        }))
      )
      h.server.bindUnmarkedProviderGuard(async () => {
        throw new Error('PRIVATE_BACKEND_ERROR')
      })
      expect(await h.server.delegatedSessionRequest('turn/start', remote)).toEqual({
        cordisxSendRejected: 'CX-SEND-PROVIDER',
      })
      h.send({ id: 4, method: 'turn/start', params: remote })
      expect(JSON.parse(await h.read()).error).toMatchObject({ code: -32000, data: { code: 'CX-SEND-PROVIDER' } })
      expect(JSON.stringify(events)).not.toContain('PRIVATE_BACKEND_ERROR')
      expect(JSON.stringify(events)).not.toMatch(/PRIVATE_INPUT|PRIVATE_STEER|private-thread|private-turn/u)
    } finally {
      await h.close()
    }
  })
})
