import { expect, it, vi } from 'vitest'
import { observeComposerDiagnostics } from '../packages/cli/src/launcher/composer-diagnostics.js'
import { withDiagnostics } from '../packages/cli/src/diagnostics/context.js'
import { COMPOSER_DIAGNOSTIC_CHANNEL } from '../packages/cli/src/renderer/native-composer-diagnostics.js'
import { SEND_DIAGNOSTIC_CHANNEL } from '../packages/cli/src/renderer/native-send-diagnostics.js'

it('journals only allowlisted timing fields even when launcher stdout is discarded', () => {
  let receive!: (event: Record<string, unknown>) => void
  const emit = vi.fn()
  const close = vi.fn()
  const dispose = withDiagnostics({ emit }, () =>
    observeComposerDiagnostics({
      onEvent: (_, listener) => {
        receive = listener
        return close
      },
    }))
  const send = (value: unknown) =>
    receive({ args: [{ value: COMPOSER_DIAGNOSTIC_CHANNEL }, { value: JSON.stringify(value) }] })
  send({ phase: 'thread/read', state: 'timeout', elapsedMs: 30000, token: 'secret', params: 'private' })
  expect(emit).toHaveBeenCalledWith({
    event: 'composer-readiness',
    phase: 'thread/read',
    state: 'timeout',
    elapsedMs: 30000,
  })
  send({ phase: 'permissions/menu', state: 'timeout', elapsedMs: 2000, label: 'private', threadId: 'private' })
  expect(emit).toHaveBeenLastCalledWith({
    event: 'composer-readiness',
    phase: 'permissions/menu',
    state: 'timeout',
    elapsedMs: 2000,
  })
  send({ phase: 'submission/read-wait', state: 'timeout', elapsedMs: 2000, model: 'private', threadId: 'private' })
  expect(emit).toHaveBeenLastCalledWith({
    event: 'composer-readiness',
    phase: 'submission/read-wait',
    state: 'timeout',
    elapsedMs: 2000,
  })
  send({
    phase: 'config/read',
    state: 'config-read-stalled',
    elapsedMs: 30000,
    consecutiveTimeouts: 2,
    hasLastGood: true,
    threadReadHealthy: true,
    token: 'secret',
  })
  expect(emit).toHaveBeenLastCalledWith({
    event: 'composer-readiness',
    phase: 'config/read',
    state: 'config-read-stalled',
    elapsedMs: 30000,
    consecutiveTimeouts: 2,
    hasLastGood: true,
    threadReadHealthy: true,
  })
  send({
    phase: 'config/read',
    state: 'degraded-last-good',
    elapsedMs: 30000,
    consecutiveTimeouts: 1,
    hasLastGood: true,
    threadReadHealthy: true,
    params: 'private',
  })
  expect(emit).toHaveBeenLastCalledWith({
    event: 'composer-readiness',
    phase: 'config/read',
    state: 'degraded-last-good',
    elapsedMs: 30000,
    consecutiveTimeouts: 1,
    hasLastGood: true,
    threadReadHealthy: true,
  })
  send({ phase: 'secret', state: 'ready', elapsedMs: 5 })
  send({ phase: 'refresh', state: 'ready', elapsedMs: -1 })
  expect(emit).toHaveBeenCalledTimes(5)
  receive({
    args: [{ value: SEND_DIAGNOSTIC_CHANNEL }, {
      value: JSON.stringify({
        phase: 'composer-submit',
        state: 'ready',
        elapsedMs: 400,
        method: 'turn/steer',
        threadRef: 'a'.repeat(20),
        requestRef: 'a'.repeat(36),
        text: 'PRIVATE_MESSAGE',
      }),
    }],
  })
  expect(emit).toHaveBeenLastCalledWith({
    event: 'send-stage',
    phase: 'composer-submit',
    state: 'ready',
    elapsedMs: 400,
    method: 'turn/steer',
    threadRef: 'a'.repeat(20),
    requestRef: 'a'.repeat(36),
  })
  receive({
    args: [{ value: SEND_DIAGNOSTIC_CHANNEL }, {
      value: JSON.stringify({
        phase: 'composer-submit',
        state: 'ready',
        elapsedMs: 400,
        method: 'turn/steer',
        threadRef: 'PRIVATE_THREAD',
        requestRef: 'a'.repeat(36),
      }),
    }],
  })
  expect(emit).toHaveBeenCalledTimes(6)
  receive({
    args: [{ value: SEND_DIAGNOSTIC_CHANNEL }, {
      value: JSON.stringify({
        phase: 'queue-bind-payload-digest',
        state: 'failed',
        elapsedMs: 4,
        method: 'turn/steer',
        threadRef: 'b'.repeat(20),
        requestRef: 'b'.repeat(36),
        digest: 'PRIVATE_DIGEST',
      }),
    }],
  })
  expect(emit.mock.lastCall?.[0]).toMatchObject({ phase: 'queue-bind-payload-digest', state: 'failed' })
  expect(JSON.stringify(emit.mock.lastCall?.[0])).not.toContain('PRIVATE_DIGEST')
  for (const reason of ['CX-SEND-INTENT', 'private body']) {
    receive({
      args: [{ value: SEND_DIAGNOSTIC_CHANNEL }, {
        value: JSON.stringify({
          phase: 'submission-refusal',
          state: 'failed',
          elapsedMs: 8,
          method: 'unknown',
          threadRef: 'b'.repeat(20),
          requestRef: 'b'.repeat(36),
          reason,
          outcome: reason === 'CX-SEND-INTENT' ? 'prompt-override' : 'private source',
        }),
      }],
    })
    const event = emit.mock.lastCall?.[0]
    expect(event.outcome).toBe(reason === 'CX-SEND-INTENT' ? 'prompt-override' : undefined)
    expect(event.reason).toBe(reason === 'CX-SEND-INTENT' ? reason : undefined)
  }
  receive({
    args: [{ value: SEND_DIAGNOSTIC_CHANNEL }, {
      value: JSON.stringify({
        phase: 'queue-retry-entry',
        state: 'ready',
        elapsedMs: 2,
        method: 'unknown',
        threadRef: 'a'.repeat(20),
        requestRef: 'a'.repeat(36),
        text: 'PRIVATE_MESSAGE',
      }),
    }],
  })
  expect(emit).toHaveBeenLastCalledWith({
    event: 'send-stage',
    phase: 'queue-retry-entry',
    state: 'ready',
    elapsedMs: 2,
    method: 'unknown',
    threadRef: 'a'.repeat(20),
    requestRef: 'a'.repeat(36),
  })
  dispose()
  expect(close).toHaveBeenCalledOnce()
})
