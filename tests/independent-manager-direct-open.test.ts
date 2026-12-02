import { expect, it } from 'vitest'
import { fixture } from './fixtures/standalone-manager-client.js'

it('opens a local Manager directly without a temporary entry link', async () => {
  const test = fixture({ direct: true, issueResume: true })
  try {
    expect(await test.manager.ready).toBe(true)
    const requests = test.fetch.mock.calls.filter(call => call[0] === '/api/session')
    expect(requests).toHaveLength(1)
    expect(JSON.parse(String(requests[0]![1].body))).toEqual({
      direct: true,
      resume: true,
      attempt: expect.stringMatching(/^[a-f0-9]{64}$/u),
    })
    expect(test.win.location.hash).toBe('')
    expect(test.unavailable).not.toHaveBeenCalled()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('opens locally after a saved recovery grant expires', async () => {
  const test = fixture({ resume: true, resumeExpired: true, issueResume: true })
  try {
    expect(await test.manager.ready).toBe(true)
    expect(test.fetch.mock.calls.filter(call => call[0].startsWith('/api/session/resume/'))).toHaveLength(1)
    const direct = test.fetch.mock.calls.filter(call => call[0] === '/api/session')
    expect(direct).toHaveLength(1)
    expect(JSON.parse(String(direct[0]![1].body))).toMatchObject({ direct: true, resume: true })
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('retries a lost local admission response using the same page attempt', async () => {
  const test = fixture({ direct: true, issueResume: true, entryTransportFailures: 1 })
  try {
    expect(await test.manager.ready).toBe(true)
    const requests = test.fetch.mock.calls.filter(call => call[0] === '/api/session')
    expect(requests).toHaveLength(2)
    const attempts = requests.map(([, options]) => JSON.parse(String(options.body)).attempt)
    expect(attempts[0]).toMatch(/^[a-f0-9]{64}$/u)
    expect(attempts[1]).toBe(attempts[0])
    expect(test.win.sessionStorage.getItem('cordisx-manager-entry-attempt')).toBeNull()
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})

it('opens locally after an old temporary link expires', async () => {
  const test = fixture({ entryUnauthorized: true, directFallback: true, issueResume: true })
  try {
    expect(await test.manager.ready).toBe(true)
    expect(test.fetch.mock.calls.filter(call => call[0] === '/api/session')).toHaveLength(2)
    expect(test.win.location.hash).toBe('')
  } finally {
    await test.manager.close()
    test.dom.window.close()
  }
})
