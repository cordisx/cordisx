import { afterEach, describe, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { composer } from './fixtures/native-model-provider-composer.js'
import { harness, install, message } from './fixtures/native-model-provider-transport-harness.js'
import { CodexDesktopNativeModelProviderTransport } from '../packages/cli/src/renderer/native-model-provider-transport.js'
import { COMPOSER_DIAGNOSTIC_CHANNEL } from '../packages/cli/src/renderer/native-composer-diagnostics.js'
import { nativeComposerConfigCache } from '../packages/cli/src/renderer/native-composer-config-cache.js'
import { modelProviderCopy, nativeSendFailureCode } from '../packages/cli/src/renderer/model-provider-copy.js'
import type { NativeProviderSelectionCommandChannel } from '../packages/cli/src/renderer/native-provider-selection-client.js'

function captureComposerDiagnostics(): {
  events: Record<string, unknown>[]
  restore: () => void
} {
  const events: Record<string, unknown>[] = []
  const spy = vi.spyOn(console, 'debug').mockImplementation((...args: unknown[]) => {
    if (args[0] !== COMPOSER_DIAGNOSTIC_CHANNEL || typeof args[1] !== 'string') return
    try {
      events.push(JSON.parse(args[1]) as Record<string, unknown>)
    } catch { /* ignore */ }
  })
  return { events, restore: () => spy.mockRestore() }
}

function appendComposerRoot(document: Document, threadId: string | null, model = 'model-a'): HTMLElement {
  const root = document.createElement('main')
  root.setAttribute('data-codex-composer-root', '')
  root.setAttribute('data-composer-placement', threadId ? 'thread' : 'home')
  root.innerHTML = `${threadId ? `<i data-above-composer-conversation-id="${threadId}"></i>` : ''}
    <footer data-composer-footer-responsive>
      <span><button data-codex-intelligence-trigger="true" aria-haspopup="menu">Model</button></span>
    </footer>`
  document.body.append(root)
  for (const element of [root, ...root.querySelectorAll<HTMLElement>('*')]) {
    element.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 20,
      bottom: 20,
      width: 20,
      height: 20,
      toJSON: () => ({}),
    })
  }
  const trigger = root.querySelector<HTMLElement>('[data-codex-intelligence-trigger]')!
  Object.defineProperty(trigger, '__reactFiber$test', {
    configurable: true,
    value: {
      memoizedProps: {},
      return: {
        memoizedProps: {
          model,
          reasoningEffort: 'high',
          models: [{
            model,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          }],
          modelOptions: [{ model: { model }, disabledReason: null }],
          powerSelections: [
            { model, reasoningEffort: 'low' },
            { model, reasoningEffort: 'high' },
          ],
          menuView: 'simple',
          open: false,
          showReasoningEffortControls: true,
          onSelectModelOption: () => {},
          onToggleMenuView: () => {},
          onSelectModel: async () => {},
          onSelectReasoningEffort: () => {},
        },
      },
    },
  })
  return root
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve()
  }
}

describe('native composer config/read resilience', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not poison Composer B when Composer A disposes during an in-flight shared config/read', async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'app://-/index.html' })
    const rootA = appendComposerRoot(dom.window.document, 'thread-a')
    const rootB = appendComposerRoot(dom.window.document, 'thread-b')

    const configRequests: Record<string, unknown>[] = []
    const bridge = {
      sendMessageFromView: async (envelope: { request?: Record<string, unknown> }) => {
        const request = envelope.request
        if (!request) return
        if (request.method === 'config/read') {
          configRequests.push(request)
          // Hold Composer A's first request; respond immediately once Composer B retries.
          if (configRequests.length === 1) return
          queueMicrotask(() =>
            message(dom.window, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: {
                  config: {
                    model_provider: 'provider-a',
                    model: 'model-a',
                    model_providers: { 'provider-a': { name: 'Recovered Provider' } },
                  },
                },
              },
            })
          )
          return
        }
        const params = request.params as Record<string, unknown>
        const result = request.method === 'thread/read'
          ? { thread: { id: params.threadId, status: { type: 'idle' }, modelProvider: 'provider-a' } }
          : { data: [], nextCursor: null }
        queueMicrotask(() =>
          message(dom.window, {
            type: 'mcp-response',
            hostId: 'local',
            message: { id: request.id, result },
          })
        )
      },
    }
    install('window', dom.window)
    install('document', dom.window.document)
    install('location', dom.window.location)
    install('codexWindowType', 'electron')
    install('electronBridge', bridge)

    const channel: NativeProviderSelectionCommandChannel = {
      selectionRead: vi.fn(async ({ effective }) => ({
        available: true,
        revision: 1,
        effective: effective ?? { providerId: 'provider-a', model: 'model-a' },
      })),
      selectionSelect: vi.fn(),
      selectionDiscard: vi.fn(),
      submissionPrepare: vi.fn(),
      submissionConfirm: vi.fn(),
      submissionCancel: vi.fn(),
    }

    const transportA = await CodexDesktopNativeModelProviderTransport.connect(
      true,
      { targetId: 'target', rendererGeneration: 'gen-1' },
      channel,
      () => undefined,
      rootA,
      'composer-a',
    )
    const transportB = await CodexDesktopNativeModelProviderTransport.connect(
      true,
      { targetId: 'target', rendererGeneration: 'gen-1' },
      channel,
      () => undefined,
      rootB,
      'composer-b',
    )
    expect(transportA).toBeDefined()
    expect(transportB).toBeDefined()

    try {
      await flushMicrotasks()
      expect(configRequests).toHaveLength(1)
      expect(transportB!.getSnapshot().available).toBe(false)

      // Unmount Composer A while the shared config/read is in flight.
      transportA!.dispose()

      await vi.waitFor(() => {
        expect(configRequests).toHaveLength(2)
        expect(transportB!.getSnapshot()).toMatchObject({
          available: true,
          threadId: 'thread-b',
          modelProvider: 'provider-a',
          model: 'model-a',
          providerLabel: 'Recovered Provider',
        })
      })
      expect(nativeComposerConfigCache(bridge, 'local').consecutiveTimeouts).toBe(0)
    } finally {
      transportA?.dispose()
      transportB?.dispose()
      dom.window.close()
    }
  })

  it('degrades cleanly to lastGood on config/read timeout when thread/read is healthy, keeps sends open, and reconciles on recovery', async () => {
    const diag = captureComposerDiagnostics()
    let stallConfig = false
    let recovered = false
    const h = await harness((request, view) => {
      if (request.method === 'config/read') {
        if (stallConfig) return true
        if (recovered) {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: {
                  config: {
                    model_provider: 'provider-a',
                    model: 'model-a',
                    model_providers: { 'provider-a': { name: 'Reconciled Provider' } },
                  },
                },
              },
            })
          )
          return true
        }
      }
    })
    const bridge = (globalThis as unknown as {
      electronBridge: Parameters<typeof nativeComposerConfigCache>[0]
    }).electronBridge
    const cache = nativeComposerConfigCache(bridge, 'local')

    try {
      expect(h.transport.getSnapshot()).toMatchObject({ available: true, threadId: 'thread-1' })
      expect(cache.lastGoodConfig()).toMatchObject({ model_provider: 'provider-a', model: 'model-a' })

      vi.useFakeTimers()

      // Switch to thread-2 while config/read stalls and thread/read stays healthy.
      stallConfig = true
      composer(h.dom.window.document, 'thread-2')
      await flushMicrotasks()
      expect(h.transport.getSnapshot().available).toBe(false)

      // Advance past the 30s config/read timeout.
      await vi.advanceTimersByTimeAsync(30_000)
      await flushMicrotasks()

      expect(cache.consecutiveTimeouts).toBe(1)
      expect(h.transport.getSnapshot()).toMatchObject({
        available: true,
        busy: false,
        threadId: 'thread-2',
        modelProvider: 'provider-a',
        model: 'model-a',
      })
      expect(h.transport.getSnapshot().unavailableReason).toBeUndefined()
      expect(diag.events).toContainEqual(expect.objectContaining({
        phase: 'config/read',
        state: 'degraded-last-good',
        consecutiveTimeouts: 1,
        hasLastGood: true,
        threadReadHealthy: true,
      }))

      // Sending must succeed without CX-SEND-PROJECTION lockout.
      h.channel.submissionPrepare.mockResolvedValueOnce({ status: 'pass-through' })
      const hook = (globalThis as unknown as {
        __cordisxNativeSubmitHook: (descriptor: Record<string, unknown>) => Promise<{ allow: boolean }>
      }).__cordisxNativeSubmitHook
      await expect(hook({
        target: 'local',
        thread: 'thread-2',
        followUp: 'local',
        followUpThread: 'thread-2',
        response: false,
        promptOverride: false,
      })).resolves.toEqual({ allow: true })
      expect(h.transport.getSnapshot().submissionError).toBeUndefined()

      // First backoff probe (5s): app-server has recovered -> resets consecutiveTimeouts and reconciles fresh config.
      stallConfig = false
      recovered = true
      await vi.advanceTimersByTimeAsync(5_000)
      await flushMicrotasks()

      expect(cache.consecutiveTimeouts).toBe(0)
      expect(h.transport.getSnapshot()).toMatchObject({
        available: true,
        threadId: 'thread-2',
        providerLabel: 'Reconciled Provider',
      })
    } finally {
      diag.restore()
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('degrades cleanly to lastGood on new-chat when config/read times out', async () => {
    let stallConfig = false
    const h = await harness(request => {
      if (stallConfig && request.method === 'config/read') return true
    })
    try {
      expect(h.transport.getSnapshot().available).toBe(true)
      vi.useFakeTimers()
      stallConfig = true
      composer(h.dom.window.document, null)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(30_000)
      await flushMicrotasks()
      expect(h.transport.getSnapshot()).toMatchObject({
        available: true,
        busy: false,
        modelProvider: 'provider-a',
        model: 'model-a',
      })
      expect(h.transport.getSnapshot().threadId).toBeUndefined()
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('stays fail-closed when thread/read fails even if lastGood exists', async () => {
    let failReads = false
    const h = await harness((request, view) => {
      if (!failReads) return
      if (request.method === 'config/read') return true
      if (request.method === 'thread/read') {
        queueMicrotask(() =>
          message(view, {
            type: 'mcp-response',
            hostId: 'local',
            message: { id: request.id, error: { message: 'thread/read failed' } },
          })
        )
        return true
      }
    })
    try {
      expect(h.transport.getSnapshot().available).toBe(true)
      vi.useFakeTimers()
      failReads = true
      composer(h.dom.window.document, 'thread-broken')
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(30_000)
      await flushMicrotasks()
      expect(h.transport.getSnapshot()).toMatchObject({ available: false, threadId: 'thread-broken' })
      expect(h.transport.getSnapshot().unavailableReason).toBeUndefined()
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('stays fail-closed on cold-boot config/read timeout, emits stall telemetry on consecutive timeouts, surfaces specific copy, and recovers when probe succeeds', async () => {
    vi.useFakeTimers()
    const diag = captureComposerDiagnostics()
    let stallConfig = true
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'app://-/index.html' })
    const control = composer(dom.window.document, 'thread-cold')
    const root = control.trigger.closest<HTMLElement>('[data-codex-composer-root]')!
    const bridge = {
      sendMessageFromView: async (envelope: { request?: Record<string, unknown> }) => {
        const request = envelope.request
        if (!request) return
        if (request.method === 'config/read') {
          if (stallConfig) return
          queueMicrotask(() =>
            message(dom.window, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: { config: { model_provider: 'provider-a', model: 'model-a' } },
              },
            })
          )
          return
        }
        const params = request.params as Record<string, unknown>
        const result = request.method === 'thread/read'
          ? { thread: { id: params.threadId, status: { type: 'idle' }, modelProvider: 'provider-a' } }
          : { data: [], nextCursor: null }
        queueMicrotask(() =>
          message(dom.window, {
            type: 'mcp-response',
            hostId: 'local',
            message: { id: request.id, result },
          })
        )
      },
    }
    install('window', dom.window)
    install('document', dom.window.document)
    install('location', dom.window.location)
    install('codexWindowType', 'electron')
    install('electronBridge', bridge)
    install('__cordisxNativeSubmitHook', undefined)
    install('__cordisxNativeSubmissionAuthority', undefined)

    const channel: NativeProviderSelectionCommandChannel = {
      selectionRead: vi.fn(async ({ effective }) => ({
        available: true,
        revision: 1,
        effective: effective ?? { providerId: 'provider-a', model: 'model-a' },
      })),
      selectionSelect: vi.fn(),
      selectionDiscard: vi.fn(),
      submissionPrepare: vi.fn(),
      submissionConfirm: vi.fn(),
      submissionCancel: vi.fn(),
    }

    const transport = await CodexDesktopNativeModelProviderTransport.connect(
      true,
      { targetId: 'target', rendererGeneration: 'gen-cold' },
      channel,
      () => undefined,
      root,
      'composer-cold',
    )
    expect(transport).toBeDefined()
    const cache = nativeComposerConfigCache(bridge, 'local')

    try {
      // 1st cold-boot timeout (30s): fail-closed, specific unavailableReason, specific send refusal code.
      await vi.advanceTimersByTimeAsync(30_000)
      await flushMicrotasks()

      expect(cache.lastGoodConfig()).toBeUndefined()
      expect(cache.consecutiveTimeouts).toBe(1)
      expect(transport!.getSnapshot()).toMatchObject({
        available: false,
        busy: false,
        unavailableReason: 'config-read-timeout',
      })

      const hook = (globalThis as unknown as {
        __cordisxNativeSubmitHook: (descriptor: Record<string, unknown>) => Promise<{ allow: boolean }>
      }).__cordisxNativeSubmitHook
      await expect(hook({
        target: 'local',
        thread: 'thread-cold',
        followUp: 'local',
        followUpThread: 'thread-cold',
        response: false,
        promptOverride: false,
      })).resolves.toEqual({ allow: false })
      expect(transport!.getSnapshot().submissionError).toBe('CX-SEND-CONFIG-TIMEOUT')

      // Verify accurate localized copy distinguishes config/read timeout from generic unavailability.
      expect(nativeSendFailureCode('config-read-timeout')).toBe('CX-SEND-CONFIG-TIMEOUT')
      const zh = modelProviderCopy('zh-CN')
      const en = modelProviderCopy('en-US')
      expect(zh.configReadTimeout).toContain('config/read')
      expect(zh.configReadTimeout).not.toBe(zh.unavailable)
      expect(zh.nativeSendFailures['CX-SEND-CONFIG-TIMEOUT']).toContain('config/read')
      expect(en.configReadTimeout).toMatch(/config\/read/i)
      expect(en.configReadTimeout).not.toBe(en.unavailable)
      expect(en.nativeSendFailures['CX-SEND-CONFIG-TIMEOUT']).toMatch(/config\/read/i)

      // 2nd timeout via first backoff probe (5s wait + 30s timeout): emits config-read-stalled telemetry.
      await vi.advanceTimersByTimeAsync(5_000)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(30_000)
      await flushMicrotasks()

      expect(cache.consecutiveTimeouts).toBe(2)
      expect(diag.events).toContainEqual(expect.objectContaining({
        phase: 'config/read',
        state: 'config-read-stalled',
        consecutiveTimeouts: 2,
        hasLastGood: false,
        threadReadHealthy: true,
      }))

      // Next backoff probe (15s): app-server recovers -> resets counter and brings composer online.
      stallConfig = false
      await vi.advanceTimersByTimeAsync(15_000)
      await flushMicrotasks()

      expect(cache.consecutiveTimeouts).toBe(0)
      expect(transport!.getSnapshot()).toMatchObject({
        available: true,
        threadId: 'thread-cold',
        modelProvider: 'provider-a',
        model: 'model-a',
      })
      expect(transport!.getSnapshot().unavailableReason).toBeUndefined()
    } finally {
      diag.restore()
      transport?.dispose()
      dom.window.close()
    }
  })
})
