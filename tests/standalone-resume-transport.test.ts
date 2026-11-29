import { expect, it } from 'vitest'
import { fixture } from './fixtures/standalone-manager-client.js'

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
