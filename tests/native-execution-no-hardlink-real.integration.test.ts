import { afterAll, expect, vi } from 'vitest'

const observed = vi.hoisted(() => ({ fallbackAttempts: 0 }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async link(source: string, target: string) {
      if (target.includes('.dispatch-intents/')) {
        observed.fallbackAttempts++
        throw Object.assign(new Error('synthetic unsupported hard link'), { code: 'ENOTSUP' })
      }
      return await actual.link(source, target)
    },
  }
})

// Reuse the real bundled app-server, synthetic model, permissions and exact payload checks.
await import('./native-execution-precedence-real.integration.test.js')
afterAll(() => {
  if (process.env.CORDISX_SESSION_NATIVE_TEST_EXECUTABLE) expect(observed.fallbackAttempts).toBeGreaterThan(0)
})
