import { expect, it } from 'vitest'
import { BrowserPlatformTasksBridge } from '../packages/cli/src/renderer/platform-tasks-binding.js'

it('forwards a task request with the owner token and retires the binding', async () => {
  let sent: Record<string, unknown> | undefined
  globalThis.__cordisxPlatformTasksRequestV1 = payload => {
    sent = JSON.parse(payload) as Record<string, unknown>
    globalThis.__cordisxPlatformTasksReceiveV1?.(JSON.stringify({
      requestId: sent.requestId,
      ok: true,
      value: { ok: true, value: { sessions: [] } },
    }))
  }
  const bridge = BrowserPlatformTasksBridge.connect()
  try {
    expect(bridge).toBeDefined()
    expect(await bridge!.list('token', 'grant-1', { providerIds: ['codex'] })).toMatchObject({
      ok: true,
      value: { sessions: [] },
    })
    expect(sent).toMatchObject({ token: 'token', authorizationRequestId: 'grant-1', input: { providerIds: ['codex'] } })
  } finally {
    bridge?.dispose()
    globalThis.__cordisxPlatformTasksRequestV1 = undefined
  }
  expect(globalThis.__cordisxPlatformTasksReceiveV1).toBeUndefined()
})
