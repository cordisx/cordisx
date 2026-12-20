import { expect, it, vi } from 'vitest'
import {
  isNativeSendFailureCode,
  modelProviderCopy,
  nativeSendFailureCode,
} from '../packages/cli/src/renderer/model-provider-copy.js'
import {
  nativeAdmissionError,
  nativeAdmissionErrorCode,
} from '../packages/cli/assets/launcher/native-provider-errors.mjs'
import { prepareObservedForward } from '../packages/cli/assets/launcher/native-observed-forward-prepare.mjs'
import { harness, message, nativeRequest, settle } from './fixtures/native-model-provider-transport-harness.js'
import { composer } from './fixtures/native-model-provider-composer.js'

const code = 'CX-SEND-EXECUTION-STATE'

it('carries the exact pre-dispatch execution-state failure to the renderer', () => {
  const error = nativeAdmissionError(code)
  expect(nativeAdmissionErrorCode(error)).toBe(code)
  expect(isNativeSendFailureCode(code)).toBe(true)
  expect(nativeSendFailureCode(code)).toBe(code)
})

it.each(['zh-CN', 'en-US'] as const)(
  'explains a definite pre-dispatch refusal in %s without another authorization',
  locale => {
    const text = (modelProviderCopy(locale).nativeSendFailures as Record<string, string>)[code]
    expect(text).toContain(code)
    if (locale === 'zh-CN') {
      expect(text).toMatch(/未发出|未发送/u)
      expect(text).toMatch(/设置|权限/u)
      expect(text).not.toMatch(/再次授权|重新授权|已保留|刷新/u)
    } else {
      expect(text).toMatch(/not sent/iu)
      expect(text).toMatch(/setting|permission/iu)
      expect(text).not.toMatch(/authori[sz]e again|draft is preserved|refresh/iu)
    }
  },
)

it('keeps an unknown dispatch outcome distinct from a known pre-dispatch refusal', () => {
  const zh = modelProviderCopy('zh-CN').nativeSendFailures['CX-SEND-UNKNOWN']
  const en = modelProviderCopy('en-US').nativeSendFailures['CX-SEND-UNKNOWN']
  expect(zh).toMatch(/无法确认|未确认/u)
  expect(en).toMatch(/could not be confirmed|unknown/iu)
  expect(zh).not.toMatch(/未发出|未发送/u)
  expect(en).not.toMatch(/not sent/iu)
})

it('refuses before native dispatch without modifying the input supplied to the Host', async () => {
  const line = JSON.stringify({
    id: 1,
    method: 'turn/start',
    params: {
      threadId: 'synthetic',
      input: [{ type: 'text', text: 'synthetic-draft', text_elements: [] }],
    },
  })
  const forwardNative = vi.fn(), writeDesktop = vi.fn(async () => {})
  const result = await prepareObservedForward(line, {
    forwardNative,
    writeDesktop,
    contextCapture: undefined,
    tracking: { track: vi.fn() },
    chatControl: {
      desktopResponse: () => false,
      prepare: async () => {
        throw new Error('EXECUTION_STATE_UNCONFIRMED')
      },
    },
    diagnostics: {
      measure: async (_message: unknown, _phase: string, action: () => Promise<unknown>) => await action(),
    },
  })
  expect(result).toBeUndefined()
  expect(forwardNative).not.toHaveBeenCalled()
  expect(JSON.parse(line).params.input[0].text).toBe('synthetic-draft')
  expect(writeDesktop).toHaveBeenCalledWith(expect.objectContaining({
    id: 1,
    error: expect.objectContaining({ data: { code } }),
  }))
})

it('delivers the matching native pre-dispatch failure to the active composer notification state', async () => {
  const h = await harness(undefined, undefined, undefined, true)
  try {
    nativeRequest(h.dom.window, { id: 'synthetic-request', method: 'turn/start', params: { threadId: 'thread-1' } })
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: 'synthetic-request',
        error: nativeAdmissionError(code),
      },
    })
    await vi.waitFor(() => expect(h.transport.getSnapshot().submissionError).toBe(code))
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not misreport a matching code as not sent after a native turn has started', async () => {
  const h = await harness(undefined, undefined, undefined, true)
  try {
    nativeRequest(h.dom.window, { id: 'sent-request', method: 'turn/start', params: { threadId: 'thread-1' } })
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: {
        method: 'turn/started',
        params: { threadId: 'thread-1', turn: { id: 'actual-turn', status: 'inProgress' } },
      },
    })
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: 'sent-request',
        error: { code: -32000, data: { code } },
      },
    })
    await settle()
    expect(h.transport.getSnapshot().submissionError).not.toBe(code)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not show a late refusal from an earlier composer generation in the current chat', async () => {
  const h = await harness()
  try {
    nativeRequest(h.dom.window, { id: 'old-request', method: 'turn/start', params: { threadId: 'thread-1' } })
    composer(h.dom.window.document, 'other-thread')
    await settle()
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: 'old-request',
        error: nativeAdmissionError(code),
      },
    })
    await settle()
    expect(h.transport.getSnapshot().submissionError).not.toBe(code)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not report an ordinary upstream error as a definite pre-dispatch failure', async () => {
  const h = await harness(undefined, undefined, undefined, true)
  try {
    nativeRequest(h.dom.window, { id: 'unknown-request', method: 'turn/start', params: { threadId: 'thread-1' } })
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: { id: 'unknown-request', error: { code: -32000, data: { code: 'UPSTREAM_ERROR' } } },
    })
    await settle()
    expect(h.transport.getSnapshot().submissionError).not.toBe(code)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('retires unresolved submission observations on navigation without retrying them', async () => {
  const h = await harness()
  const observed = h.transport as unknown as { requestObserver: { submissions: Map<string, unknown> } }
  const dispatched: string[] = []
  h.dom.window.addEventListener('codex-message-from-view', event => {
    const request = (event as CustomEvent<{ request?: { method?: string } }>).detail?.request
    if (request?.method === 'turn/start') dispatched.push(request.method)
  })
  try {
    for (let index = 0; index < 3; index += 1) {
      nativeRequest(h.dom.window, { id: `unresolved-${index}`, method: 'turn/start', params: { threadId: 'thread-1' } })
    }
    expect(observed.requestObserver.submissions.size).toBe(3)
    composer(h.dom.window.document, 'thread-2')
    await vi.waitFor(() => expect(h.transport.getSnapshot().threadId).toBe('thread-2'))
    await vi.waitFor(() => expect(observed.requestObserver.submissions.size).toBe(0))
    expect(dispatched).toHaveLength(3)
    expect(h.transport.getSnapshot().submissionError).not.toBe(code)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('retires unresolved observations when the transport disconnects without retrying them', async () => {
  const h = await harness()
  const observed = h.transport as unknown as { requestObserver: { submissions: Map<string, unknown> } }
  const dispatched: string[] = []
  h.dom.window.addEventListener('codex-message-from-view', event => {
    const request = (event as CustomEvent<{ request?: { method?: string } }>).detail?.request
    if (request?.method === 'turn/start') dispatched.push(request.method)
  })
  try {
    nativeRequest(h.dom.window, { id: 'lost-response', method: 'turn/start', params: { threadId: 'thread-1' } })
    expect(observed.requestObserver.submissions.size).toBe(1)
    h.transport.dispose()
    expect(observed.requestObserver.submissions.size).toBe(0)
    await settle()
    expect(dispatched).toHaveLength(1)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('correlates a Host refusal for a numeric request identifier', async () => {
  const h = await harness(undefined, undefined, undefined, true)
  try {
    nativeRequest(h.dom.window, { id: 0, method: 'turn/start', params: { threadId: 'thread-1' } })
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: { id: 0, error: nativeAdmissionError(code) },
    })
    await vi.waitFor(() => expect(h.transport.getSnapshot().submissionError).toBe(code))
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('does not infer a disconnect disposal or retry an unknown send when a bridge request rejects', async () => {
  const h = await harness()
  const observed = h.transport as unknown as {
    requestObserver: { submissions: Map<string, unknown> }
    requestClient: { request(method: string, params: Record<string, unknown>): Promise<unknown> }
  }
  const bridge =
    (globalThis as unknown as { electronBridge: { sendMessageFromView: () => Promise<unknown> } }).electronBridge
  const sendEvents: string[] = []
  h.dom.window.addEventListener('codex-message-from-view', event => {
    const request = (event as CustomEvent<{ request?: { method?: string } }>).detail?.request
    if (request?.method === 'turn/start') sendEvents.push(request.method)
  })
  try {
    nativeRequest(h.dom.window, { id: 'uncertain-send', method: 'turn/start', params: { threadId: 'thread-1' } })
    bridge.sendMessageFromView = async () => {
      throw new Error('synthetic IPC disconnect')
    }
    await expect(observed.requestClient.request('thread/read', { threadId: 'thread-1' })).rejects.toThrow(
      'synthetic IPC disconnect',
    )
    await settle()
    expect(observed.requestObserver.submissions.size).toBe(1)
    expect(h.transport.getSnapshot().submissionError).not.toBe(code)
    expect(sendEvents).toHaveLength(1)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it('bounds unanswered same-session observations without dropping new actions or replaying old ones', async () => {
  const h = await harness()
  const observed = h.transport as unknown as { requestObserver: { submissions: Map<string, unknown> } }
  let sends = 0
  h.dom.window.addEventListener('codex-message-from-view', event => {
    const request = (event as CustomEvent<{ request?: { method?: string } }>).detail?.request
    if (request?.method === 'turn/steer') sends += 1
  })
  try {
    for (let index = 0; index < 1100; index += 1) {
      nativeRequest(h.dom.window, {
        id: `unanswered-${index}`,
        method: 'turn/steer',
        params: {
          threadId: 'thread-1',
          expectedTurnId: 'active-turn',
          input: [],
        },
      })
    }
    expect(sends).toBe(1100)
    expect(observed.requestObserver.submissions.size).toBeLessThanOrEqual(256)
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: { id: 'unanswered-0', error: nativeAdmissionError(code) },
    })
    await settle()
    expect(h.transport.getSnapshot().submissionError).not.toBe(code)
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: { id: 'unanswered-1099', error: nativeAdmissionError(code) },
    })
    await vi.waitFor(() => expect(h.transport.getSnapshot().submissionError).toBe(code))
    expect(sends).toBe(1100)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it.each(
  [
    ['EXECUTION_OWNER_UNAVAILABLE', 'owner-unavailable'],
    ['adapter-owner-unavailable', 'owner-unavailable'],
    ['EXECUTION_OWNER_RESULT_UNKNOWN', 'owner-result-unknown'],
    ['EXECUTION_CONTEXT_UNAVAILABLE', 'context-unavailable'],
    ['Native control unavailable', 'execution-prepare-fallback'],
  ] as const,
)(
  'fails open and preserves original submission when chatControl.prepare rejects with %s',
  async (errorMessage, expectedReason) => {
    const { NativeTurnDiagnostics } = await import('../packages/cli/assets/launcher/native-turn-diagnostics.mjs')
    const events: Record<string, unknown>[] = []
    const diagnostics = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event))
    const raw = {
      id: 42,
      method: 'turn/start',
      params: {
        threadId: 'synthetic-thread',
        input: [{ type: 'text', text: 'synthetic-keep-open', text_elements: [] }],
        responsesapiClientMetadata: { 'cordisx.queue_intent': { kind: 'queue', queueId: 'q1' } },
      },
    }
    const line = JSON.stringify(raw)
    diagnostics.queued(raw)
    const forwardNative = vi.fn(), writeDesktop = vi.fn(async () => {})
    const result = await prepareObservedForward(line, {
      forwardNative,
      writeDesktop,
      contextCapture: undefined,
      tracking: { track: vi.fn() },
      chatControl: {
        desktopResponse: () => false,
        prepare: async (_method: string, params: Record<string, unknown>) => {
          params.threadId = 'mutated-by-prepare'
          throw new Error(errorMessage)
        },
      },
      diagnostics,
    })
    expect(writeDesktop).not.toHaveBeenCalled()
    expect(forwardNative).not.toHaveBeenCalled()
    expect(result).toBeDefined()
    expect(result!.line).toBe(line)
    expect(result!.message).toEqual(raw)
    expect(result!.params).toEqual(raw.params)
    expect(result!.originalQueueMessage).toEqual(raw)
    expect(events).toContainEqual(expect.objectContaining({
      event: 'model-send-stage',
      phase: 'execution-prepare',
      state: 'failed',
      outcome: 'fail-open',
      reason: expectedReason,
    }))
    expect(JSON.stringify(events)).not.toMatch(/synthetic-keep-open|synthetic-thread/u)
  },
)
