import { expect, it, vi } from 'vitest'
import { prepareManagerDocumentWorker } from '../packages/cli/src/independent-manager/manager-document-worker.js'

function harness() {
  const origin = 'http://127.0.0.1:49373'
  const scriptURL = origin + '/manager/manager-resource-worker.js'
  const stored = new Map<string, string>()
  const reload = vi.fn()
  const registration = { scope: origin + '/manager/', active: { state: 'activated', scriptURL } }
  const worker = {
    register: vi.fn().mockResolvedValue(registration),
    controller: { scriptURL: origin + '/manager-resource-worker.js' },
  }
  const browser = {
    location: { origin, reload },
    navigator: { serviceWorker: worker },
    sessionStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    },
  } as unknown as Window
  return { worker, scriptURL, registration, reload, stored, browser }
}

it('adopts the dedicated registration before owner admission, with one reload per tab and no worker takeover', async () => {
  const h = harness()
  expect(await prepareManagerDocumentWorker(h.browser)).toBe('reloading')
  expect(h.worker.register).toHaveBeenCalledWith('/manager/manager-resource-worker.js', {
    scope: '/manager/',
    updateViaCache: 'none',
  })
  await expect(prepareManagerDocumentWorker(h.browser)).rejects.toThrow('manager-document-worker-unavailable')
  expect(h.reload).toHaveBeenCalledOnce()
  h.worker.controller.scriptURL = h.scriptURL
  expect(await prepareManagerDocumentWorker(h.browser)).toBe('ready')
  expect(h.stored.size).toBe(0)
})

it('requires the exact owner worker and scope', async () => {
  const h = harness()
  h.registration.active.scriptURL = 'http://127.0.0.1:49373/other.js'
  await expect(prepareManagerDocumentWorker(h.browser)).rejects.toThrow('identity')
  h.registration.scope = 'http://127.0.0.1:49373/'
  await expect(prepareManagerDocumentWorker(h.browser)).rejects.toThrow('scope')
  expect(h.reload).not.toHaveBeenCalled()
})

it('unregisters and reloads once in a nested frame when a newer worker is stuck waiting', async () => {
  const h = harness()
  const unregister = vi.fn().mockResolvedValue(true)
  Object.assign(h.registration, {
    waiting: { state: 'installed', scriptURL: h.scriptURL },
    unregister,
  })
  Object.assign(h.browser, { top: {} })
  h.worker.controller.scriptURL = h.scriptURL
  expect(await prepareManagerDocumentWorker(h.browser)).toBe('reloading')
  expect(unregister).toHaveBeenCalledOnce()
  expect(h.reload).toHaveBeenCalledOnce()
  delete (h.registration as { waiting?: unknown }).waiting
  expect(await prepareManagerDocumentWorker(h.browser)).toBe('ready')
})
