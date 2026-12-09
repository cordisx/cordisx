import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import { NativeComposerRequestObserver } from '../packages/cli/src/renderer/native-composer-request-observer.js'

describe('native composer settings notification', () => {
  function harness() {
    const dom = new JSDOM('<!doctype html>')
    const settingsUpdated = vi.fn()
    const publishPatch = vi.fn()
    const observer = new NativeComposerRequestObserver(dom.window as unknown as Window, 'local', {
      threadId: () => 'thread',
      navigationGeneration: () => 1,
      turnGeneration: () => 0,
      snapshot: () => ({
        available: true,
        busy: false,
        threadId: 'thread',
        modelProvider: 'aiden',
        model: 'model',
        reasoningEffort: 'low',
      }),
      busy: () => false,
      setBusy: vi.fn(),
      advanceTurn: vi.fn(),
      clearTurnStatusRetry: vi.fn(),
      scheduleTurnStatusRefresh: vi.fn(),
      publishPatch,
      refreshSelection: vi.fn(async () => {}),
      settingsUpdated,
      receiveOwnRequest: () => false,
      modelControl: () => undefined,
      confirmEffective: vi.fn(),
      confirmModel: vi.fn(),
    })
    return {
      settingsUpdated,
      publishPatch,
      request(params: Record<string, unknown>, method = 'thread/resume') {
        dom.window.dispatchEvent(
          new dom.window.CustomEvent('codex-message-from-view', {
            detail: { type: 'mcp-request', hostId: 'local', request: { id: 'request', method, params } },
          }),
        )
      },
      response(result: Record<string, unknown>, error?: Record<string, unknown>) {
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: {
              type: 'mcp-response',
              hostId: 'local',
              message: { id: 'request', result, ...(error ? { error } : {}) },
            },
          }),
        )
      },
      notify(params: Record<string, unknown>, hostId = 'local') {
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'mcp-notification', hostId, message: { method: 'thread/settings/updated', params } },
          }),
        )
      },
      close() {
        observer.dispose()
        dom.window.close()
      },
    }
  }

  it.each(['threadSettings', 'settings'])('reads real effort updates from %s', field => {
    const h = harness()
    try {
      h.notify({ threadId: 'thread', [field]: { model: 'model', modelProvider: 'aiden', effort: 'high' } })
      expect(h.settingsUpdated).toHaveBeenCalledWith({
        modelProvider: 'aiden',
        model: 'model',
        reasoningEffort: 'high',
      })
      h.notify({ threadId: 'thread', [field]: { model: 'model', effort: 'low', serviceTier: 'priority' } })
      expect(h.settingsUpdated).toHaveBeenLastCalledWith({
        modelProvider: 'aiden',
        model: 'model',
        reasoningEffort: 'low',
        serviceTier: 'priority',
      })
    } finally {
      h.close()
    }
  })

  it.each([
    { model: 'another-model', effort: 'high' },
    { model: 'model', modelProvider: 'another-provider', effort: 'high' },
    { model: 'model', effort: 'unsupported' },
    { effort: 'high' },
  ])('does not adopt effort without the matching authoritative tuple: %j', threadSettings => {
    const h = harness()
    try {
      h.notify({ threadId: 'thread', threadSettings })
      expect(h.settingsUpdated).toHaveBeenCalledWith(undefined)
    } finally {
      h.close()
    }
  })

  it('does not read another thread or host notification', () => {
    const h = harness()
    try {
      h.notify({ threadId: 'other', threadSettings: { model: 'model', effort: 'high' } })
      h.notify({ threadId: 'thread', threadSettings: { model: 'model', effort: 'high' } }, 'remote')
      expect(h.settingsUpdated).not.toHaveBeenCalled()
    } finally {
      h.close()
    }
  })

  it('reads acknowledged reasoning effort from resumed thread metadata', () => {
    const h = harness()
    try {
      h.request({
        threadId: 'thread',
        modelProvider: 'aiden',
        model: 'model',
        config: { model_reasoning_effort: 'low' },
      })
      h.response({ thread: { id: 'thread', reasoningEffort: 'high' } })
      expect(h.publishPatch).toHaveBeenLastCalledWith(expect.objectContaining({ reasoningEffort: 'high' }))
    } finally {
      h.close()
    }
  })

  it('does not combine a new result effort with the old requested model identity', () => {
    const h = harness()
    try {
      h.request({ threadId: 'thread', modelProvider: 'aiden', model: 'model', effort: 'low' })
      h.response({ thread: { id: 'thread', modelProvider: 'aiden', model: 'new-model', reasoningEffort: 'high' } })
      expect(h.publishPatch).toHaveBeenLastCalledWith(expect.objectContaining({
        modelProvider: 'aiden',
        model: 'new-model',
        reasoningEffort: 'high',
      }))
    } finally {
      h.close()
    }
  })

  it.each([
    { reasoningEffort: 'high' },
    { effort: 'high' },
    { config: { model_reasoning_effort: 'high' } },
  ])('retains an accepted explicit resume effort when legacy result omits it: %j', params => {
    const h = harness()
    try {
      h.request({ threadId: 'thread', modelProvider: 'aiden', model: 'model', ...params })
      h.response({ thread: { id: 'thread' } })
      expect(h.publishPatch).toHaveBeenLastCalledWith(expect.objectContaining({ reasoningEffort: 'high' }))
    } finally {
      h.close()
    }
  })

  it('does not publish effort from a rejected or unrelated resume', () => {
    const h = harness()
    try {
      h.request({ threadId: 'thread', modelProvider: 'aiden', model: 'model', effort: 'high' })
      h.response({ thread: { id: 'thread', reasoningEffort: 'high' } }, { message: 'rejected' })
      expect(h.publishPatch).not.toHaveBeenCalled()
      h.request({ threadId: 'other', modelProvider: 'aiden', model: 'model', effort: 'high' })
      h.response({ thread: { id: 'other', reasoningEffort: 'high' } })
      expect(h.publishPatch).not.toHaveBeenCalled()
    } finally {
      h.close()
    }
  })
})
