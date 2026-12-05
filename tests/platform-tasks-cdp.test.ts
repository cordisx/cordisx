import { expect, it, vi } from 'vitest'
import {
  installRemotePlatformTasksBinding,
  PLATFORM_TASKS_BINDING,
} from '../packages/cli/src/launcher/platform-tasks-cdp.js'

it('routes only task binding calls to the service and returns to the originating execution context', async () => {
  let listener!: (params: Record<string, unknown>) => void
  const send = vi.fn(async () => ({}))
  const remove = vi.fn()
  const session = {
    onEvent: (_name: string, handler: typeof listener) => {
      listener = handler
      return remove
    },
    send,
  }
  const request = vi.fn(async () => ({ ok: true, value: { sessions: [] } }))
  const controller = new AbortController()
  const dispose = installRemotePlatformTasksBinding({ session: session as never, signal: controller.signal, request })
  listener({ name: 'other', payload: '{}', executionContextId: 3 })
  listener({ name: PLATFORM_TASKS_BINDING, payload: JSON.stringify({ requestId: 'request-1' }), executionContextId: 7 })
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  expect(request).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith(
    'Runtime.evaluate',
    expect.objectContaining({ contextId: 7, expression: expect.stringContaining('__cordisxPlatformTasksReceiveV1') }),
  )
  controller.abort()
  listener({ name: PLATFORM_TASKS_BINDING, payload: JSON.stringify({ requestId: 'request-2' }), executionContextId: 7 })
  await Promise.resolve()
  expect(request).toHaveBeenCalledOnce()
  dispose()
  expect(remove).toHaveBeenCalledOnce()
})

it('forwards the largest supported file pair only for a file submission', async () => {
  let listener!: (params: Record<string, unknown>) => void
  const send = vi.fn(async () => ({}))
  const request = vi.fn(async () => ({ ok: true }))
  const dispose = installRemotePlatformTasksBinding({
    session: {
      onEvent: (_name: string, handler: typeof listener) => {
        listener = handler
        return () => {}
      },
      send,
    } as never,
    signal: new AbortController().signal,
    request,
  })
  try {
    const files = {
      contract: 'cordisx.platform-turn-files/v1',
      schemaVersion: 1,
      expectedModelId: 'model',
      items: [128 * 1024, 64 * 1024].map(size => ({
        name: size + '.txt',
        mediaType: 'text/plain',
        data: Buffer.alloc(size, 65).toString('base64'),
      })),
    }
    const input = { session: { providerId: 'provider', remoteSessionId: 'session' }, message: '', files }
    const emit = (operation: string) => {
      const payload = JSON.stringify({ requestId: 'file-pair', operation, input })
      expect(Buffer.byteLength(payload)).toBeGreaterThan(256 * 1024)
      listener({ name: PLATFORM_TASKS_BINDING, executionContextId: 7, payload })
      return payload
    }
    emit('read')
    const submitted = emit('submit')
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    expect(request.mock.calls).toEqual([[submitted]])
    expect(send.mock.calls[0]).toMatchObject(['Runtime.evaluate', { contextId: 7 }])
  } finally {
    dispose()
  }
})
