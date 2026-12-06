import { expect, it } from 'vitest'
import { type DiagnosticEvent, diagnosticRef, withDiagnostics } from '../diagnostics/context.js'
import {
  nativeDispatchCorrelation,
  traceNativeHostPrepare,
  traceNativeHostStep,
} from './native-send-host-diagnostics.js'

it('observes preparation stages without replacing the operation promise or recording the thread id', async () => {
  const events: DiagnosticEvent[] = []
  const scope = {
    targetId: 'target',
    rendererGeneration: 'render',
    navigationGeneration: 0,
    threadId: 'private-thread',
  }
  const source = Promise.resolve(false)
  let observed: Promise<boolean> | undefined
  const preparation = withDiagnostics(
    { emit: event => events.push(event) },
    () =>
      traceNativeHostPrepare(scope, 'steer', () => {
        observed = traceNativeHostStep('native-scope', source)
        return observed
      }),
  )
  expect(preparation).toBe(source)
  expect(observed).toBe(source)
  expect(await preparation).toBe(false)
  await Promise.resolve()
  expect(events.map(event => [event.phase, event.state])).toEqual([
    ['host-prepare', 'pending'],
    ['native-scope', 'pending'],
    ['native-scope', 'failed'],
    ['host-prepare', 'ready'],
  ])
  expect(events.every(event => event.threadRef === diagnosticRef('private-thread') && event.method === 'turn/steer'))
    .toBe(true)
  expect(new Set(events.map(event => event.requestRef)).size).toBe(1)
  expect(JSON.stringify(events)).not.toContain('private-thread')
})

it('records an allowed rejection reason without changing the result', async () => {
  const events: DiagnosticEvent[] = []
  const result = await withDiagnostics(
    { emit: event => events.push(event) },
    () =>
      traceNativeHostPrepare(
        { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, threadId: 't' },
        'ordinary-send',
        () => Promise.resolve({ kind: 'reject', reason: 'provider-preparation-failed' }),
      ),
  )
  expect(result.kind).toBe('reject')
  expect(events.at(-1)).toMatchObject({ phase: 'host-prepare', state: 'failed', reason: 'provider-preparation-failed' })
})

it('links renderer preparation and a reserved action while keeping its provider private', async () => {
  const events: DiagnosticEvent[] = []
  const requestRef = '00112233-4455-4666-a777-8899aabbccdd'
  const action = {}
  await withDiagnostics({ emit: event => events.push(event) }, () =>
    traceNativeHostPrepare(
      { targetId: 'page', rendererGeneration: 'r', navigationGeneration: 0, threadId: 'thread' },
      'ordinary-send',
      async () => ({ kind: 'allow-original' }),
      { requestRef, providerId: 'private-provider', action },
    ))
  expect(
    events.every(event => event.requestRef === requestRef && event.providerRef === diagnosticRef('private-provider')),
  ).toBe(true)
  expect(nativeDispatchCorrelation(action)).toEqual({ preparationRef: requestRef })
  expect(nativeDispatchCorrelation({})).toEqual({})
  expect(JSON.stringify(events)).not.toContain('private-provider')
})
