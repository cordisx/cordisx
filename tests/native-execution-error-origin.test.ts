import { expect, it } from 'vitest'
import {
  harness as renderer,
  message,
  nativeRequest,
  settle,
} from './fixtures/native-model-provider-transport-harness.js'
import { harness } from './fixtures/native-intermediary-harness.js'

const reservedCode = 'CX-SEND-EXECUTION-STATE'

it('does not let a native-origin response claim a Host pre-dispatch refusal', async () => {
  const h = await harness()
  try {
    // A native response can arrive without a turn/started notification, including
    // after an uncertain dispatch. Its error code is not evidence of a refusal.
    h.send({
      id: 'fixture-trigger',
      method: 'fixture/native-event',
      params: {
        event: {
          id: 'synthetic-request',
          error: {
            code: -32000,
            message: 'synthetic upstream failure',
            data: { code: reservedCode, detail: 'synthetic' },
          },
        },
      },
    })
    const response = JSON.parse(await h.read())
    expect(response.id).toBe('synthetic-request')
    expect(response.error.code).toBe(-32000)
    expect(response.error.data?.code).not.toBe(reservedCode)
    expect(response.error.data?.detail).toBe('synthetic')
  } finally {
    await h.close()
  }
})

it('preserves an unrelated native error without changing its data', async () => {
  const h = await harness()
  try {
    const error = { code: -32000, message: 'synthetic upstream failure', data: { code: 'OTHER', detail: 'synthetic' } }
    h.send({
      id: 'fixture-trigger',
      method: 'fixture/native-event',
      params: {
        event: { id: 'synthetic-request', error },
      },
    })
    expect(JSON.parse(await h.read()).error).toEqual(error)
  } finally {
    await h.close()
  }
})

it('does not label an uncertain native result as unsent in the composer', async () => {
  const native = await harness()
  const view = await renderer(undefined, undefined, undefined, true)
  try {
    nativeRequest(view.dom.window, { id: 'same-request', method: 'turn/start', params: { threadId: 'thread-1' } })
    native.send({
      id: 'fixture-trigger',
      method: 'fixture/native-event',
      params: {
        event: {
          id: 'same-request',
          error: { code: -32000, message: 'uncertain upstream', data: { code: reservedCode } },
        },
      },
    })
    const filtered = JSON.parse(await native.read())
    message(view.dom.window, { type: 'mcp-response', hostId: 'local', message: filtered })
    await settle()
    expect(view.transport.getSnapshot().submissionError).not.toBe(reservedCode)
  } finally {
    view.transport.dispose()
    view.dom.window.close()
    await native.close()
  }
})
