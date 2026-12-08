import { afterEach, expect, it, vi } from 'vitest'
import { fixture } from './fixtures/standalone-manager-client.js'

afterEach(() => {
  vi.useRealTimers()
})

it('retires the document on a worker controller change without replay or rebind', async () => {
  const test = fixture()
  try {
    expect(await test.manager.ready).toBe(true)
    test.serviceWorker.dispatchEvent(new test.win.Event('controllerchange'))
    await vi.waitFor(() => expect(test.auth.revokeLocal).toHaveBeenCalledOnce())
    await test.manager.close()
    expect(test.unavailable).toHaveBeenCalledOnce()
    expect(test.runtime.dispose).toHaveBeenCalledOnce()
    expect(test.auth.recover).not.toHaveBeenCalled()
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/acknowledge')).toHaveLength(1)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('recovers a worker binding only while the owner session remains current', async () => {
  vi.useFakeTimers()
  const test = fixture()
  try {
    expect(await test.manager.ready).toBe(true)
    test.auth.isBound.mockResolvedValue(false)
    test.auth.recover.mockImplementation(async () => {
      test.auth.isBound.mockResolvedValue(true)
      return true
    })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(test.unavailable).not.toHaveBeenCalled()
    expect(test.auth.recover).toHaveBeenCalledOnce()
    expect(test.runtime.dispose).not.toHaveBeenCalled()
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/acknowledge')).toHaveLength(1)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('keeps a live renderer after one interrupted read-only session check', async () => {
  vi.useFakeTimers()
  const test = fixture({ sessionTransportFailuresAt: [4] })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/session')).toHaveLength(5)
    expect(test.unavailable).not.toHaveBeenCalled()
    expect(test.runtime.dispose).not.toHaveBeenCalled()
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/acknowledge')).toHaveLength(1)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('retains same-tab recovery after idle heartbeat transport failures', async () => {
  vi.useFakeTimers()
  const test = fixture({ issueResume: true, sessionTransportFailuresAt: [4, 5] })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('refresh')
    const close = test.fetch.mock.calls.find(call => call[0] === '/api/renderer/close')!
    expect(JSON.parse(String(close[1].body))).toEqual({ preserveResume: true })
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBe('f'.repeat(64))
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not retain heartbeat recovery while a dispatched write is unresolved', async () => {
  vi.useFakeTimers()
  const test = fixture({
    issueResume: true,
    sessionTransportFailuresAt: [4, 5],
    holdBindings: true,
    pluginManagement: true,
  })
  try {
    expect(await test.manager.ready).toBe(true)
    const target = test.win as unknown as Record<string, any>
    target.__cordisxPluginManagementReceiveV1 = vi.fn()
    target.__cordisxPluginManagementRequestV1(JSON.stringify({
      requestId: 'migration',
      operation: { kind: 'migrate-legacy-sources', input: { sources: [] } },
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/binding')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('result-unknown')
    const close = test.fetch.mock.calls.find(call => call[0] === '/api/renderer/close')!
    expect(JSON.parse(String(close[1].body))).toEqual({})
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBeNull()
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/binding')).toHaveLength(1)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not retain heartbeat recovery after an explicit owner rejection', async () => {
  vi.useFakeTimers()
  for (const options of [{ unauthorizedSessionAt: 4 }, { invalidSessionAt: 4 }]) {
    const test = fixture({ issueResume: true, ...options })
    try {
      expect(await test.manager.ready).toBe(true)
      await vi.advanceTimersByTimeAsync(15_200)
      expect(test.unavailable).toHaveBeenCalledExactlyOnceWith(undefined)
      const close = test.fetch.mock.calls.find(call => call[0] === '/api/renderer/close')!
      expect(JSON.parse(String(close[1].body))).toEqual({})
      expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBeNull()
    } finally {
      await test.manager.close()
      test.dom.window.close()
    }
  }
})

it('retires the renderer when the retried session check is still unavailable or no longer current', async () => {
  vi.useFakeTimers()
  for (
    const options of [
      { sessionTransportFailuresAt: [4, 5] },
      { sessionTransportFailuresAt: [4], invalidSessionAt: 5 },
    ]
  ) {
    const test = fixture(options)
    try {
      expect(await test.manager.ready).toBe(true)
      await vi.advanceTimersByTimeAsync(15_200)
      expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/session')).toHaveLength(5)
      expect(test.unavailable).toHaveBeenCalledOnce()
      expect(test.runtime.dispose).toHaveBeenCalledOnce()
    } finally {
      await test.manager.close()
      test.dom.window.close()
    }
  }
})

it('does not retry an explicit unauthorized session response', async () => {
  vi.useFakeTimers()
  const test = fixture({ unauthorizedSessionAt: 4 })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/session')).toHaveLength(4)
    expect(test.unavailable).toHaveBeenCalledOnce()
    expect(test.runtime.dispose).toHaveBeenCalledOnce()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not rebind after the owner revokes the session', async () => {
  vi.useFakeTimers()
  const test = fixture()
  try {
    expect(await test.manager.ready).toBe(true)
    test.auth.isBound.mockResolvedValue(false)
    test.revokeSession()
    await vi.advanceTimersByTimeAsync(15_000)
    await test.manager.close()
    expect(test.unavailable).toHaveBeenCalledOnce()
    expect(test.auth.recover).not.toHaveBeenCalled()
    expect(test.runtime.dispose).toHaveBeenCalledOnce()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not rebind when the worker binding check has an uncertain result', async () => {
  vi.useFakeTimers()
  const test = fixture()
  try {
    expect(await test.manager.ready).toBe(true)
    test.auth.isBound.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(15_000)
    await test.manager.close()
    expect(test.unavailable).toHaveBeenCalledOnce()
    expect(test.auth.recover).not.toHaveBeenCalled()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('retires a renderer if its owner session is revoked during worker recovery', async () => {
  vi.useFakeTimers()
  const test = fixture()
  try {
    expect(await test.manager.ready).toBe(true)
    test.auth.isBound.mockResolvedValue(false)
    test.auth.recover.mockImplementation(async () => {
      test.auth.isBound.mockResolvedValue(true)
      test.revokeSession()
      return true
    })
    await vi.advanceTimersByTimeAsync(15_000)
    await test.manager.close()
    expect(test.auth.recover).toHaveBeenCalledOnce()
    expect(test.unavailable).toHaveBeenCalledOnce()
    expect(test.auth.revokeLocal).toHaveBeenCalledOnce()
    expect(test.runtime.dispose).toHaveBeenCalledOnce()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})
