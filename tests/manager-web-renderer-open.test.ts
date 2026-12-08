import { expect, it, vi } from 'vitest'
import { openManagerWebRenderer } from '../packages/cli/src/cli/manager-web-renderer-open.js'

it('coalesces simultaneous calls and permits a later open after a definite owner rejection', async () => {
  const gateway = { pid: 42, instanceToken: '0'.repeat(64), processStartedAt: 'fixture' }
  const result = {
    status: 'ok',
    channels: ['plugin-management'],
    handle: { rendererId: 'a'.repeat(64), grant: 'b'.repeat(64), ownerGeneration: 'fixture' },
  }
  const request = vi.fn().mockResolvedValueOnce({ status: 'unavailable' }).mockResolvedValueOnce(result)
  const owner = { generation: 'fixture', request } as unknown as Parameters<typeof openManagerWebRenderer>[0]
  const session = { id: 'browser', controller: new AbortController(), rendererCommands: false, rendererChannels: [] }
  const open = () => openManagerWebRenderer(owner, gateway, session, 'http://127.0.0.1:4000', 'fixture', () => true)
  expect(await Promise.all([open(), open()])).toEqual(['owner-refused', 'owner-refused'])
  expect(request).toHaveBeenCalledTimes(1)
  expect(await Promise.all([open(), open()])).toEqual([result.handle, result.handle])
  expect(await open()).toEqual(result.handle)
  expect(request).toHaveBeenCalledTimes(2)
})

it('retains an uncertain transport outcome until the browser session retires', async () => {
  const request = vi.fn().mockRejectedValue(new Error('lost response'))
  const owner = { request } as unknown as Parameters<typeof openManagerWebRenderer>[0]
  const session = { id: 'browser', controller: new AbortController(), rendererCommands: false, rendererChannels: [] }
  const gateway = { pid: 42, instanceToken: '0'.repeat(64), processStartedAt: 'fixture' }
  const open = () => openManagerWebRenderer(owner, gateway, session, 'http://127.0.0.1:4000', 'fixture', () => true)
  expect(await open()).toBe('owner-result-unknown')
  expect(await open()).toBe('owner-result-unknown')
  expect(request).toHaveBeenCalledTimes(1)
})

it('keeps malformed denials uncertain and exposes only a fixed reason', async () => {
  const request = vi.fn().mockResolvedValue({ status: 'unavailable', reason: 'arbitrary remote error' })
  const owner = { request } as unknown as Parameters<typeof openManagerWebRenderer>[0]
  const session = { id: 'browser', controller: new AbortController(), rendererCommands: false, rendererChannels: [] }
  const gateway = { pid: 42, instanceToken: '0'.repeat(64), processStartedAt: 'fixture' }
  const open = () => openManagerWebRenderer(owner, gateway, session, 'http://127.0.0.1:4000', 'fixture', () => true)
  expect(await open()).toBe('owner-reply-invalid')
  expect(await open()).toBe('owner-reply-invalid')
  expect(request).toHaveBeenCalledTimes(1)
})
