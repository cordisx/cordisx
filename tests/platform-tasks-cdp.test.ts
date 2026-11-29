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
