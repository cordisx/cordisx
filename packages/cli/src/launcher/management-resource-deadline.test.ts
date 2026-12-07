import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

const net = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock(
  'node:net',
  async importOriginal => ({ ...(await importOriginal<typeof import('node:net')>()), connect: net.connect }),
)
import { requestPluginManagementRpc } from './management-rpc.js'

class Socket extends EventEmitter {
  setEncoding() {
    return this
  }
  write() {
    return true
  }
  destroy(error: Error) {
    this.emit('error', error)
    return this
  }
}

describe('historical-resource management transport', () => {
  it('does not impose the ordinary total RPC deadline on a progressing refetch', async () => {
    vi.useFakeTimers()
    const socket = new Socket()
    net.connect.mockReturnValue(socket)
    try {
      const paths = { socket: '/unused' } as Parameters<typeof requestPluginManagementRpc>[0]
      const endpoint = { token: 'token', profileId: 'default' } as Parameters<typeof requestPluginManagementRpc>[1]
      const pending = requestPluginManagementRpc(paths, endpoint, {
        kind: 'channel',
        operation: 'resource-refetch',
        input: {},
      })
      socket.emit('connect')
      await vi.advanceTimersByTimeAsync(120_000)
      socket.emit('data', JSON.stringify({ ok: true, value: { status: 'ok' } }))
      socket.emit('end')
      expect(await pending).toEqual({ status: 'ok' })
    } finally {
      vi.useRealTimers()
      net.connect.mockReset()
    }
  })
})
