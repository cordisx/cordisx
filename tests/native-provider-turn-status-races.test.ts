import { expect, it, vi } from 'vitest'
import { harness, message, nativeRequest, settle } from './fixtures/native-model-provider-transport-harness.js'

it.each(['started', 'completed'] as const)(
  'does not let an older baseline overwrite a newer turn/%s notification',
  async event => {
    let hold = false
    let pending: Record<string, unknown> | undefined
    const h = await harness(
      request => {
        if (hold && request.method === 'thread/read') {
          pending = request
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      if (event === 'completed') {
        message(h.dom.window, {
          type: 'mcp-notification',
          hostId: 'local',
          message: {
            method: 'turn/started',
            params: { threadId: 'thread-1', turn: { id: 'synthetic-turn' } },
          },
        })
        expect(h.transport.getSnapshot().busy).toBe(true)
      }
      hold = true
      void (h.transport as any).refreshComposer()
      await vi.waitFor(() => expect(pending).toBeDefined())
      message(h.dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: {
          method: `turn/${event}`,
          params: { threadId: 'thread-1', turn: { id: 'synthetic-turn' } },
        },
      })
      expect(h.transport.getSnapshot().busy).toBe(event === 'started')
      hold = false
      message(h.dom.window, {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: pending!.id,
          result: {
            thread: {
              id: 'thread-1',
              status: { type: event === 'started' ? 'idle' : 'active' },
              modelProvider: 'provider-a',
            },
          },
        },
      })
      await settle()
      await settle()
      expect(h.transport.getSnapshot().busy).toBe(event === 'started')
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  },
)

it('does not let an older native resume response clear a subsequently started turn', async () => {
  const h = await harness(undefined, undefined, undefined, true)
  try {
    nativeRequest(h.dom.window, { id: 'old-resume', method: 'thread/resume', params: { threadId: 'thread-1' } })
    message(h.dom.window, {
      type: 'mcp-notification',
      hostId: 'local',
      message: {
        method: 'turn/started',
        params: { threadId: 'thread-1', turn: { id: 'synthetic-turn' } },
      },
    })
    expect(h.transport.getSnapshot().busy).toBe(true)
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: 'old-resume',
        result: { thread: { id: 'thread-1', status: { type: 'idle' } }, modelProvider: 'provider-a', model: 'model-a' },
      },
    })
    await settle()
    expect(h.transport.getSnapshot().busy).toBe(true)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it.each(['missing', 'future-status'] as const)(
  'does not treat a %s native resume status as proof that the active turn ended',
  async kind => {
    const h = await harness(undefined, undefined, undefined, true)
    try {
      message(h.dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: {
          method: 'turn/started',
          params: { threadId: 'thread-1', turn: { id: 'synthetic-turn' } },
        },
      })
      expect(h.transport.getSnapshot().busy).toBe(true)
      nativeRequest(h.dom.window, { id: 'resume-unknown', method: 'thread/resume', params: { threadId: 'thread-1' } })
      message(h.dom.window, {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: 'resume-unknown',
          result: {
            thread: {
              id: 'thread-1',
              ...(kind === 'missing' ? {} : { status: { type: 'future-status' } }),
            },
            modelProvider: 'provider-a',
            model: 'model-a',
          },
        },
      })
      await settle()
      expect(h.transport.getSnapshot().busy).toBe(true)
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  },
)

it('keeps an active question reply status after an older composer baseline returns idle', async () => {
  let hold = false
  const pending: Record<string, unknown>[] = []
  const h = await harness(
    request => {
      if (hold && request.method === 'thread/read') {
        pending.push(request)
        return true
      }
    },
    undefined,
    undefined,
    true,
  )
  try {
    const root = h.dom.window.document.querySelector('[data-codex-composer-root]')!
    const question = h.dom.window.document.createElement('div')
    question.setAttribute('data-codex-composer-request-navigation', 'true')
    root.append(question)
    hold = true
    void (h.transport as any).refreshComposer()
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    const questionRefresh = (h.transport as any).turn.refreshQuestion('thread-1')
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: pending[1]!.id,
        result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
      },
    })
    expect(await questionRefresh).toBe(true)
    expect(h.transport.getSnapshot().busy).toBe(true)
    hold = false
    message(h.dom.window, {
      type: 'mcp-response',
      hostId: 'local',
      message: {
        id: pending[0]!.id,
        result: { thread: { id: 'thread-1', status: { type: 'idle' }, modelProvider: 'provider-a' } },
      },
    })
    await settle()
    await settle()
    expect(h.transport.getSnapshot().busy).toBe(true)
  } finally {
    h.transport.dispose()
    h.dom.window.close()
  }
})

it.each(['started', 'completed'] as const)(
  'discards a retry activity read overtaken by a native turn/%s notification',
  async event => {
    let capture = false
    let pending: Record<string, unknown> | undefined
    const h = await harness(
      request => {
        if (capture && request.method === 'thread/read') {
          pending = request
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      capture = true
      const current = (h.transport as any).turn.retryActivity('thread-1')
      await vi.waitFor(() => expect(pending).toBeDefined())
      message(h.dom.window, {
        type: 'mcp-notification',
        hostId: 'local',
        message: { method: `turn/${event}`, params: { threadId: 'thread-1', turn: { id: 'synthetic-turn' } } },
      })
      message(h.dom.window, {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: pending!.id,
          result: { thread: { id: 'thread-1', status: { type: event === 'started' ? 'idle' : 'active' } } },
        },
      })
      await expect(current).resolves.toBeUndefined()
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  },
)
