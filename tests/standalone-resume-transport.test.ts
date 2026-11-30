import { afterEach, expect, it, vi } from 'vitest'
import { fixture } from './fixtures/standalone-manager-client.js'

afterEach(() => vi.useRealTimers())

it('keeps the resume handle when the service is temporarily unreachable during recovery', async () => {
  const test = fixture({ resume: true, resumeTransportFailures: 2 })
  try {
    expect(await test.manager.ready).toBe(false)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('resume-interrupted')
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBe('e'.repeat(64))
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it.each([502, 503, 504])('recovers from an upstream %s during a resume exchange', async status => {
  const test = fixture({ resume: true, resumeGatewayFailures: [status], resumePendingResponses: 0 })
  try {
    expect(await test.manager.ready).toBe(true)
    const requests = test.fetch.mock.calls.filter(call => call[0].startsWith('/api/session/resume/'))
    expect(requests).toHaveLength(2)
    const attempts = requests.map(([, options]) => (JSON.parse(String(options.body)) as { attempt: string }).attempt)
    expect(attempts[0]).toMatch(/^[a-f0-9]{64}$/u)
    expect(new Set(attempts).size).toBe(1)
    expect(test.unavailable).not.toHaveBeenCalled()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('keeps a stable recovery attempt when the gateway remains unavailable', async () => {
  const test = fixture({ resume: true, resumeGatewayFailures: [503, 503] })
  try {
    expect(await test.manager.ready).toBe(false)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('resume-interrupted')
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBe('e'.repeat(64))
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-attempt')).toMatch(/^[a-f0-9]{64}:[a-f0-9]{64}$/u)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not schedule a legacy resume exchange again without a stable attempt', async () => {
  const test = fixture({ resume: true, resumeGatewayFailures: [503], resumeAttemptUnavailable: true })
  try {
    expect(await test.manager.ready).toBe(false)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(test.fetch.mock.calls.filter(call => call[0].startsWith('/api/session/resume/'))).toHaveLength(1)
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not schedule another legacy exchange after a recovery timeout', async () => {
  vi.useFakeTimers()
  const test = fixture({
    resume: true,
    resumePendingResponses: 100,
    resumePendingDelay: 19_000,
    resumeAttemptUnavailable: true,
  })
  try {
    await vi.advanceTimersByTimeAsync(45_100)
    expect(await test.manager.ready).toBe(false)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBe('e'.repeat(64))
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('recovers an idle poll only after the owner confirms the gateway lost no command', async () => {
  const test = fixture({ issueResume: true, controlledPoll: true, pollRecovery: true })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.waitFor(() => expect(test.pollStarted()).toBe(true))
    test.gatewayFailPoll(502)
    await vi.waitFor(() =>
      expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/poll')).toHaveLength(3)
    )
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/poll-recover')).toHaveLength(1)
    expect(test.unavailable).not.toHaveBeenCalled()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('does not retry a write when the poll gets a gateway failure', async () => {
  const test = fixture({ issueResume: true, controlledPoll: true, holdBindings: true, pluginManagement: true })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.waitFor(() => expect(test.pollStarted()).toBe(true))
    const target = test.win as unknown as Record<string, any>
    target.__cordisxPluginManagementReceiveV1 = vi.fn()
    target.__cordisxPluginManagementRequestV1(JSON.stringify({
      requestId: 'migration',
      operation: { kind: 'migrate-legacy-sources', input: { sources: [] } },
    }))
    await vi.waitFor(() => expect(test.fetch.mock.calls.some(call => call[0] === '/api/renderer/binding')).toBe(true))
    test.gatewayFailPoll(503)
    await vi.waitFor(() => expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('result-unknown'))
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/renderer/binding')).toHaveLength(1)
    expect(test.fetch.mock.calls.some(call => call[0] === '/api/renderer/poll-recover')).toBe(false)
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBeNull()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('keeps recovery after repeated gateway failures on idle session checks', async () => {
  vi.useFakeTimers()
  const test = fixture({ issueResume: true, sessionGatewayFailuresAt: { 4: 503, 5: 504 } })
  try {
    expect(await test.manager.ready).toBe(true)
    await vi.advanceTimersByTimeAsync(15_200)
    expect(test.unavailable).toHaveBeenCalledExactlyOnceWith('refresh')
    expect(test.win.sessionStorage.getItem('cordisx-manager-resume-id')).toBe('f'.repeat(64))
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})
