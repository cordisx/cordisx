import { expect, it } from 'vitest'
import { type DiagnosticEvent, diagnosticRef, withDiagnostics } from '../diagnostics/context.js'
import { delegatedSendStage, observeDelegatedSends } from './delegated-send-diagnostics.js'

it('separates a missing bridge from lost delivery acknowledgement without leaking error text', async () => {
  const events: DiagnosticEvent[] = []
  const reply = { status: 'unavailable', reason: 'agent-bridge-unavailable', message: 'PRIVATE_FAILURE' }
  const bind = (dispatch: boolean) =>
    withDiagnostics({ emit: event => events.push(event) }, () =>
      observeDelegatedSends(async () => {
        delegatedSendStage(dispatch ? 'bridge-request' : 'bridge-unavailable')
        return reply
      }))
  const args = { sessionId: 'PRIVATE_TARGET', operationId: 'PRIVATE_OPERATION', prompt: 'PRIVATE_MESSAGE' }
  const metadata = { 'openai/threadId': 'PRIVATE_SOURCE' }
  for (const dispatched of [false, true]) {
    expect(await bind(dispatched)('session:send_message', args, metadata)).toBe(reply)
  }
  const terminal = events.filter(event => event.phase === 'tool-result')
  expect(terminal.map(event => event.outcome)).toEqual(['unavailable', 'delivery-unknown'])
  expect(new Set(terminal.map(event => event.requestRef)).size).toBe(2)
  expect(terminal.every(event => event.operationRef === diagnosticRef(args.operationId))).toBe(true)
  expect(JSON.stringify(events)).not.toContain('PRIVATE')
})

it('projects only recognized result codes and never replays a rejected promise', async () => {
  const events: DiagnosticEvent[] = []
  let invoked = 0
  const error = new Error('PRIVATE_PATH')
  const send = withDiagnostics({ emit: event => events.push(event) }, () =>
    observeDelegatedSends(async () => {
      invoked++
      if (invoked === 1) return { status: 'unavailable', reason: 'PRIVATE_REASON', code: 'PRIVATE_CODE' }
      throw error
    }))
  const call = () => send('unified-session:send', { sessionId: 'target' })
  await call()
  await expect(call()).rejects.toBe(error)
  expect(invoked).toBe(2)
  expect(events.filter(event => event.phase === 'tool-result').map(event => event.outcome)).toEqual([
    'delivery-unknown',
    'delivery-unknown',
  ])
  expect(JSON.stringify(events)).not.toContain('PRIVATE')
})

it('keeps a generic bridge error after handoff uncertain even when the bridge calls it a rejection', async () => {
  const events: DiagnosticEvent[] = []
  const send = withDiagnostics({ emit: event => events.push(event) }, () =>
    observeDelegatedSends(async () => {
      delegatedSendStage('bridge-request')
      return { status: 'rejected', reason: 'internal-error', message: 'PRIVATE_ERROR' }
    }))
  await send('session:send_message', { sessionId: 'target' })
  expect(events.at(-1)).toMatchObject({ reason: 'internal-error', outcome: 'delivery-unknown' })
  expect(JSON.stringify(events)).not.toContain('PRIVATE_ERROR')
})
