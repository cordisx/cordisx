import { afterEach, expect, it, vi } from 'vitest'
import { fixture } from './fixtures/standalone-manager-client.js'

afterEach(() => vi.useRealTimers())

it('recovers an idle tab when its restarted service recognizes the prior session', async () => {
  vi.useFakeTimers()
  const test = fixture({ issueResume: true, reconnectSessionAt: 4 })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('refresh')
    const check = test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/session').at(-1)!
    expect(check[1].headers).toMatchObject({ 'x-cordisx-resume-id': 'f'.repeat(64) })
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBe('f'.repeat(64))
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not reconnect or replay when a write has an unknown result', async () => {
  vi.useFakeTimers()
  const test = fixture({
    issueResume: true,
    reconnectSessionAt: 4,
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
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('result-unknown')
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBeNull()
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/binding')).toHaveLength(1)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})
