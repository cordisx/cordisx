import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { startStandaloneDevReload } from '../packages/cli/src/independent-manager/standalone-dev-reload.js'

afterEach(() => vi.useRealTimers())

it('waits for pending writes and drafts before refreshing a changed development revision', async () => {
  vi.useFakeTimers()
  const dom = new JSDOM('<textarea></textarea>', { url: 'http://127.0.0.1:56804/' })
  const controller = new AbortController()
  let revision = 'a'.repeat(64)
  let idle = false
  const reload = vi.fn()
  const reportSafety = vi.fn(async (_safe: boolean) => {})
  Object.assign(dom.window, {
    fetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision }) })),
  })
  startStandaloneDevReload({
    window: dom.window as unknown as Window,
    signal: controller.signal,
    canReload: () => idle,
    reportSafety,
    reload,
  })
  await vi.advanceTimersByTimeAsync(0)
  revision = 'b'.repeat(64)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(reload).not.toHaveBeenCalled()
  expect(reportSafety).toHaveBeenLastCalledWith(false)
  idle = true
  const draft = dom.window.document.querySelector('textarea')!
  draft.value = 'unsent message'
  await vi.advanceTimersByTimeAsync(1_000)
  expect(reload).not.toHaveBeenCalled()
  draft.value = ''
  await vi.advanceTimersByTimeAsync(1_000)
  expect(reload).toHaveBeenCalledOnce()
  expect(reportSafety).toHaveBeenLastCalledWith(true)
  controller.abort()
  dom.window.close()
})

it('does not continuously poll a service without development mode', async () => {
  vi.useFakeTimers()
  const dom = new JSDOM('', { url: 'http://127.0.0.1:56804/' })
  const fetch = vi.fn(async () => ({ ok: false, status: 404 }))
  Object.assign(dom.window, { fetch })
  const controller = new AbortController()
  startStandaloneDevReload({
    window: dom.window as unknown as Window,
    signal: controller.signal,
    canReload: () => true,
    reload: vi.fn(),
  })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(fetch).toHaveBeenCalledOnce()
  controller.abort()
  dom.window.close()
})
