import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ start: vi.fn(), startup: vi.fn() }))
vi.mock('../packages/cli/src/independent-manager/standalone-client.js', () => ({
  startStandaloneManager: mocks.start,
}))
vi.mock('../packages/cli/src/independent-manager/standalone-startup.js', () => ({
  createStandaloneStartup: mocks.startup,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetModules()
  mocks.start.mockReset()
  mocks.startup.mockReset()
})

function setup(staysRecovering = false, initiallyPending = false) {
  vi.useFakeTimers()
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/?host=1' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('location', dom.window.location)
  const surfaces: Array<{ unavailable: ReturnType<typeof vi.fn> }> = []
  mocks.startup.mockImplementation(() => {
    let disposed = false
    const surface = {
      get disposed() {
        return disposed
      },
      connected: vi.fn(() => {
        disposed = true
        return true
      }),
      unavailable: vi.fn(),
    }
    surfaces.push(surface)
    return surface
  })
  const clients: Array<{ unavailable(reason: string): void; close: ReturnType<typeof vi.fn> }> = []
  mocks.start.mockImplementation(({ onUnavailable }: { onUnavailable(reason: string): void }) => {
    const index = clients.length
    const close = vi.fn(async () => {})
    clients.push({ unavailable: onUnavailable, close })
    return {
      ready: index === 1 || staysRecovering && index > 0 || initiallyPending && index === 0
        ? new Promise<boolean>(() => {})
        : Promise.resolve(true),
      close,
    }
  })
  return { dom, clients, surfaces }
}

it.each([
  { initial: 'owner-quiesced', retry: 'open-refused' },
  { initial: 'refresh', retry: 'resume-interrupted' },
])('reopens a safe Web session after $initial and retries $retry', async ({ initial, retry }) => {
  const { dom, clients } = setup()
  try {
    await import('../packages/cli/src/independent-manager/standalone-entry.js')
    await vi.advanceTimersByTimeAsync(0)
    expect(dom.window.document.documentElement.dataset.cordisxManagerReady).toBe('true')
    clients[0]!.unavailable(initial)
    await vi.advanceTimersByTimeAsync(500)
    expect(clients).toHaveLength(2)
    expect(clients[0]!.close).toHaveBeenCalledOnce()
    clients[1]!.unavailable(retry)
    await vi.advanceTimersByTimeAsync(500)
    expect(clients).toHaveLength(3)
    expect(dom.window.document.documentElement.dataset.cordisxManagerReady).toBe('true')
  } finally {
    dom.window.close()
  }
})

it('continues a safe reconnect while the service is unavailable', async () => {
  const { dom, clients } = setup(true)
  try {
    await import('../packages/cli/src/independent-manager/standalone-entry.js')
    await vi.advanceTimersByTimeAsync(0)
    clients[0]!.unavailable('refresh')
    await vi.advanceTimersByTimeAsync(500)
    for (let index = 1; index <= 80; index++) {
      clients[index]!.unavailable('resume-interrupted')
      await vi.advanceTimersByTimeAsync(index <= 5 ? 500 : 5_000)
    }
    expect(clients).toHaveLength(82)
  } finally {
    dom.window.close()
  }
})

it('keeps retrying a restored tab when the service is still restarting', async () => {
  const { dom, clients } = setup(true, true)
  try {
    await import('../packages/cli/src/independent-manager/standalone-entry.js')
    clients[0]!.unavailable('resume-interrupted')
    await vi.advanceTimersByTimeAsync(500)
    for (let index = 1; index <= 65; index++) {
      clients[index]!.unavailable('resume-interrupted')
      await vi.advanceTimersByTimeAsync(index < 5 ? 500 : 5_000)
    }
    expect(clients).toHaveLength(67)
  } finally {
    dom.window.close()
  }
})

it('does not reconnect after a write result becomes unknown', async () => {
  const { dom, clients, surfaces } = setup()
  try {
    await import('../packages/cli/src/independent-manager/standalone-entry.js')
    await vi.advanceTimersByTimeAsync(0)
    clients[0]!.unavailable('result-unknown')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(clients).toHaveLength(1)
    expect(surfaces[1]!.unavailable).toHaveBeenCalledExactlyOnceWith('result-unknown')
  } finally {
    dom.window.close()
  }
})
