import { expect, it, vi } from 'vitest'
import { BrowserPlatformTasksBridge } from '../packages/cli/src/renderer/platform-tasks-binding.js'

it('forwards a task request with the owner token and retires the binding', async () => {
  let sent: Record<string, unknown> | undefined
  globalThis.__cordisxPlatformTasksRequestV1 = payload => {
    sent = JSON.parse(payload) as Record<string, unknown>
    globalThis.__cordisxPlatformTasksReceiveV1?.(JSON.stringify({
      requestId: sent.requestId,
      ok: true,
      value: { ok: true, value: { sessions: [] } },
    }))
  }
  const bridge = BrowserPlatformTasksBridge.connect()
  try {
    expect(bridge).toBeDefined()
    expect(await bridge!.list('token', 'grant-1', { providerIds: ['codex'] })).toMatchObject({
      ok: true,
      value: { sessions: [] },
    })
    expect(sent).toMatchObject({ token: 'token', authorizationRequestId: 'grant-1', input: { providerIds: ['codex'] } })
  } finally {
    bridge?.dispose()
    globalThis.__cordisxPlatformTasksRequestV1 = undefined
  }
  expect(globalThis.__cordisxPlatformTasksReceiveV1).toBeUndefined()
})

it('uses a 35s timeout for list operations and does not time out at 15s', async () => {
  vi.useFakeTimers()
  try {
    let lastRequestId: string | undefined
    globalThis.__cordisxPlatformTasksRequestV1 = payload => {
      const sent = JSON.parse(payload) as { requestId: string }
      lastRequestId = sent.requestId
    }
    const bridge = BrowserPlatformTasksBridge.connect()
    try {
      expect(bridge).toBeDefined()

      // Responds at 20s (after the old 15s timeout, before the new 35s timeout).
      const slowList = bridge!.list('token', 'grant-2', { providerIds: ['codex'] })
      await vi.advanceTimersByTimeAsync(20_000)
      globalThis.__cordisxPlatformTasksReceiveV1?.(JSON.stringify({
        requestId: lastRequestId,
        ok: true,
        value: { ok: true, value: { sessions: [] } },
      }))
      await expect(slowList).resolves.toMatchObject({ ok: true, value: { sessions: [] } })

      // Times out at 35s when no response arrives.
      const timedOutList = bridge!.list('token', 'grant-3', { providerIds: ['codex'] })
      await vi.advanceTimersByTimeAsync(34_999)
      let settled = false
      void timedOutList.then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(timedOutList).resolves.toMatchObject({
        ok: false,
        error: { code: 'adapter-unavailable' },
      })
    } finally {
      bridge?.dispose()
      globalThis.__cordisxPlatformTasksRequestV1 = undefined
    }
  } finally {
    vi.useRealTimers()
  }
})
