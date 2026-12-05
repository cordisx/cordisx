import { expect, it, vi } from 'vitest'
import { withLifecyclePollWindow } from '../packages/cli/src/independent-manager/lifecycle-poll-window.js'

const page = (request: ReturnType<typeof vi.fn>, hidden = false) => ({
  navigator: { locks: { request } as unknown as LockManager },
  document: { visibilityState: hidden ? 'hidden' as const : 'visible' as const },
})
const signal = () => new AbortController().signal

it('only lets an admitted visible page with the available origin lock hold a long poll', async () => {
  const request = vi.fn(async (_: string, __: unknown, use: (lock: unknown) => unknown) => await use({}))
  const send = vi.fn(async (timeoutMs: number) => timeoutMs)
  expect(await withLifecyclePollWindow(page(request), false, signal(), send)).toBe(350)
  expect(request).not.toHaveBeenCalled()
  expect(await withLifecyclePollWindow(page(request), true, signal(), send)).toBe(15_000)
  expect(request.mock.calls[0]?.[1]).toEqual({ ifAvailable: true })
  request.mockClear()
  expect(await withLifecyclePollWindow(page(request, true), true, signal(), send)).toBe(350)
  expect(request.mock.calls[0]?.[1]).toHaveProperty('signal')
})

it('queues other pages in the short poll lane and falls back if the browser denies locks', async () => {
  const request = vi.fn()
    .mockImplementationOnce(async (_name, _opts, use) => await use(null))
    .mockImplementationOnce(async (_name, _opts, use) => await use({}))
    .mockRejectedValueOnce(new Error('lock API unavailable'))
  const send = vi.fn(async (timeoutMs: number) => timeoutMs)
  expect(await withLifecyclePollWindow(page(request), true, signal(), send)).toBe(350)
  expect(request.mock.calls[0]?.[0]).not.toBe(request.mock.calls[1]?.[0])
  expect(await withLifecyclePollWindow(page(request), true, signal(), send)).toBe(750)
  expect(await withLifecyclePollWindow({}, true, signal(), send)).toBe(750)
  expect(send).toHaveBeenCalledTimes(3)
})

it('never retries after dispatch and never sends a poll queued by a retired page', async () => {
  const request = vi.fn(async (_name, _opts, use) => await use({}))
  const lost = new Error('lost HTTP response')
  const send = vi.fn().mockRejectedValue(lost)
  await expect(withLifecyclePollWindow(page(request), true, signal(), send)).rejects.toBe(lost)
  expect(send).toHaveBeenCalledTimes(1)
  const lifetime = new AbortController()
  request.mockImplementationOnce(async (_name, _opts, use) => {
    lifetime.abort()
    return await use({})
  })
  await expect(withLifecyclePollWindow(page(request), true, lifetime.signal, send)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
})
